//! Desktops in a browser: the loopback server serves noVNC's viewer, and each WebSocket carries the
//! RFB stream of the desktop that belongs to the participant its proxy names, in messages small
//! enough for a Tendriller tunnel. Without a named participant there is no desktop.

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { WebSocket } from 'ws'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { participantGuestUser } from '../packages/sandbox/src/ssh-server.mjs'
import { RfbClient } from '../packages/sandbox/src/rfb.mjs'
import { serveDesktopsOverHttp } from '../packages/sandbox/src/desktop-http.mjs'
import { createOsTestSession } from './helpers.mjs'

const DESKTOP_INITRD = 'alpine-riscv64-desktop-initramfs.cpio'
const HAS_DESKTOP = existsSync(resolve(import.meta.dirname, '../artifacts/linux', DESKTOP_INITRD))
const BACKGROUND = [32, 48, 96]

async function waitFor(vm, check, ms = 180_000) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value || Date.now() > deadline) return value
    await vm.exec({ cmd: 'sleep 0.5' })
  }
}

/** A WebSocket to the server as the proxy would open it, as a byte stream for `RfbClient`. */
function openSocket(url, author) {
  const ws = new WebSocket(url, ['binary'], author ? { headers: { 'x-tendril-author': author } } : {})
  const stream = new EventEmitter()
  stream.sizes = []
  stream.closed = new Promise(r => ws.on('close', (code, reason) => r({ code, reason: String(reason) })))
  ws.on('message', data => { stream.sizes.push(data.length); stream.emit('data', data) })
  ws.on('close', () => stream.emit('close'))
  stream.opened = new Promise((r, j) => { ws.once('open', r); ws.once('error', j) })
  stream.write = bytes => ws.send(bytes)
  stream.close = () => ws.close()
  return stream
}

test('Desktops over HTTP: noVNC viewer, and a WebSocket carries the named participant\'s own desktop', { skip: !HAS_DESKTOP }, async () => {
  const { app } = await createOsTestSession()
  const vm = new TendrilMachine({ id: 'desktop-http-e2e', app, initrdFile: DESKTOP_INITRD, ramSize: 512 * 1024 * 1024 })
  const members = new Map([['a'.repeat(64), { accountId: 'acct-ada', displayName: 'Ada' }]])
  const sessions = []
  const server = await serveDesktopsOverHttp({
    machine: vm,
    guestUser: participantGuestUser({ machine: vm, describe: async actor => members.get(actor) ?? null }),
    onSession: s => sessions.push(s),
  })
  const ws = `ws://127.0.0.1:${server.port}/websockify`
  try {
    // The viewer page and noVNC's modules; nothing outside the noVNC package.
    const page = await fetch(server.url)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /import RFB from '\.\/novnc\/core\/rfb\.js'/)
    const rfbJs = await fetch(`${server.url}novnc/core/rfb.js`)
    assert.equal(rfbJs.status, 200)
    assert.match(rfbJs.headers.get('content-type'), /javascript/)
    assert.equal((await fetch(`${server.url}novnc/%2e%2e/package.json`)).status, 404)
    assert.equal((await fetch(`${server.url}novnc/../../package.json`)).status, 404)

    await vm.start()
    await waitFor(vm, async () => (await vm.exec({ cmd: 'cat /tmp/desktop.log' })).stdout.includes('CHRONOLOG_DESKTOP_READY'))

    // No named participant: no desktop.
    const anonymous = openSocket(ws, null)
    assert.deepEqual(await anonymous.closed, { code: 4403, reason: 'NO_PARTICIPANT' })

    const stream = openSocket(ws, 'a'.repeat(64))
    await stream.opened
    const client = new RfbClient(stream)
    const info = await client.connect()
    assert.deepEqual(info, { width: 1280, height: 800, name: 'ada' })
    assert.deepEqual(sessions.map(s => s.user), ['ada'])
    const xtermUp = () => client.pixel(100, 200).join() === '255,255,255' && client.pixel(900, 700).join() === BACKGROUND.join()
    assert.ok(await waitFor(vm, async () => (await client.nextUpdate({ timeoutMs: 3000 }).catch(() => {}), xtermUp()), 300_000), 'ada\'s xterm is drawn')
    // A whole screen went through, in messages a tunnel signal can carry.
    assert.ok(stream.sizes.reduce((a, b) => a + b, 0) > 1280 * 800, 'a full frame arrived')
    assert.ok(Math.max(...stream.sizes) <= 2048, `largest message ${Math.max(...stream.sizes)} bytes`)

    client.pointer(300, 200)
    client.typeText('echo $USER via the browser > web-note\n')
    const note = async () => (await vm.exec({ cmd: 'cat /home/ada/web-note 2>/dev/null' })).stdout
    await waitFor(vm, async () => (await note()).includes('via'), 60_000)
    assert.equal(await note(), 'ada via the browser\n')
    client.close()
  } finally {
    await server.close()
    await vm.close()
    await app.close()
  }
})
