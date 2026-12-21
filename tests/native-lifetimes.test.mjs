// SPDX-License-Identifier: MIT
// Small actual Asyncify programs exercise the host contract. Linux source
// conformance remains a separate gate.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import binaryen from 'binaryen'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { putNativeCheckpoint } from '../experiments/linux-reentry/kernel-checkpoint-cas.mjs'
import { proveSignedReentry } from '../experiments/linux-reentry/kernel-reentry-proof.mjs'
import { createAutomaticUserMachine, parseUserProbe, stringifyUserProbe } from '../experiments/linux-reentry/kernel-auto-host.mjs'
import { reentryFixtureCompiler } from '../experiments/linux-reentry/kernel-frontier-regression.mjs'

// Exercise the same host locally without a second repository checkout. The
// source workflow runs this test again with the frozen compiler's work meter.
function testMeter(policy, prior) {
  const zero = () => ({ kernel: 0, user: 0, host: 0, restore: 0, snapshot: 0 })
  const state = structuredClone(prior ?? { transitions: 0, cumulativeFuelUsed: 0, byKind: zero(), tasks: [] })
  state.cumulativeFuelUsed = Number(state.cumulativeFuelUsed)
  let used, limit
  const task = id => {
    const row = state.tasks.find(item => item.id === id)
    return { userFuelUsed: BigInt(row?.userFuelUsed ?? 0), completedSlices: BigInt(row?.completedSlices ?? 0),
      preemptionRequested: row?.sliceFuelUsed >= policy.taskSliceFuel }
  }
  const quantum = () => used.kernel + used.user + used.host
  return {
    task, snapshot: () => ({ ...structuredClone(state), cumulativeFuelUsed: String(state.cumulativeFuelUsed) }),
    beginTransition(/** @type {{ quantumFuel?: any }} */ { quantumFuel }) { used = zero(); limit = quantumFuel },
    debit(/** @type {{ kind?: any, units?: any, taskId?: any }} */ { kind, units, taskId }) {
      used[kind] += units; state.byKind[kind] += units; state.cumulativeFuelUsed += units
      if (kind === 'user') {
        const row = state.tasks[taskId] ??= { id: taskId, userFuelUsed: 0, completedSlices: 0, sliceFuelUsed: 0 }
        row.userFuelUsed += units; row.sliceFuelUsed += units
      }
    },
    shouldYield: () => quantum() >= limit,
    acknowledgeTaskSlice(id) {
      assert.ok(task(id).preemptionRequested)
      state.tasks[id].sliceFuelUsed = 0; state.tasks[id].completedSlices++
    },
    finishTransition: () => ({ transitionIndex: BigInt(++state.transitions), byKind: used,
      cumulativeFuelUsed: BigInt(state.cumulativeFuelUsed), quantumFuelUsed: quantum(),
      fuelUsed: quantum() + used.restore + used.snapshot }),
  }
}

const meter = process.env.CHRONOLOG_WORK_METER
const createMeter = meter ? (await import(pathToFileURL(meter).href)).createContinuationWorkMeter : testMeter
const implementationSha256 = createHash('sha256').update(meter ? await readFile(meter) : String(testMeter)).digest('hex')
const maximum = 10_000_000
const prepare = reentryFixtureCompiler(binaryen)
const shared = pages => `
  (import "env" "memory" (memory 1 ${pages} shared))
  (import "ledger" "fuel" (global $fuel (mut i64)))
  (import "ledger" "depth" (global $depth (mut i32)))
  (import "ledger" "poll" (func $poll))
  (global $poll_enabled (export "poll_enabled") (mut i32) (i32.const 0))
  (export "__chronolog_fuel" (global $fuel))
  (export "__chronolog_depth" (global $depth))`
const paidPoll = `(global.set $fuel (i64.sub (global.get $fuel) (i64.const 25))) (call $poll)`
const syscall = nr => `(drop (call $syscall (i32.const ${nr}) (i32.const 0) (i32.const 0)
  (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0)))`
function program(marker) {
  return prepare(`(module
    (import "linux" "syscall" (func $syscall (param i32 i32 i32 i32 i32 i32 i32) (result i32)))
    ${shared(256)}
    (table (export "__indirect_function_table") 1 funcref)
    (elem (i32.const 0) $signal)
    (func $signal (param $sig i32)
      (if (i32.eq (local.get $sig) (i32.const 14))
        (then ${syscall(62)})
        (else ${syscall(221)}))
      unreachable)
    (func (export "_start")
      (if (i32.eq (i32.load (i32.const 0)) (i32.const 17))
        (then ${syscall(93)} unreachable))
      (i32.store (i32.const 0) (i32.const ${marker}))
      ${syscall(220)}
      ${paidPoll}
      unreachable))`, 256, false, 'ledger.poll,linux.syscall')
}
const user = program(17), replacement = program(34)
const embed = code => [...code.bytes].map(byte => '\\' + byte.toString(16).padStart(2, '0')).join('')
const compile = (code, address) => `
  (drop (call $begin (i32.const ${code.bytes.length})))
  (drop (call $write (i32.const ${address}) (i32.const 0) (i32.const ${code.bytes.length})))
  (drop (call $end (i32.const 256)))`
const kernel = prepare(`(module
  (import "kernel" "spawn_worker" (func $spawn (param i32 i32 i32 i32 i32) (result i32)))
  (import "kernel" "halt_worker" (func $halt))
  (import "kernel" "terminate_machine" (func $terminate (param i32)))
  (import "user" "compile_begin" (func $begin (param i32) (result i32)))
  (import "user" "compile_write" (func $write (param i32 i32 i32) (result i32)))
  (import "user" "compile_end" (func $end (param i32) (result i32)))
  (import "user" "instantiate" (func $instantiate (param i32)))
  (import "user" "call" (func $user))
  (import "user" "unwind" (func $unwind))
  (import "user" "call_signal_handler" (func $signal (param i32 i32)))
  ${shared(512)}
  (global $current_task (export "current_task") (mut i32) (i32.const 64))
  (global $stack (export "stack_pointer") (mut i32) (i32.const 2048))
  (table (export "__indirect_function_table") 1 funcref)
  (elem (i32.const 0) $task)
  (data (i32.const 4096) "${embed(user)}")
  (data (i32.const 16384) "${embed(replacement)}")
  (func (export "boot")
    (drop (call $spawn (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0))))
  (func $task (param $arg i32)
    (if (local.get $arg)
      (then (global.set $current_task (i32.const 256))
        (i32.store (i32.const 292) (i32.const 1))
        ${paidPoll})
      (else (i32.store (i32.const 100) (i32.const 1))
        ${compile(user, 4096)}
        (call $instantiate (i32.const 1))))
    (call $user))
  (func (export "interrupt_user")
    (call $signal (i32.const 0) (i32.const 14)))
  (func (export "syscall") (param $nr i32) (param i32 i32 i32 i32 i32 i32) (result i32)
    (if (i32.eq (local.get $nr) (i32.const 220))
      (then
        (if (i32.eqz (i32.load (i32.const 96)))
          (then
            (i32.store (i32.const 128) (i32.const 256))
            (i32.store (i32.const 272) (i32.const -1))
            (drop (call $spawn (i32.const 0) (i32.const 128) (i32.const 0) (i32.const 0) (i32.const 1)))))
        (return (i32.const 0))))
    (if (i32.eq (local.get $nr) (i32.const 93))
      (then (call $terminate (i32.const 7)) unreachable))
    (if (i32.eq (local.get $nr) (i32.const 62))
      (then (call $signal (i32.const 0) (i32.const 10)) unreachable))
    (if (i32.eqz (i32.load (i32.const 96)))
      (then ${compile(replacement, 16384)})
      (else ${compile(user, 4096)}))
    (if (i32.eq (i32.load (i32.const 96)) (i32.const 2))
      (then ${paidPoll}
        (i32.store (i32.const 272) (i32.const 0))
        (call $halt) unreachable))
    (call $instantiate (i32.const 1))
    (i32.store (i32.const 96) (i32.add (i32.load (i32.const 96)) (i32.const 1)))
    ${paidPoll}
    (call $unwind) unreachable))`, 512, true, 'ledger.poll,user.call,user.call_signal_handler')
kernel.mutable.push({ internal: '__stack_pointer', exported: 'stack_pointer' })
const config = {
  programs: { kernel, user, replacement },
  boot: { initialPages: 1, maximumPages: 512, guestSliceFuel: 25, bootTaskAddress: 64,
    deviceTree: new Uint8Array(), initcpio: new Uint8Array(), initramfs: new Uint8Array(), initcpioAddress: 0,
    replacementInitializerAddress: 0, clock: { epochNs: 0n, incrementPerReadNs: 1n } },
  execution: { createMeter, implementationSha256, userReentry: 'signals-exec/v1', releaseOnHalt: true,
    preemptExport: 'interrupt_user', userInterruptABI: { runningCpuOffset: 16, execCountOffset: 32, inUserContextOffset: 36 },
    policy: { fuelPolicy: 'per-transition', maxFuel: maximum, taskSliceFuel: 25, maxCounterBytes: 32, maxTasks: 128 } },
}

test('shared clone survives two nested execs and exit, including every cold successor', () => {
  const machine = createAutomaticUserMachine(config), allowance = { maxFuel: maximum, quantumFuel: 1 }
  const cuts = []
  for (let i = 0; i < 10; i++) {
    const previous = machine.snapshot()
    const cold = createAutomaticUserMachine(config, previous)
    assert.ok(cold.snapshot() === previous)
    const result = machine.advance(allowance)
    assert.notEqual(result.status, 'failed', result.error)
    assert.deepEqual(cold.advance(allowance), result)
    const snapshot = machine.snapshot()
    assert.ok(cold.snapshot() === snapshot)
    cuts.push(parseUserProbe(snapshot))
    if (result.status === 'terminated') break
  }
  const [shared, firstInstall, secondEntry, secondInstall, thirdEntry, exiting, survivor, terminated] = cuts
  assert.equal(cuts.length, 8)
  const ids = state => state.memories.map(record => record.id)
  assert.deepEqual(ids(shared), ['kernel', 'user:1'])
  assert.equal(shared.tasks[1].user.memoryId, shared.tasks[0].user.memoryId)
  assert.equal(firstInstall.tasks[0].replacement.user.program, 'replacement')
  assert.deepEqual(ids(secondEntry), ['kernel', 'user:1', 'user:2'])
  assert.equal(secondInstall.tasks[0].replacement.user.program, 'user')
  assert.deepEqual(ids(thirdEntry), ['kernel', 'user:1', 'user:3'])
  assert.equal(exiting.tasks[0].pendingImage.memoryId, 'user:4')
  assert.equal(survivor.tasks[0].status, 'halted')
  assert.equal(survivor.tasks[0].user, null)
  assert.deepEqual(ids(survivor), ['kernel', 'user:1'])
  assert.deepEqual(ids(terminated), ['kernel'])
  assert.deepEqual(terminated.host.termination, { taskId: 1, reason: 7 })
  assert.ok(createAutomaticUserMachine(config, machine.snapshot()).snapshot() === machine.snapshot())
  const retired = terminated.host.trace.filter(event => event.kind === 'image-retired' || event.kind === 'task-halted')
  assert.deepEqual(retired.map(event => event.frameIds.length), [6, 6, 6])
  assert.deepEqual(retired.map(event => event.interruptEventIds), [[1n], [2n], [3n]])
  assert.equal(terminated.host.userWork[0].fuel, 75n)
  assert.equal(terminated.host.trace.some(event => event.kind === 'signal-return'), false)
  const uninterrupted = createAutomaticUserMachine(config)
  assert.equal(uninterrupted.advance({ maxFuel: maximum, quantumFuel: maximum }).status, 'terminated')
  assert.deepEqual(uninterrupted.guestProjection(), machine.guestProjection())

  const reject = (state, mutate, pattern) => {
    const copy = structuredClone(state)
    mutate(copy)
    assert.throws(() => createAutomaticUserMachine(config, stringifyUserProbe(copy)), pattern)
  }
  reject(secondEntry, s => { s.tasks[1].user.memoryId = 'user:2'; s.tasks[0].user.memoryId = 'user:1' }, /trace-image-lifetime/)
  reject(secondInstall, s => { s.tasks[0].replacement.user.program = 'replacement' }, /trace-image-lifetime/)
  reject(thirdEntry, s => { s.tasks[0].userBoundary.kernelStackPointer += 4 }, /trace-retirement-boundary/)
  reject(thirdEntry, s => { s.host.trace.find(e => e.frame?.descriptor.kind === 'preemption').frame.descriptor.execCount++ },
    /trace-exec-count/)
  reject(exiting, s => { s.host.nextMemory++ }, /trace-image-inventory/)
  reject(survivor, s => { s.host.trace.find(event => event.kind === 'task-halted').frameIds.pop() }, /trace-halt-retirement/)
  reject(survivor, s => { s.tasks[0].user = { ...exiting.tasks[0].user, memoryId: 'user:1' } }, /trace-image-lifetime/)
  assert.throws(() => createAutomaticUserMachine({ ...config, execution: { ...config.execution, releaseOnHalt: false } },
    stringifyUserProbe(survivor)), /NATIVE_SNAPSHOT_INVALID:binding/)
})

test('the inspection policy keeps exit evidence and discards only the unfinished compilation', () => {
  const inspect = { ...config, execution: { ...config.execution, releaseOnHalt: false } }
  const machine = createAutomaticUserMachine(inspect)
  const outcome = machine.advance({ maxFuel: maximum, quantumFuel: maximum })
  assert.equal(outcome.status, 'terminated', outcome.error)
  const text = machine.snapshot(), saved = parseUserProbe(text)
  assert.deepEqual(saved.memories.map(record => record.id), ['kernel', 'user:1', 'user:3'])
  assert.equal(saved.tasks[0].pendingImage, null)
  assert.equal(saved.tasks[0].user.memoryId, 'user:3')
  assert.ok(createAutomaticUserMachine(inspect, text).snapshot() === text)
})

test('one signed prefix crosses both replacements and ends after the final shared owner exits', async () => {
  const machine = createAutomaticUserMachine(config)
  const allowance = { maxFuel: maximum, quantumFuel: 1 }
  const hash = snapshot => createHash('sha256').update(snapshot).digest('hex')
  assert.equal(machine.advance(allowance).status, 'suspended')
  const checkpoint = machine.snapshot()
  const { format, binding } = parseUserProbe(checkpoint)
  const retained = []
  let firstRef
  for (let i = 0; i < 7; i++) {
    const result = machine.advance(allowance)
    assert.equal(result.status, i === 6 ? 'terminated' : 'suspended', result.error)
    const snapshot = machine.snapshot()
    retained.push(hash(snapshot))
    if (i === 0) {
      const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
      firstRef = (await putNativeCheckpoint(cas, snapshot, { ...config, format, binding })).ref
    }
  }
  // The authorized interval is longer than the guest's remaining lifetime.
  const proof = await proveSignedReentry(config, { ...allowance, checkpoint, acceptedSha256: hash(checkpoint),
    maxTransitions: 8 }, firstRef, retained)
  assert.equal(proof.status, 'terminated')
  assert.equal(proof.coldPeerExecutions, 7)
})
