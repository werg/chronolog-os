//! Participants' desktops in a browser: a loopback HTTP server with noVNC's viewer and one WebSocket
//! per viewer, carrying the RFB stream of that participant's own desktop (`machine.openDesktop`).
//!
//! The server trusts one request header to say who is asking (`x-tendril-author` by default). Put it
//! behind a proxy that authenticates participants and sets that header itself, such as a Tendriller
//! tunnel served with `authorHeader`; it listens on loopback only, and a request without the header
//! gets no desktop.
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'

const NOVNC_ROOT = dirname(dirname(fileURLToPath(import.meta.resolve('@novnc/novnc'))))
const WS_PATH = '/websockify'
// A Tendriller tunnel carries about 2 KiB per sealed signal: larger WebSocket messages are refused.
const WS_CHUNK_BYTES = 2048

const VIEWER_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Desktop</title>
  <style>
    html, body { margin: 0; height: 100%; background: #0b1116; color: #8ea3b5; font: 13px/1.4 system-ui, sans-serif; overflow: hidden; }
    #screen { position: absolute; inset: 0; }
    #status { position: absolute; left: 50%; top: 45%; transform: translate(-50%, -50%); text-align: center; max-width: 30em; }
  </style>
</head>
<body>
  <div id="screen"></div>
  <div id="status">Starting your desktop: its first start takes about half a minute.</div>
  <script type="module">
    import RFB from './novnc/core/rfb.js'
    const status = document.getElementById('status')
    const url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '${WS_PATH}'
    const connect = () => {
      const rfb = new RFB(document.getElementById('screen'), url, { wsProtocols: ['binary'] })
      rfb.resizeSession = true // the guest's X server takes the size of this frame
      rfb.scaleViewport = true // and the picture shrinks to fit when it cannot
      rfb.focusOnClick = true
      rfb.addEventListener('connect', () => { status.hidden = true; rfb.focus() })
      rfb.addEventListener('disconnect', e => {
        status.hidden = false
        status.textContent = e.detail.clean ? 'Desktop closed.' : 'The connection to the desktop was lost. Reload to reconnect.'
      })
      rfb.addEventListener('clipboard', e => { navigator.clipboard?.writeText(e.detail.text).catch(() => {}) })
      addEventListener('paste', e => { const text = e.clipboardData?.getData('text/plain'); if (text) rfb.clipboardPasteFrom(text) })
    }
    connect()
  </script>
</body>
</html>
`

/**
 * Start the server. `guestUser({ actor })` names the account whose desktop a participant gets (a
 * user name or `{ user }`; `participantGuestUser` with `isOwner` false fits). Returns
 * `{ port, url, close() }`.
 */
export async function serveDesktopsOverHttp({
  machine,
  guestUser,
  host = '127.0.0.1',
  port = 0,
  authorHeader = 'x-tendril-author',
  width = 1280,
  height = 800,
  onSession = null,
}) {
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') throw new Error('DESKTOP_HTTP_LOOPBACK_ONLY')
  const header = authorHeader.toLowerCase()
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end()
      } else if (path === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(VIEWER_HTML)
      } else if (path.startsWith('/novnc/') && path.endsWith('.js')) {
        const file = normalize(join(NOVNC_ROOT, path.slice('/novnc/'.length)))
        if (!file.startsWith(NOVNC_ROOT + sep)) return void res.writeHead(404).end()
        const body = await readFile(file)
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=86400' }).end(body)
      } else {
        res.writeHead(404).end()
      }
    } catch {
      if (!res.headersSent) res.writeHead(404)
      res.end()
    }
  })

  const wss = new WebSocketServer({ noServer: true, handleProtocols: offered => (offered.has('binary') ? 'binary' : false) })
  const sessions = new Set()
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '/', 'http://x').pathname !== WS_PATH) return socket.destroy()
    wss.handleUpgrade(req, socket, head, ws => void serve(ws, req.headers[header]))
  })

  const serve = async (ws, actor) => {
    let stream = null
    const early = []
    const onMessage = data => (stream ? stream.write(Buffer.from(data)) : early.push(Buffer.from(data)))
    ws.on('message', onMessage)
    ws.on('close', () => { stream?.close(); sessions.delete(ws) })
    sessions.add(ws)
    try {
      if (typeof actor !== 'string' || !actor) throw new Error('NO_PARTICIPANT')
      const answer = await guestUser({ actor, login: null, keyBlob: null })
      const user = typeof answer === 'string' ? answer : answer?.user
      if (!user || user === 'root') throw new Error('NO_DESKTOP_ACCOUNT')
      const opened = await machine.openDesktop({ user, width, height })
      stream = opened.stream
      if (ws.readyState !== ws.OPEN) return stream.close()
      onSession?.({ actor, user, display: opened.display })
      const send = bytes => {
        for (let off = 0; off < bytes.length; off += WS_CHUNK_BYTES) ws.send(bytes.subarray(off, off + WS_CHUNK_BYTES))
      }
      if (opened.initialBytes?.length) send(Buffer.from(opened.initialBytes))
      stream.on('data', bytes => send(Buffer.from(bytes)))
      stream.on('close', () => ws.close(1000, 'desktop closed'))
      for (const bytes of early.splice(0)) stream.write(bytes)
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
