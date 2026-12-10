// Services: a port one device offers by name, reached from another device of the log through the
// log's live signals, with the listing on the log.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import net from 'node:net'
import { resolve } from 'node:path'
import test from 'node:test'
import { admitPrincipal, createLogIdentity } from '@chronolog/peer-session'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { CHUNK_BYTES, connectService, listServices, offerService } from '../packages/vm/src/services.mjs'
import { createOsTestSession } from './helpers.mjs'

/** A loopback TCP server that answers `hello` on connect, then echoes in upper case. */
async function echoServer() {
  const server = net.createServer(sock => {
    sock.on('error', () => {})
    sock.write('hello\n')
    sock.on('data', b => sock.write(Buffer.from(b).toString('latin1').toUpperCase(), 'latin1'))
    sock.on('end', () => sock.end())
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  return { port: server.address().port, close: () => new Promise(r => server.close(r)) }
}

/** Connect to a loopback port; `exchange(text, until)` sends text and reads until `until` bytes arrived. */
async function client(port) {
  const sock = net.connect(port, '127.0.0.1')
  sock.on('error', () => {})
  await new Promise((resolve, reject) => { sock.once('connect', resolve); sock.once('error', reject) })
  let got = Buffer.alloc(0)
  const waiting = []
  sock.on('data', b => { got = Buffer.concat([got, b]); for (const w of waiting.splice(0)) w() })
  return {
    async read(n, timeoutMs = 60_000) {
      const deadline = Date.now() + timeoutMs
      while (got.length < n) {
        if (Date.now() > deadline) throw new Error(`timed out with ${got.length}/${n} bytes`)
        await new Promise(r => { waiting.push(r); setTimeout(r, 200) })
      }
      const out = got.subarray(0, n)
      got = got.subarray(n)
      return out
    },
    write: b => sock.write(b),
    end: () => sock.end(),
  }
}

test('services: one device offers a port by name, another reaches it through the log', { timeout: 300_000 }, async () => {
  const { app: alice, host, identity, genesis } = await createOsTestSession()
  const bobId = createLogIdentity({ accountId: 'bob' })
  await admitPrincipal(host, genesis.logId, { admitter: identity, principalHex: bobId.publicKeyHex, role: 'writer' })
  const { app: bob } = await createOsTestSession({ host, identity: bobId, genesis })
  const echo = await echoServer()
  try {
    const offered = await offerService(alice, {
      name: 'shout', port: echo.port, description: 'upper-case echo',
      connect: () => new Promise((resolve, reject) => {
        const s = net.connect(echo.port, '127.0.0.1')
        s.once('connect', () => resolve({ stream: s }))
        s.once('error', reject)
      }),
    })
    await bob.sync()
    const listed = await listServices(bob)
    assert.deepEqual(listed.map(s => [s.name, s.port, s.description, s.device]), [['shout', echo.port, 'upper-case echo', identity.publicKeyHex]])

    const local = await connectService(bob, { name: 'shout' })
    const c = await client(local.port)
    assert.equal((await c.read(6)).toString(), 'hello\n', 'what the service says first')
    c.write('abc\n')
    assert.equal((await c.read(4)).toString(), 'ABC\n')
    // More than one window of chunks, in order
    const big = Buffer.alloc(CHUNK_BYTES * 40 + 123)
    for (let i = 0; i < big.length; i++) big[i] = 97 + (i % 26)
    c.write(big)
    const back = await c.read(big.length, 240_000)
    assert.equal(back.toString('latin1'), big.toString('latin1').toUpperCase())
    c.end()
    await local.close()

    // A name is its device's until withdrawn
    await assert.rejects(offerService(bob, { name: 'shout', port: 1, connect: () => null }), /services:taken/u)
    await offered.stop()
    await bob.sync()
    assert.deepEqual(await listServices(bob), [])
    await assert.rejects(connectService(bob, { name: 'shout' }), /SERVICE_UNKNOWN/u)
  } finally {
    await echo.close()
    await bob.close()
    await alice.close()
  }
})

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))
const CLI = resolve(import.meta.dirname, '../packages/linux-image/chronolog-cli/target/riscv64gc-unknown-linux-musl/release/chronolog')

test('from inside Linux: chronolog serve offers a guest port, another member reaches it, chronolog connect reaches it from a guest', { skip: !HAS_ALPINE || !existsSync(CLI), timeout: 900_000 }, async () => {
  const { app: alice, host, identity, genesis } = await createOsTestSession()
  const bobId = createLogIdentity({ accountId: 'bob' })
  await admitPrincipal(host, genesis.logId, { admitter: identity, principalHex: bobId.publicKeyHex, role: 'writer' })
  const { app: bob } = await createOsTestSession({ host, identity: bobId, genesis })
  const vm = new TendrilMachine({ id: 'svc-guest', app: alice, timeWarp: true })
  try {
    await vm.start()
    // the command as built from this checkout (the image may carry an older one)
    const bin = readFileSync(CLI)
    for (let off = 0; off < bin.byteLength; off += 256 * 1024) {
      const part = await vm.exec({ cmd: 'cat >> /tmp/chronolog && chmod +x /tmp/chronolog', stdin: bin.subarray(off, off + 256 * 1024) })
      assert.equal(part.exitCode, 0, part.stderr)
    }
    const sh = async cmd => {
      const r = await vm.exec({ cmd: `export PATH=/tmp:$PATH; ${cmd}`, timeoutMs: 300_000 })
      assert.equal(r.exitCode, 0, `${cmd}: ${r.stderr}`)
      return r.stdout
    }
    // A web server in the guest, offered by name
    await sh('mkdir -p /srv && echo "hello from the guest" > /srv/hello.txt')
    await sh('cd /srv && (setsid python3 -u -m http.server 8000 --bind 127.0.0.1 >/tmp/http.log 2>&1 &) && for i in $(seq 200); do grep -q Serving /tmp/http.log && break; sleep 0.1; done; grep -q Serving /tmp/http.log')
    assert.equal(await sh('chronolog serve web 8000 "the guest\'s files"'), 'serving web from port 8000\n')
    await bob.sync()
    assert.match(await sh('chronolog services'), /^web\t8000\talice\tthe guest's files\n$/u)

    // Another member, on its own device: a loopback port that reaches the guest's server
    const local = await connectService(bob, { name: 'web' })
    const res = await fetch(`http://127.0.0.1:${local.port}/hello.txt`)
    assert.equal(await res.text(), 'hello from the guest\n')
    await local.close()

    // From a shell in the guest, through its host
    const got = await sh(`printf 'GET /hello.txt HTTP/1.0\\r\\n\\r\\n' | chronolog connect web -`)
    assert.match(got, /^HTTP\/1\.0 200[\s\S]*hello from the guest\n$/u)
    const unknown = await vm.exec({ cmd: 'export PATH=/tmp:$PATH; chronolog connect nothing -', timeoutMs: 60_000 })
    assert.notEqual(unknown.exitCode, 0)
    assert.match(unknown.stderr, /SERVICE_UNKNOWN/u)

    await sh('chronolog unserve web')
    await bob.sync()
    assert.deepEqual(await listServices(bob), [])
  } finally {
    await vm.close()
    await bob.close()
    await alice.close()
  }
})
