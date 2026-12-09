//! Machine tapes: a run recorded on one core replays to the identical machine on a fresh core.

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { TapedMachine } from '../packages/vm/src/machine.mjs'
import { getTape, putTape, TapeDivergedError, verifyTransition } from '../packages/vm/src/tape.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))

test('a recorded exec session replays bit for bit on a fresh core, and a tampered tape is caught', { skip: !HAS_ALPINE, timeout: 600_000 }, async () => {
  const { app } = await createOsTestSession()
  const vm = new TapedMachine({ id: 'tape-e2e', app, timeWarp: true })
  try {
    await vm.start()
    const from = await vm.checkpointAndStartTape({ label: 'tape-start' })
    const r1 = await vm.exec({ cmd: 'echo "taped $(uname -m)" > /mnt/taped.txt && cat /mnt/taped.txt && ls /mnt' })
    assert.equal(r1.exitCode, 0, r1.stderr)
    assert.match(r1.stdout, /taped riscv64/)
    const r2 = await vm.exec({ cmd: 'sha256sum /mnt/taped.txt; head -c 4096 /dev/urandom | wc -c', stdin: 'ignored' })
    assert.equal(r2.exitCode, 0, r2.stderr)
    const { checkpoint: to, entries } = await vm.checkpointAndEndTape({ label: 'tape-end' })
    const ops = new Set(entries.map(e => e.op))
    assert.ok(ops.has('step') && ops.has('9p-resp') && ops.has('vsock-rx'), `tape covers steps, 9P and vsock: ${[...ops]}`)

    const tapeHash = await putTape(app.cas, entries)
    const replayed = await getTape(app.cas, tapeHash)
    const verdict = await verifyTransition({ cas: app.cas, from: from.checkpointRoot, entries: replayed, expect: to })
    assert.equal(verdict.ok, true, `replay ends at ${verdict.ramRoot}/${verdict.deviceSnapRoot}, run ended at ${to.ramRoot}/${to.deviceSnapRoot}`)

    // Change the command the host sent the guest (one byte of a vsock packet): the replay diverges
    const tampered = structuredClone(replayed)
    const i = tampered.findIndex(e => e.op === 'vsock-rx' && Buffer.from(e.data, 'base64').includes('taped'))
    assert.ok(i >= 0, 'the exec request is on the tape')
    const bytes = Buffer.from(tampered[i].data, 'base64')
    bytes[bytes.indexOf('taped')] = 'T'.charCodeAt(0)
    tampered[i].data = bytes.toString('base64')
    let caught = false
    try {
      const bad = await verifyTransition({ cas: app.cas, from: from.checkpointRoot, entries: tampered, expect: to })
      caught = !bad.ok
    } catch (e) {
      caught = e instanceof TapeDivergedError
      if (!caught) throw e
    }
    assert.ok(caught, 'a tampered tape does not verify')
  } finally {
    await vm.close()
    await app.close()
  }
})
