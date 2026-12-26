// SPDX-License-Identifier: MIT
// A runaway program is always stoppable: a process runs in bounded steps, and an interrupt lands at
// the next step boundary, so a tab never waits on a run it cannot stop. An OS gives a run up to
// 40 G fuel (os-browser.ts), which is only acceptable with this.
// The first test holds today: a program compiled to stop at fuel checks runs in quanta, and
// SIGKILL ends it between two. The second is what the OS needs and Chronolog does not do yet: a
// job (compiled to stop where it waits, `polls: 'io'`) is also sliced by fuel, and Ctrl-C at its
// terminal (a queued SIGINT, default action: terminate) ends it at the next boundary. It needs the
// upstream changes listed in the DX20c report (fuel slices under `polls: 'io'`, signals' default
// actions at a quantum boundary) and the OS's exec giving jobs a slice instead of their whole fuel.
import test from 'node:test'
import assert from 'node:assert/strict'
import binaryen from 'binaryen'
import { compileWasmContinuation } from '@chronolog/peer-session/kernel'
import { putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { signalProc, spawnProc, stepProc } from '../packages/wasm-os/src/proc-tree.ts'
import { buildJobProgram } from '../scripts/build-job-programs.ts'
import { openJobOs, osDevConfig } from './job-helpers.ts'
import { present } from './present.ts'

// Counts forever and never waits.
const module = binaryen.parseText(`(module (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (func (export "_start") (local $i i32) (loop $l (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $l))))`)
const LOOP = module.emitBinary()
module.dispose()
const permissions = ({ compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' } as import('../packages/wasm-os/src/shapes.ts').ProcPermissions)
const QUANTUM = 2_000_000

test('a runaway program compiled to stop at fuel checks runs in quanta, and SIGKILL ends it between two', { timeout: 120_000 }, async t => {
  const g = await openJobOs(t, async cas => ({ loop: await putJobProgram(cas, await compileWasmContinuation(LOOP, { maxMemoryBytes: 1 << 20, allowWasi: true })) }))
  const descriptorRef = present(osDevConfig(g.app).jobs).loop as string
  let proc = present(await spawnProc(g.app, { pid: 'loop', descriptorRef, argv: ['loop'], permissions,
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 40_000_000_000, quantumFuel: QUANTUM } }))
  for (let i = 0; i < 3; i++) {
    assert.equal(proc.status, 'yielded')
    assert.ok(Number(proc.fuelUsed) <= (proc.step) * (QUANTUM + 16), `${proc.fuelUsed} fuel in ${proc.step} quanta`)
    proc = present(await stepProc(g.app, { pid: 'loop', proc }))
  }
  assert.equal(present((await signalProc(g.app, { pid: 'loop', signal: 'SIGKILL' }))).status, 'killed')
})

test('a runaway job is sliced by fuel, and Ctrl-C at its terminal ends it at the next boundary', { timeout: 120_000 }, async t => {
  const program = await buildJobProgram(LOOP)
  assert.ok(program.profile)
  assert.equal(program.profile.polls, 'io+fuel', 'a job program also stops after its quantum of fuel')
  const g = await openJobOs(t, async cas => ({ loop: await putJobProgram(cas, program) }))
  const started = Date.now()
  let proc: Partial<import('../packages/wasm-os/src/shapes.ts').ProcRecord> | null = null
  await assert.doesNotReject(async () => {
    proc = await g.exec(['loop'], 'loop', { permissions })
  }, 'a job step ends before its whole fuel')
  const startedProc = present(proc as Partial<import('../packages/wasm-os/src/shapes.ts').ProcRecord> | null)
  assert.equal(startedProc.status, 'yielded', `a job step ends before its whole fuel: ${JSON.stringify(startedProc).slice(0, 400)}`)
  assert.ok(Date.now() - started < 10_000, 'the first slice returns promptly')
  // The device that shows it runs its next slice, fenced to the continuation the first one left.
  const next = present(await g.step('loop'))
  assert.deepEqual([next.status, next.step], ['yielded', present(startedProc.step) + 1], 'a woken job runs one more slice')
  const stopped = await g.send('loop', '\x03')
  assert.deepEqual([stopped.status, stopped.exitCode], ['exited', 130], 'Ctrl-C (SIGINT) terminates a program without a handler')
})
