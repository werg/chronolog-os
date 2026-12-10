//! Live shells in a browser: the loopback server serves xterm.js and its viewer, and each WebSocket
//! carries a login shell on the machine as the participant its proxy names, in messages small
//! enough for a Tendriller tunnel. Without a named participant there is no shell.

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { WebSocket } from 'ws'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { participantGuestUser } from '../packages/sandbox/src/ssh-server.mjs'
import { serveTerminalsOverHttp } from '../packages/sandbox/src/terminal-http.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))

/** A WebSocket to the server as the proxy would open it: what it printed so far, and a way to wait for text. */
function openShell(url, author) {
  const ws = new WebSocket(url, ['binary'], author ? { headers: { 'x-tendril-author': author } } : {})
  const shell = { text: '', sizes: [] }
  shell.closed = new Promise(r => ws.on('close', (code, reason) => r({ code, reason: String(reason) })))
  shell.opened = new Promise((r, j) => { ws.once('open', r); ws.once('error', j) })
  ws.on('message', data => { shell.sizes.push(data.length); shell.text += Buffer.from(data).toString('utf8') })
  shell.type = text => ws.send(Buffer.from(text))
  shell.resize = (cols, rows) => ws.send(JSON.stringify({ cols, rows }))
  shell.until = async (re, ms = 60_000) => {
    const deadline = Date.now() + ms
    while (!re.test(shell.text)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${re}: ${JSON.stringify(shell.text.slice(-400))}`)
      await new Promise(r => setTimeout(r, 100))
    }
  }
  shell.close = () => ws.close()
  return shell
}

test('Shells over HTTP: xterm.js viewer, and a WebSocket carries the named participant\'s own login shell', { skip: !HAS_ALPINE, timeout: 600_000 }, async () => {
  const { app } = await createOsTestSession()
  const vm = new TendrilMachine({ id: 'terminal-http-e2e', app, display: false })
  const members = new Map([['a'.repeat(64), { accountId: 'acct-ada', displayName: 'Ada' }]])
  const sessions = []
  const server = await serveTerminalsOverHttp({
    machine: vm,
    guestUser: participantGuestUser({ machine: vm, describe: async actor => members.get(actor) ?? null }),
    onSession: s => sessions.push(s),
  })
  const ws = `ws://127.0.0.1:${server.port}/pty?cols=100&rows=30`
  try {
    // The viewer page and xterm.js; nothing else is served.
    const page = await fetch(server.url)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /import \{ Terminal \} from '\.\/xterm\.mjs'/)
    for (const [path, type] of [['xterm.mjs', /javascript/], ['addon-fit.mjs', /javascript/], ['xterm.css', /css/]]) {
      const res = await fetch(`${server.url}${path}`)
      assert.equal(res.status, 200, path)
      assert.match(res.headers.get('content-type'), type)
    }
    assert.equal((await fetch(`${server.url}../package.json`)).status, 404)

    await vm.start()

    // No named participant: no shell.
    const anonymous = openShell(ws, null)
    assert.deepEqual(await anonymous.closed, { code: 4403, reason: 'NO_PARTICIPANT' })

    // Ada's own login shell, interactive, at the size the viewer asked for and then resized
    const shell = openShell(ws, 'a'.repeat(64))
    await shell.opened
    shell.type('echo "user=$(id -un) cols=$(stty size)"\n')
    await shell.until(/user=ada cols=30 100/)
    assert.deepEqual(sessions.map(s => s.user), ['ada'])
    shell.resize(120, 40)
    shell.type('stty size\n')
    await shell.until(/40 120/)
    // Something long comes back in messages a tunnel carries
    shell.type('seq 1 3000 | tr "\\n" " "; echo; echo done-$((6*7))\n')
    await shell.until(/done-42/)
    assert.ok(Math.max(...shell.sizes) <= 2048, `largest message ${Math.max(...shell.sizes)} B`)
    shell.type('exit\n')
    assert.equal((await shell.closed).code, 1000)
  } finally {
    await server.close()
    await vm.close()
  }
})
