//! The canonical machine (the core's WebAssembly reactor) and the native jet are the same machine:
//! one command, run on each from the same checkpoint and drive, gives identical results.

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { REACTOR_WASM_PATH, ReactorJet } from '../packages/riscv-core/ts/reactor.mjs'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { DriveView } from '../packages/vm/src/drive.mjs'
import { runMachineCommand } from '../packages/vm/src/fold.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))
const T = 1_765_000_000_000

test('native jet and canonical reactor: one command, identical machine, output and drive writes', { skip: !HAS_ALPINE || !existsSync(REACTOR_WASM_PATH), timeout: 1_800_000 }, async () => {
  const { app } = await createOsTestSession()
  try {
    await app.submit({ updates: [{ topic: 'vfs', input: { command: 'writeFile', arguments: { path: '/in.txt', base64: Buffer.from('hello\n').toString('base64') } } }] }).then(s => s.finalized())
    const boot = new TendrilMachine({ id: 'reactor-base', app })
    await boot.start()
    const base = await boot.checkpoint({ label: 'base' })
    await boot.close()
    const drive = DriveView.open(app).state
    const command = { kind: 'exec', cmd: 'cat /mnt/in.txt; echo out > /mnt/out.txt; ls /etc | wc -l; date -u +%s', account: { principal: 'bob', name: 'bob' } }

    let t = Date.now()
    const native = await runMachineCommand({ app, from: base.checkpointRoot, drive, command, timeMs: T })
    const nativeMs = Date.now() - t
    t = Date.now()
    const canonical = await runMachineCommand({ app, from: base.checkpointRoot, drive, command, timeMs: T, jet: new ReactorJet() })
    const canonicalMs = Date.now() - t
    console.log(`# native ${nativeMs} ms, canonical ${canonicalMs} ms, ${native.cycles} cycles`)

    assert.equal(native.result.exitCode, 0, native.result.stderr)
    assert.deepEqual(canonical.result, native.result)
    assert.equal(canonical.cycles, native.cycles)
    assert.deepEqual(canonical.writes, native.writes)
    assert.deepEqual(canonical.to, native.to)
  } finally {
    await app.close()
  }
})
