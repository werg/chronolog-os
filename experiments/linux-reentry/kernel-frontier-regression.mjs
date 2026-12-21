// SPDX-License-Identifier: MIT
// Tiny positive user/kernel adapter regression; this does not model Linux.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { createAutomaticUserMachine, parseUserProbe, stringifyUserProbe } from './kernel-auto-host.mjs'

const hash = value => createHash('sha256').update(value).digest('hex')
const page = 65_536

export function reentryFixtureCompiler(binaryen) {
  return (text, maximumPages, kernel, imports = 'ledger.poll,user.call') => {
    const module = binaryen.parseText(text)
    const keys = ['asyncify-imports', 'asyncify-in-secondary-memory', 'asyncify-secondary-memory-size']
    const prior = keys.map(key => binaryen.getPassArgument(key))
    try {
      module.setFeatures(binaryen.Features.All)
      binaryen.setPassArgument('asyncify-imports', imports)
      binaryen.setPassArgument('asyncify-in-secondary-memory', '1')
      binaryen.setPassArgument('asyncify-secondary-memory-size', '1')
      module.runPasses(['asyncify'])
      module.addMemoryExport('asyncify_memory', 'stack')
      const globals = []
      for (let index = 0; index < module.getNumGlobals(); index++) {
        const info = binaryen.getGlobalInfo(module.getGlobalByIndex(index))
        if (!info.mutable || info.init === 0) continue
        const name = `saved_${index}`
        module.addGlobalExport(info.name, name); globals.push(name)
      }
      const exports = Array.from({ length: module.getNumExports() }, (_, index) => binaryen.getExportInfo(module.getExportByIndex(index)))
      const alias = internal => globals.find(name => exports.some(item => item.name === name && item.value === internal))
      const getter = binaryen.getExportInfo(module.getExport('asyncify_get_state'))
      const state = binaryen.getExpressionInfo(binaryen.getFunctionInfo(module.getFunction(getter.value)).body).name
      const bytes = new Uint8Array(module.emitBinary())
      return { bytes, module: new WebAssembly.Module(bytes), hash: hash(bytes), sourceHash: hash(bytes),
        transform: 'test-native-frontier-continuation/v1', maxMemoryBytes: maximumPages * page,
        maxFuelDebit: 25, constructorFuelLimit: 1000, stackPages: 1, stackExport: 'stack',
        pollEnabledExport: 'poll_enabled', globals,
        mutable: kernel ? [{ internal: 'current_task', exported: 'current_task' }] : [],
        fuelImport: { module: 'ledger', name: 'fuel' }, depthImport: { module: 'ledger', name: 'depth' },
        pollImport: { module: 'ledger', name: 'poll' }, inventory: {
          tables: kernel ? [{ exports: ['__indirect_function_table'], minimum: 1 }] : [],
          asyncifyStateGlobal: alias(state), pollEnabledGlobal: alias('poll_enabled'),
        } }
    } finally {
      module.dispose(); keys.forEach((key, index) => binaryen.setPassArgument(key, prior[index]))
    }
  }
}

export function qualifyUserWorkFrontiers(binaryen, createMeter, implementationSha256) {
  const prepared = reentryFixtureCompiler(binaryen)
  const shared = maximum => `
    (import "env" "memory" (memory 1 ${maximum} shared))
    (import "ledger" "fuel" (global $fuel (mut i64)))
    (import "ledger" "depth" (global $depth (mut i32)))
    (import "ledger" "poll" (func $poll))
    (global $poll_enabled (export "poll_enabled") (mut i32) (i32.const 0))
    (export "__chronolog_fuel" (global $fuel))
    (export "__chronolog_depth" (global $depth))`
  const user = prepared(`(module ${shared(256)}
    (func (export "_start") (loop $again
      (i32.store (i32.const 0) (i32.add (i32.load (i32.const 0)) (i32.const 1)))
      (global.set $fuel (i64.sub (global.get $fuel) (i64.const 25)))
      (if (i64.lt_s (global.get $fuel) (i64.const 0)) (then unreachable))
      (call $poll) (br $again))))`, 256, false)
  const embeddedUser = [...user.bytes].map(byte => `\\${byte.toString(16).padStart(2, '0')}`).join('')
  const kernel = prepared(`(module
    (import "kernel" "spawn_worker" (func $spawn (param i32 i32 i32 i32 i32) (result i32)))
    (import "user" "compile_begin" (func $begin (param i32) (result i32)))
    (import "user" "compile_write" (func $write (param i32 i32 i32) (result i32)))
    (import "user" "compile_end" (func $end (param i32) (result i32)))
    (import "user" "instantiate" (func $instantiate (param i32)))
    (import "user" "call" (func $user))
    ${shared(2)}
    (global $current_task (export "current_task") (mut i32) (i32.const 4))
    (table (export "__indirect_function_table") 1 funcref)
    (elem (i32.const 0) $task)
    (data (i32.const 1024) "${embeddedUser}")
    (func (export "boot")
      (global.set $fuel (i64.sub (global.get $fuel) (i64.const 25)))
      (call $poll)
      (drop (call $spawn (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0))))
    (func $task (param i32)
      (drop (call $begin (i32.const ${user.bytes.length})))
      (drop (call $write (i32.const 1024) (i32.const 0) (i32.const ${user.bytes.length})))
      (drop (call $end (i32.const 256)))
      (call $instantiate (i32.const 1))
      (call $user)))`, 2, true)
  const targets = [20, 21, 25, 26]
  const configuration = { programs: { kernel, user },
    boot: { initialPages: 1, maximumPages: 2, guestSliceFuel: 100_000, bootTaskAddress: 4,
      deviceTree: new Uint8Array(), initcpio: new Uint8Array(), initramfs: new Uint8Array(), initcpioAddress: 0,
      clock: { epochNs: 0n, incrementPerReadNs: 1n } },
    execution: { createMeter, implementationSha256,
      policy: { fuelPolicy: 'per-transition', maxFuel: 10_000_000, taskSliceFuel: 100_000,
        maxCounterBytes: 32, maxTasks: 128 }, userWorkFrontiers: targets } }
  const allowance = { maxFuel: configuration.execution.policy.maxFuel, quantumFuel: 100_000 }
  const bootstrap = createAutomaticUserMachine(configuration)
  const bootStop = bootstrap.advance({ ...allowance, quantumFuel: 1 })
  assert.equal(bootStop.status, 'suspended', bootStop.error)
  assert.equal(bootStop.stopped.taskId, -1)
  assert.deepEqual(parseUserProbe(bootstrap.snapshot()).main.suspendedInstances, ['kernel'])
  const retained = createAutomaticUserMachine(configuration, bootstrap.snapshot())
  const first = retained.advance(allowance)
  assert.equal(first.status, 'suspended', first.error)
  assert.deepEqual(first.frontier, { index: 0, targetUserFuel: 20, userFuel: 25n,
    reached: [{ index: 0, targetUserFuel: 20 }, { index: 1, targetUserFuel: 21 }, { index: 2, targetUserFuel: 25 }] })
  const snapshot = retained.snapshot()
  const saved = parseUserProbe(snapshot)
  assert.deepEqual(saved.host.frontiers, { next: 3, userFuel: 25n })
  assert.equal(saved.main.status, 'returned')
  assert.deepEqual(saved.main.suspendedInstances, [])
  const value = state => Buffer.from(state.memories.find(item => item.id === 'user:1').bytes, 'base64').readUInt32LE(0)
  assert.equal(value(saved), 1)
  // Only this fixture's own frontier metadata is varied. Guest bytes, globals
  // and control stacks remain unchanged; the original predecessor stays valid.
  const invalidMetadata = [
    state => { delete state.tasks[0].pending.frontier.reached },
    state => { state.tasks[0].pending.frontier.reached.pop() },
    state => { state.tasks[0].pending.frontier.reached[1].index = 2 },
    state => { state.tasks[0].pending.frontier.reached[1].targetUserFuel = 22 },
    state => { state.host.frontiers.next = 2 },
    state => { state.tasks[0].pending.frontier.reached.pop(); state.host.frontiers.next = 2 },
  ]
  for (const change of invalidMetadata) {
    const candidate = parseUserProbe(snapshot)
    change(candidate)
    assert.throws(() => createAutomaticUserMachine(configuration, stringifyUserProbe(candidate)),
      (/** @type {any} */ error) => /^NATIVE_SNAPSHOT_INVALID(?::|$)/u.test(error.message))
  }
  // Strict admission and actual Asyncify rewind reconstruct this same paid poll.
  const cold = createAutomaticUserMachine(configuration, snapshot)
  assert.equal(cold.snapshot(), snapshot)
  const next = retained.advance(allowance)
  assert.deepEqual(cold.advance(allowance), next)
  assert.equal(next.status, 'suspended', next.error)
  assert.deepEqual(next.frontier, { index: 3, targetUserFuel: 26, userFuel: 50n,
    reached: [{ index: 3, targetUserFuel: 26 }] })
  assert.equal(cold.snapshot(), retained.snapshot())
  const successor = parseUserProbe(cold.snapshot())
  assert.equal(value(successor), 2)
  assert.deepEqual(successor.host.frontiers, { next: 4, userFuel: 50n })
  return { format: 'chronolog-native-user-frontier-regression/v1', status: 'passed',
    targets, first: first.frontier, next: next.frontier, snapshotSha256: hash(snapshot),
    successorSha256: hash(cold.snapshot()), exactColdSuccessor: true, resumedPaidPollChargedOnce: true,
    invalidFrontierMetadataRefusals: invalidMetadata.length, returnedBootstrapClearedSuspension: true }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert.equal(process.argv.length, 6, 'Pass --binaryen PATH --work-meter PATH')
  assert.equal(process.argv[2], '--binaryen'); assert.equal(process.argv[4], '--work-meter')
  const binaryen = (await import(pathToFileURL(resolve(process.argv[3])).href)).default
  const meterPath = resolve(process.argv[5])
  const { createContinuationWorkMeter } = await import(pathToFileURL(meterPath).href)
  const result = qualifyUserWorkFrontiers(binaryen, createContinuationWorkMeter, hash(await readFile(meterPath)))
  process.stdout.write(JSON.stringify(result, (_key, value) => typeof value === 'bigint' ? String(value) : value, 2) + '\n')
}
