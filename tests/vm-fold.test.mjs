//! A machine command as a pure function of (checkpoint, drive state, command, time).

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { DriveView } from '../packages/vm/src/drive.mjs'
import { runMachineCommand } from '../packages/vm/src/fold.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))
const T = 1_765_000_000_000

const writeFile = (app, path, text) => app.submit({ updates: [{ topic: 'vfs', input: { command: 'writeFile', arguments: { path, base64: Buffer.from(text).toString('base64') } } }] }).then(s => s.finalized())

test('drive views: read and write the drive at an exact state, apart from the live log', async () => {
  const { app } = await createOsTestSession()
  try {
    await writeFile(app, '/a.txt', 'one')
    const at = DriveView.open(app)
    await writeFile(app, '/a.txt', 'two')
    const read = async (view, path) => (await view.query({ query: 'readRange', arguments: { path, encoding: 'utf8' } }))?.text ?? null
    assert.equal(await read(at, '/a.txt'), 'one')
    const r = await at.apply([{ topic: 'vfs', input: { command: 'writeFile', arguments: { path: '/b.txt', base64: Buffer.from('bee').toString('base64') } } }])
    assert.equal(r.ok, true)
    assert.equal(await read(at, '/b.txt'), 'bee')
    assert.equal(await read(DriveView.open(app), '/b.txt'), null, 'the live drive never saw it')
    assert.equal(at.writes.length, 1)
  } finally {
    await app.close()
  }
})

test('a machine command is a pure function: same inputs, same machine, output and drive writes; the live log does not leak in', { skip: !HAS_ALPINE, timeout: 900_000 }, async () => {
  const { app } = await createOsTestSession()
  try {
    await writeFile(app, '/input.txt', 'from the log\n')
    const boot = new TendrilMachine({ id: 'fold-base', app })
    await boot.start()
    const base = await boot.checkpoint({ label: 'base' })
    await boot.close()
    const drive0 = DriveView.open(app).state

    const command = {
      kind: 'exec',
      cmd: 'set -e; whoami; cat /mnt/input.txt; echo made > /mnt/made.txt; echo note > ~/note; date -u +%s; head -c 16 /dev/urandom | od -An -tx1 | tr -d " \\n"; echo',
      account: { principal: 'alice', name: 'alice' },
    }
    const t0 = Date.now()
    const one = await runMachineCommand({ app, from: base.checkpointRoot, drive: drive0, command, timeMs: T })
    const elapsed = Date.now() - t0
    assert.equal(one.result.exitCode, 0, one.result.stderr)
    const [who, input] = one.result.stdout.split('\n')
    assert.equal(who, 'alice')
    assert.equal(input, 'from the log')
    assert.ok(one.writes.some(w => w.input.arguments?.path === '/made.txt'), 'the drive write is an output')

    // The live log moves on (and the device's wall clock with it): the run does not change
    await writeFile(app, '/input.txt', 'changed on the log\n')
    await new Promise(r => setTimeout(r, 1500))
    const two = await runMachineCommand({ app, from: base.checkpointRoot, drive: drive0, command, timeMs: T })
    assert.deepEqual(two.result, one.result)
    assert.deepEqual(two.to, one.to)
    assert.deepEqual(two.drive, one.drive)
    assert.deepEqual(two.writes, one.writes)
    assert.equal(two.cycles, one.cycles)

    // The next command continues the machine and the drive the first one left
    const next = await runMachineCommand({ app, from: one.to.checkpointRoot, drive: one.drive, command: { kind: 'exec', cmd: 'cat ~/note /mnt/made.txt', user: 'alice' }, timeMs: T + 1000 })
    assert.equal(next.result.stdout, 'note\nmade\n')

    // A different time is a different input
    const later = await runMachineCommand({ app, from: base.checkpointRoot, drive: drive0, command, timeMs: T + 60_000 })
    assert.equal(later.result.exitCode, 0)
    // Out of budget: rejected, the same way every time, with no checkpoint and no drive writes
    const tight = { app, from: base.checkpointRoot, drive: drive0, command, timeMs: T, maxCycles: 2_000_000n }
    const r1 = await runMachineCommand(tight)
    const r2 = await runMachineCommand(tight)
    assert.equal(r1.rejected, 'out_of_fuel')
    assert.deepEqual(r2, r1)
    assert.equal(r1.to, undefined)

    console.log(`# one command: ${elapsed} ms, ${one.cycles} cycles, ${one.writes.length} drive writes`)
  } finally {
    await app.close()
  }
})
