//! Shared machines: a Linux machine on the log that any member runs, checks and continues.

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { admitPrincipal, createLogIdentity } from '@chronolog/peer-session'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { createSharedMachine, execShared, sharedMachineRunner, verifySharedTransition } from '../packages/vm/src/shared.mjs'
import { Virtio9pVfsBridge } from '../packages/virtio-9p/src/bridge.mjs'
import { guest9p } from './guest-9p.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))
const RAM = 256 * 1024 * 1024

async function readVfs(app, path) {
  const view = await app.readView()
  try {
    const r = await view.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } })
    return r?.text ?? null
  } finally {
    view.release()
  }
}

test('a shared machine runs on whichever member asks, keeps its state between requests and runners, and its transitions check out', { skip: !HAS_ALPINE, timeout: 900_000 }, async () => {
  const { app: alice, host, identity, genesis } = await createOsTestSession()
  const bobId = createLogIdentity({ accountId: 'bob' })
  await admitPrincipal(host, genesis.logId, { admitter: identity, principalHex: bobId.publicKeyHex, role: 'writer' })
  const { app: bob } = await createOsTestSession({ host, identity: bobId, genesis })
  try {
    // The machine starts from a booted image: any checkpoint in the log's CAS
    const boot = new TendrilMachine({ id: 'image', app: alice, ramSize: RAM })
    await boot.start()
    const base = await boot.checkpoint({ label: 'base' })
    await boot.close()
    await createSharedMachine(alice, { name: 'build', base, arch: 'riscv64', ramSize: RAM, image: 'alpine' })

    // Alice asks; her device runs it, as her own account; the shared drive is the log's drive
    const r1 = await execShared(alice, { name: 'build', cmd: 'set -e; whoami; echo one > ~/notes; echo "from the shared machine" > /mnt/shared.txt; ls -la /mnt/shared.txt' })
    assert.equal(r1.exitCode, 0, r1.stderr)
    const [aliceUser] = r1.stdout.trim().split('\n')
    assert.notEqual(aliceUser, 'root')
    await alice.sync()
    assert.equal(await readVfs(alice, '/shared.txt'), 'from the shared machine\n', JSON.stringify(r1))

    // The machine keeps its own state between requests
    const r2 = await execShared(alice, { name: 'build', cmd: 'cat ~/notes; date +%s > ~/when' })
    assert.equal(r2.stdout, 'one\n')

    // Bob asks from another device: it restores the head from the log and runs it there
    const r3 = await execShared(bob, { name: 'build', cmd: 'whoami; cat /mnt/shared.txt; ls /home' })
    assert.equal(r3.exitCode, 0, r3.stderr)
    const [bobUser, shared] = r3.stdout.split('\n')
    assert.notEqual(bobUser, aliceUser)
    assert.equal(shared, 'from the shared machine')
    assert.match(r3.stdout, new RegExp(aliceUser), 'alice\'s home is in the same machine')
    assert.equal(r3.runner, bobId.publicKeyHex)

    // Alice checks Bob's run by replaying its tape, and says so on the log
    await alice.sync()
    const verdict = await verifySharedTransition(alice, { name: 'build', seq: r3.seq })
    assert.equal(verdict.ok, true)
    const status = await alice.query('vm/build', { query: 'result', arguments: { seq: r3.seq } })
    assert.ok(status)

    // And continues from Bob's head
    const r4 = await execShared(alice, { name: 'build', cmd: 'cat ~/notes; ls /home | sort | tr "\\n" " "' })
    assert.equal(r4.exitCode, 0, r4.stderr)
    assert.match(r4.stdout, /^one\n/)
    assert.match(r4.stdout, new RegExp(bobUser))
    const head = await alice.query('vm/build', { query: 'head' })
    assert.equal(head.seq, 4)

    // From inside another machine of Bob's: the control files queue a request and read its reply
    const g = await guest9p(new Virtio9pVfsBridge({ app: bob }))
    const asked = await g.rpc('chronolog/vm/request', { name: 'build', cmd: 'cat ~/notes 2>/dev/null || echo none; whoami' })
    assert.equal(asked.ok, true, JSON.stringify(asked))
    let reply = null
    for (let i = 0; i < 1200 && reply?.status !== 'done'; i++) {
      reply = await g.rpc('chronolog/vm/result', { name: 'build', operationId: asked.operationId })
      assert.equal(reply.ok, true, JSON.stringify(reply))
      if (reply.status !== 'done') await new Promise(r => setTimeout(r, 100))
    }
    assert.equal(reply.status, 'done')
    assert.equal(reply.stdout, `none\n${bobUser}\n`)
  } finally {
    await sharedMachineRunner(alice, 'build').close()
    await sharedMachineRunner(bob, 'build').close()
    await bob.close()
    await alice.close()
  }
})
