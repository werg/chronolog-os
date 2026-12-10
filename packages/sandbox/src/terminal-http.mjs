//! Participants' live shells in a browser: a loopback HTTP server with an xterm.js terminal and one
//! WebSocket per viewer, carrying a login shell on the machine as that participant's own account
//! (`machine.openPty`). It is the live counterpart of a machine's commands: real time, interactive,
//! on the same drive and as the same Linux user.
//!
//! The server trusts one request header to say who is asking (`x-tendril-author` by default), as
//! `desktop-http.mjs` does: put it behind a proxy that authenticates participants and sets that
//! header itself, such as a Tendriller tunnel served with `authorHeader`. It listens on loopback
//! only, and a request without the header gets no shell.
//!
//! On the WebSocket, binary frames are terminal bytes both ways; a text frame from the viewer is
//! `{"cols":N,"rows":N}`, a resize.
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'

const XTERM_ROOT = dirname(dirname(fileURLToPath(import.meta.resolve('@xterm/xterm'))))
const FIT_ROOT = dirname(dirname(fileURLToPath(import.meta.resolve('@xterm/addon-fit'))))
const ASSETS = {
  '/xterm.mjs': [join(XTERM_ROOT, 'lib/xterm.mjs'), 'text/javascript'],
  '/xterm.css': [join(XTERM_ROOT, 'css/xterm.css'), 'text/css'],
  '/addon-fit.mjs': [join(FIT_ROOT, 'lib/addon-fit.mjs'), 'text/javascript'],
}
const WS_PATH = '/pty'
// A Tendriller tunnel carries about 2 KiB per sealed signal: larger WebSocket messages are refused.
const WS_CHUNK_BYTES = 2048
const MAX_SIZE = 500

const VIEWER_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Shell</title>
  <link rel="stylesheet" href="./xterm.css" />
  <style>
    html, body { margin: 0; height: 100%; background: #0b0906; overflow: hidden; }
    #term { position: absolute; inset: 6px; }
    #status { position: absolute; left: 50%; top: 45%; transform: translate(-50%, -50%); color: #a89a86; font: 13px/1.4 system-ui, sans-serif; text-align: center; }
  </style>
</head>
<body>
  <div id="term"></div>
  <div id="status">Opening your shell…</div>
  <script type="module">
    import { Terminal } from './xterm.mjs'
    import { FitAddon } from './addon-fit.mjs'
    const status = document.getElementById('status')
    const term = new Terminal({ cursorBlink: true, fontSize: 13, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      theme: { background: '#0b0906', foreground: '#f3ede4', cursor: '#f59e0b' } })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(document.getElementById('term'))
    fit.fit()
    const url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '${WS_PATH}?cols=' + term.cols + '&rows=' + term.rows
    const ws = new WebSocket(url, ['binary'])
    ws.binaryType = 'arraybuffer'
    const encoder = new TextEncoder()
    ws.onopen = () => { status.hidden = true; term.focus() }
    ws.onmessage = e => term.write(new Uint8Array(e.data))
    ws.onclose = e => {
      status.hidden = false
      status.textContent = e.code === 1000 ? 'The shell ended. Reload for a new one.' : 'The connection to the shell was lost' + (e.reason ? ' (' + e.reason + ')' : '') + '. Reload to reconnect.'
    }
    term.onData(data => {
      if (ws.readyState !== WebSocket.OPEN) return
      const bytes = encoder.encode(data)
      for (let i = 0; i < bytes.length; i += 1024) ws.send(bytes.subarray(i, i + 1024))
    })
    const resize = () => { fit.fit(); if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ cols: term.cols, rows: term.rows })) }
    new ResizeObserver(resize).observe(document.body)
  </script>
</body>
</html>
`

const size = (value, fallback) => {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 && n <= MAX_SIZE ? n : fallback
}

/**
 * Start the server. `guestUser({ actor })` names the account a participant's shell runs as (a user
 * name or `{ user }`; `participantGuestUser` fits), never root. `from(actor)` labels the session in
 * `chronolog who` (default: the user). Returns `{ port, url, sessions, close() }`; `onSession`
 * hears `{ actor, user }` for each shell opened.
 */
export async function serveTerminalsOverHttp({
  machine,
  guestUser,
  host = '127.0.0.1',
  port = 0,
  authorHeader = 'x-tendril-author',
  from = null,
  onSession = null,
}) {
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') throw new Error('TERMINAL_HTTP_LOOPBACK_ONLY')
  const header = authorHeader.toLowerCase()
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end()
      if (path === '/') return void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(VIEWER_HTML)
      const asset = ASSETS[path]
      if (!asset) return void res.writeHead(404).end()
      res.writeHead(200, { 'content-type': `${asset[1]}; charset=utf-8`, 'cache-control': 'max-age=86400' }).end(await readFile(asset[0]))
    } catch {
      if (!res.headersSent) res.writeHead(404)
      res.end()
    }
  })

  const wss = new WebSocketServer({ noServer: true, handleProtocols: offered => (offered.has('binary') ? 'binary' : false) })
  const sessions = new Set()
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '/', 'http://x').pathname !== WS_PATH) return socket.destroy()
    wss.handleUpgrade(req, socket, head, ws => void serve(ws, req))
  })

  const serve = async (ws, req) => {
    const actor = req.headers[header]
    const query = new URL(req.url ?? '/', 'http://x').searchParams
    let pty = null
    const early = []
    const onMessage = (data, isBinary) => {
      if (!isBinary) {
        try {
          const { cols, rows } = JSON.parse(String(data))
          if (pty) pty.resize(size(cols, 80), size(rows, 24))
        } catch { /* not a resize */ }
        return
      }
      const bytes = Buffer.from(data)
      if (pty) pty.write(bytes)
      else early.push(bytes)
    }
    ws.on('message', onMessage)
    ws.on('close', () => { pty?.close(); sessions.delete(ws) })
    sessions.add(ws)
    try {
      if (typeof actor !== 'string' || !actor) throw new Error('NO_PARTICIPANT')
      const answer = await guestUser({ actor, login: null, keyBlob: null })
      const user = typeof answer === 'string' ? answer : answer?.user
      if (!user || user === 'root') throw new Error('NO_SHELL_ACCOUNT')
      pty = await machine.openPty({ user, cols: size(query.get('cols'), 96), rows: size(query.get('rows'), 28), from: (await from?.(actor)) ?? user })
      if (ws.readyState !== ws.OPEN) return pty.close()
      onSession?.({ actor, user })
      pty.on('data', bytes => {
        const b = Buffer.from(bytes)
        for (let off = 0; off < b.length; off += WS_CHUNK_BYTES) ws.send(b.subarray(off, off + WS_CHUNK_BYTES))
      })
      pty.on('exit', () => ws.close(1000, 'shell ended'))
      pty.on('close', () => { if (ws.readyState === ws.OPEN) ws.close(1000, 'shell ended') })
      for (const bytes of early.splice(0)) pty.write(bytes)
    } catch (err) {
      ws.close(4403, String(err?.message ?? err).split(':')[0].slice(0, 100))
    }
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  const bound = server.address().port
  return {
    port: bound,
    url: `http://${host}:${bound}/`,
    sessions,
    close: () => new Promise(resolve => {
      for (const ws of sessions) ws.terminate()
      wss.close()
      server.close(() => resolve())
    }),
  }
}
