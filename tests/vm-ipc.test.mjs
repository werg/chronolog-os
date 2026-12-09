//! IPC from inside machines, through the 9P control tree: queues and live channels between members.

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { admitPrincipal, createLogIdentity } from '@chronolog/peer-session'
import { Virtio9pVfsBridge } from '../packages/virtio-9p/src/bridge.mjs'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { ChannelInbox, queuePush, queueTake } from '../packages/vm/src/ipc.mjs'
import { createSharedMachine, sharedMachineRunner } from '../packages/vm/src/shared.mjs'
import { guest9p } from './guest-9p.mjs'
import { createOsTestSession } from './helpers.mjs'

async function twoMembers() {
  const { app: alice, host, identity, genesis } = await createOsTestSession()
  const bobId = createLogIdentity({ accountId: 'bob' })
  await admitPrincipal(host, genesis.logId, { admitter: identity, principalHex: bobId.publicKeyHex, role: 'writer' })
  const { app: bob } = await createOsTestSession({ host, identity: bobId, genesis })
  return { alice, bob }
}

test('queues: items go to exactly one taker, in order, across machines and members', async () => {
  const { alice, bob } = await twoMembers()
  try {
    const a = await guest9p(new Virtio9pVfsBridge({ app: alice }))
    const b = await guest9p(new Virtio9pVfsBridge({ app: bob }))
    assert.equal((await a.rpc('chronolog/ipc/push', { queue: 'jobs', data: { n: 1 } })).ok, true)
    assert.equal((await a.rpc('chronolog/ipc/push', { queue: 'jobs', data: { n: 2 } })).ok, true)
    await queuePush(alice, 'jobs', { n: 3 })
    await bob.sync()

    const t1 = await b.rpc('chronolog/ipc/take', { queue: 'jobs' })
    assert.deepEqual(t1.item.data, { n: 1 })
    assert.equal(t1.item.author, alice.publicKeyHex)
    await alice.sync()
    const t2 = await a.rpc('chronolog/ipc/take', { queue: 'jobs', requestId: 'alice-1' })
    assert.deepEqual(t2.item.data, { n: 2 })
    // the same request twice is the same take
    assert.deepEqual((await a.rpc('chronolog/ipc/take', { queue: 'jobs', requestId: 'alice-1' })).item.data, { n: 2 })

    // Concurrent takers get different items (the sequencer settles the race)
    await bob.sync()
    const [x, y] = await Promise.all([queueTake(alice, 'jobs'), queueTake(bob, 'jobs')])
    assert.deepEqual([x?.data?.n ?? null, y?.data?.n ?? null].sort(), [3, null])

    // Only the taker finishes an item
    const notYours = await a.rpc('chronolog/ipc/done', { queue: 'jobs', seq: t1.item.seq })
    assert.equal(notYours.ok, false)
    assert.equal((await b.rpc('chronolog/ipc/done', { queue: 'jobs', seq: t1.item.seq })).ok, true)
    await alice.sync()
    assert.equal(await alice.query('queue/jobs', { query: 'length' }), 2)
  } finally {
    await bob.close()
    await alice.close()
  }
})

test('channels: live messages between machines of different members, buffered until read', async () => {
  const { alice, bob } = await twoMembers()
  try {
    const a = await guest9p(new Virtio9pVfsBridge({ app: alice }))
    const b = await guest9p(new Virtio9pVfsBridge({ app: bob }))
    const first = await b.rpc('chronolog/ipc/recv', { channel: 'chat' }) // starts listening
    assert.deepEqual(first.messages, [])
    await new Promise(r => setTimeout(r, 200))
    assert.equal((await a.rpc('chronolog/ipc/send', { channel: 'chat', data: { text: 'hello from alice' } })).ok, true)
    await a.rpc('chronolog/ipc/send', { channel: 'chat', data: 'second' })
    let got = []
    for (let i = 0; i < 100 && got.length < 2; i++) {
      got = got.concat((await b.rpc('chronolog/ipc/recv', { channel: 'chat' })).messages)
      if (got.length < 2) await new Promise(r => setTimeout(r, 50))
    }
    assert.deepEqual(got.map(m => m.data), [{ text: 'hello from alice' }, 'second'])
    assert.equal(got[0].from, alice.publicKeyHex)
    // A point-to-point message reaches only its addressee
    await b.rpc('chronolog/ipc/recv', { channel: 'dm' })
    await a.rpc('chronolog/ipc/recv', { channel: 'dm' })
    await new Promise(r => setTimeout(r, 200))
    await a.rpc('chronolog/ipc/send', { channel: 'dm', data: 'just bob', to: bob.publicKeyHex })
    let dm = []
    for (let i = 0; i < 100 && dm.length < 1; i++) {
      dm = (await b.rpc('chronolog/ipc/recv', { channel: 'dm' })).messages
      if (!dm.length) await new Promise(r => setTimeout(r, 50))
    }
    assert.deepEqual(dm.map(m => m.data), ['just bob'])
    assert.equal((await b.rpc('chronolog/ipc/send', { channel: 'bad name!', data: 1 })).ok, false)
  } finally {
    await bob.close()
    await alice.close()
  }
})

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))
const CLI = resolve(import.meta.dirname, '../packages/linux-image/chronolog-cli/target/riscv64gc-unknown-linux-musl/release/chronolog')

test('from a shell inside Linux: chronolog queue, send/recv and vm talk to other members and to a shared machine', { skip: !HAS_ALPINE || !existsSync(CLI), timeout: 900_000 }, async () => {
  const { alice, bob } = await twoMembers()
  const vm = new TendrilMachine({ id: 'ipc-guest', app: alice, timeWarp: true })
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

    // A queue between the guest and another member
    await sh(`chronolog queue push work '{"file":"a.txt"}' && chronolog queue push work '"b"'`)
    await bob.sync()
    assert.deepEqual((await queueTake(bob, 'work')).data, { file: 'a.txt' })
    await sh('chronolog queue push work 3')
    const taken = JSON.parse(await sh('chronolog queue take work'))
    assert.equal(taken.data, 'b')

    // A live channel both ways
    const inbox = new ChannelInbox(bob)
    inbox.listen('ops')
    await sh('chronolog recv ops') // listen from inside too
    await new Promise(r => setTimeout(r, 300))
    await sh(`chronolog send ops '{"from":"guest"}'`)
    await until(() => inbox.channels.get('ops').messages.length > 0, 'bob hears the guest')
    assert.deepEqual(inbox.read('ops').messages[0].data, { from: 'guest' })
    await inbox.send('ops', 'from bob')
    let heard = ''
    for (let i = 0; i < 100 && !heard.includes('from bob'); i++) heard += await sh('chronolog recv ops')
    assert.match(heard, /"data":"from bob"/)
    inbox.close()

    // A shared machine, from a shell in this one
    const base = await vm.checkpoint({ label: 'tools-base' })
    await createSharedMachine(alice, { name: 'tools', base, arch: 'riscv64', ramSize: vm.ramSize })
    const out = await sh('chronolog vm tools sh -c "echo shared-says-hi; uname -m"')
    assert.equal(out, 'shared-says-hi\nriscv64\n')
    const failed = await vm.exec({ cmd: 'export PATH=/tmp:$PATH; chronolog vm tools sh -c "exit 7"', timeoutMs: 300_000 })
    assert.equal(failed.exitCode, 7)
  } finally {
    await sharedMachineRunner(alice, 'tools').close()
    await vm.close()
    await bob.close()
    await alice.close()
  }
})

async function until(check, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 50))
  }
}
