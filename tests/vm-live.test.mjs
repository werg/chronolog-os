//! Live machines: one device runs a machine for everyone present; followers replay its tape.

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { admitPrincipal, createLogIdentity } from '@chronolog/peer-session'
import { hostLiveMachine, joinLiveMachine } from '../packages/vm/src/live.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))

async function until(check, what, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 50))
  }
}

test('a live machine: replicas replay it bit for bit, run commands on it, take it over by handoff and after a crash', { skip: !HAS_ALPINE, timeout: 900_000 }, async () => {
  const { app: alice, host: service, identity, genesis } = await createOsTestSession()
  const bobId = createLogIdentity({ accountId: 'bob' })
  await admitPrincipal(service, genesis.logId, { admitter: identity, principalHex: bobId.publicKeyHex, role: 'writer' })
  const { app: bob } = await createOsTestSession({ host: service, identity: bobId, genesis })
  const options = { machineOptions: { timeWarp: true }, checkpointEveryMs: 0 }
  let host = null
  let bobFollows = null
  let aliceFollows = null
  try {
    host = await hostLiveMachine(alice, { session: 'pair', ...options })
    bobFollows = await joinLiveMachine(bob, { session: 'pair', replay: true, takeoverOptions: { checkpointEveryMs: 0 }, machineOptions: { timeWarp: true } })
    assert.equal(bobFollows.current.host, alice.publicKeyHex)

    // Bob runs a command on Alice's machine, as his own account; it writes his home and the drive
    const r1 = await bobFollows.exec({ cmd: 'set -e; whoami; echo hi > ~/f; echo live > /mnt/live.txt' })
    assert.equal(r1.exitCode, 0, r1.stderr)
    const bobUser = r1.stdout.trim()
    assert.notEqual(bobUser, 'root')
    const r2 = await host.exec({ cmd: `cat /home/${bobUser}/f` })
    assert.equal(r2.stdout, 'hi\n')

    // Bob's replica reaches the host's checkpoint with the same RAM and devices
    await host.checkpoint()
    await bobFollows.caughtUp({ checkpoints: 1 })
    assert.ok(bobFollows.position > 0)
    assert.equal(bobFollows.diverged, null)

    // Handoff: Alice passes the machine to Bob, who continues it; Alice follows
    await host.handoff(bob.publicKeyHex)
    host = null
    await until(() => bobFollows.hosted, 'bob to host')
    const r3 = await bobFollows.exec({ cmd: 'cat ~/f; cat /mnt/live.txt' })
    assert.equal(r3.stdout, 'hi\nlive\n')
    // Alice only takes part: she runs nothing until she takes over
    aliceFollows = await joinLiveMachine(alice, { session: 'pair', takeoverOptions: { checkpointEveryMs: 0 }, machineOptions: { timeWarp: true } })
    assert.equal(aliceFollows.current.epoch, 2)
    assert.equal(aliceFollows.current.host, bob.publicKeyHex)
    const r4 = await aliceFollows.exec({ cmd: 'whoami; echo from-alice > ~/g; ls /home | sort | tr "\\n" " "' })
    assert.equal(r4.exitCode, 0, r4.stderr)
    assert.match(r4.stdout, new RegExp(bobUser))
    const saved = await bobFollows.hosted.checkpoint()
    await until(() => aliceFollows.lastCheckpoint?.roots.checkpointRoot === saved.roots.checkpointRoot, 'alice to hear of the checkpoint')
    assert.equal(aliceFollows.jet, null, 'no replica without replay')

    // Crash: Bob's device goes away without a word; Alice continues from the last checkpoint
    const lost = bobFollows.hosted
    bobFollows.hosted = null
    await lost.close({ quietly: true })
    await aliceFollows.takeOver()
    assert.equal(aliceFollows.current.epoch, 3)
    const r5 = await aliceFollows.exec({ cmd: `cat ~/g; cat /home/${bobUser}/f` })
    assert.equal(r5.stdout, 'from-alice\nhi\n')
  } finally {
    await host?.close()
    await aliceFollows?.close()
    await bobFollows?.close()
    await bob.close()
    await alice.close()
  }
})
