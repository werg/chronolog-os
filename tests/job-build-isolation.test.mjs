// SPDX-License-Identifier: MIT
// The job builder builds each program in a child process of its own (a fresh binaryen heap per
// program): what it gets back is byte for byte what building in-process gives, and a child that
// fails fails the build.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import binaryen from 'binaryen'
import { buildJobProgram, buildJobProgramIsolated } from '../scripts/build-job-programs.mjs'

const module = binaryen.parseText(`(module (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (func (export "_start") (local $i i32) (loop $l (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $l))))`)
const LOOP = module.emitBinary()
module.dispose()

test('a job program built in its own process is the one built in-process, and a failed child fails the build', { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'job-isolation-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'loop.wasm')
  writeFileSync(path, LOOP)
  const { bytes, ...manifest } = await buildJobProgram(new Uint8Array(LOOP), { stackMemoryBytes: 128 * 1024 })
  const isolated = buildJobProgramIsolated(path, { stackMemoryBytes: 128 * 1024 })
  assert.ok(isolated.wasm.equals(Buffer.from(bytes)), 'the same job program bytes')
  assert.deepEqual(isolated.manifest, JSON.parse(JSON.stringify(manifest)), 'the same manifest')
  assert.equal(isolated.manifest.stackMemoryBytes, 128 * 1024, 'the stack size reaches the child')
  assert.throws(() => buildJobProgramIsolated(join(dir, 'missing.wasm')), /^Error: JOB_PROGRAM_BUILD_FAILED:/u)
})
