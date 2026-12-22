#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Fixed P1/P2 research fixture: suspend the actual first Linux kernel task at
// an atomic wait. This is not a scheduler, a user-process runtime, or a profile.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const options = {}
for (let index = 2; index < process.argv.length; index += 2) {
  const flag = process.argv[index], value = process.argv[index + 1]
  assert.ok(['--work', '--binaryen', '--child'].includes(flag) && value && !value.startsWith('--'),
    'Usage: node kernel-wait-continuation.mjs --work PATH --binaryen PATH_TO_BINARYEN_INDEX_JS')
  assert.equal(options[flag], undefined, `Duplicate option ${flag}`)
  options[flag] = value
}
assert.ok(options['--work'] && options['--binaryen'], 'Provide --work and --binaryen')
// The fixed fixture has finite host/work-image limits. This local watchdog also
// stops a regression that loops between imports; it is not deterministic fuel.
if (options['--child'] === undefined) {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2), '--child', 'true'], {
    encoding: 'utf8', timeout: 90_000, maxBuffer: 2 * 1024 * 1024,
  })
  process.stdout.write(child.stdout ?? '')
  process.stderr.write(child.stderr ?? '')
  if (child.error) process.stderr.write(`Kernel wait probe watchdog: ${child.error.message}\n`)
  process.exit(child.status ?? 1)
}

const work = resolve(options['--work'])
const compilerPath = resolve(options['--binaryen'])
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const stringify = (value, space) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? { bigint: String(item) } : item, space)
const parse = value => JSON.parse(value, (_key, item) => item?.bigint !== undefined ? BigInt(item.bigint) : item)
const clone = value => parse(stringify(value))
const page = 65_536
const maximumPages = 0xffff
const stackPages = 16
const maxImageBytes = 64 * 1024 * 1024
const maxHostCalls = 100_000
const clock = { epochNs: 1_000_000_000n, incrementPerReadNs: 1_000_000n }
const auditedKernelHash = 'eb32452d41c9c4389fcfdebe7dc1f8abc397e0cf8153f0f3c80c4b64d8bd77a2'
const reportFile = join(work, 'kernel-wait-continuation-result.json')
let phase = 'compiler'
let lastObservation

try {
  const compilerPackage = JSON.parse(await readFile(join(dirname(compilerPath), 'package.json'), 'utf8'))
  assert.equal(compilerPackage.name, 'binaryen')
  assert.equal(compilerPackage.version, '123.0.0')
  const { default: binaryen } = await import(pathToFileURL(compilerPath).href)
  const input = new Uint8Array(await readFile(join(work, 'kernel-build/vmlinux.wasm')))
  assert.equal(hash(input), auditedKernelHash, 'A changed kernel needs a new hidden-state audit')
  const original = new WebAssembly.Module(input)
  const imports = WebAssembly.Module.imports(original)
  const custom = name => {
    const found = WebAssembly.Module.customSections(original, name)
    assert.equal(found.length, 1, `Missing/ambiguous ${name}`)
    return new Uint8Array(found[0])
  }
  const sections = JSON.parse(new TextDecoder().decode(custom('.linux.sections')))
  const initramfs = custom('.linux.initramfs')
  const runtimePath = join(work, 'runtime/kernel/dist')
  const { read_wasm_memories } = await import(pathToFileURL(join(runtimePath, 'wasm_binary.js')).href)
  const { generate_devicetree } = await import(pathToFileURL(join(runtimePath, 'devicetree.js')).href)
  const memoryTypes = read_wasm_memories(input)
  assert.equal(memoryTypes.imports.length, 1)
  assert.equal(memoryTypes.definitions.length, 0)
  assert.equal(memoryTypes.imports[0].module, 'env')
  assert.equal(memoryTypes.imports[0].name, 'memory')
  assert.equal(memoryTypes.imports[0].type.shared, true)
  const initialPages = Number(memoryTypes.imports[0].type.minimum)
  const deviceTree = generate_devicetree({
    '#address-cells': 1, '#size-cells': 1,
    chosen: { 'rng-seed': new Uint8Array(64).fill(0x5a), bootargs: 'console=hvc0', ncpus: 1, sections },
    aliases: {}, memory: { device_type: 'memory', reg: [0, maximumPages * page] },
    'reserved-memory': { '#address-cells': 1, '#size-cells': 1, ranges: undefined },
  }, { memory_reservations: [] })

  // This exact kernel's constructor initializes and drops all 4,807 passive
  // data segments. No other function uses init/drop, and its table is static.
  // Instantiating on zero memory before restoring bytes normalizes hidden state.
  const sourceModule = binaryen.readBinary(input)
  sourceModule.setFeatures(binaryen.Features.All)
  sourceModule.addFunctionImport('chronolog_wait_probe_wait32', 'chronolog_wait_probe', 'wait32',
    binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i64]), binaryen.i32)
  sourceModule.addFunctionImport('chronolog_wait_probe_wait64', 'chronolog_wait_probe', 'wait64',
    binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i64, binaryen.i64]), binaryen.i32)
  sourceModule.addFunctionImport('chronolog_wait_probe_notify', 'chronolog_wait_probe', 'notify',
    binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]), binaryen.i32)
  let text = sourceModule.emitText()
  sourceModule.dispose()
  const counts = { wait32: 0, wait64: 0, notify: 0 }
  const expectedSites = [...text.matchAll(/^\s*\(memory\.atomic\.(?:wait32|wait64|notify)\b/gm)].length
  // Binaryen's fixed textual output places the instruction and optional offset
  // on one line. Supplying offset separately preserves unsigned effective-address
  // overflow, argument evaluation order, and the original alignment checks.
  text = text.replace(/^(\s*)\(memory\.atomic\.(wait32|wait64|notify)(?: offset=(\d+))?$/gm,
    (_match, indent, kind, offset) => {
      counts[kind]++
      return `${indent}(call $chronolog_wait_probe_${kind} (i32.const ${offset ?? 0})`
    })
  assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), expectedSites, 'Unknown atomic memarg syntax')
  assert.equal(counts.wait32, 26)
  assert.equal(counts.wait64, 2)
  assert.equal(counts.notify, 2331)
  const module = binaryen.parseText(text)
  text = ''
  module.setFeatures(binaryen.Features.All)
  const originalGlobals = []
  for (let index = 0; index < module.getNumGlobals(); index++) {
    const global = binaryen.getGlobalInfo(module.getGlobalByIndex(index))
    if (!global.mutable) continue
    assert.equal(global.type, binaryen.i32)
    const name = `chronolog_wait_original_global_${index}`
    module.addGlobalExport(global.name, name)
    originalGlobals.push({ internal: global.name, exported: name })
  }
  assert.ok(module.validate(), 'Invalid wait-lowered kernel')
  const lowered = new WebAssembly.Module(module.emitBinary())
  const passKeys = [
    'asyncify-imports', 'asyncify-ignore-imports', 'asyncify-ignore-indirect', 'asyncify-onlylist',
    'asyncify-whitelist', 'asyncify-removelist', 'asyncify-blacklist', 'asyncify-addlist',
    'asyncify-propagate-addlist', 'asyncify-relocatable', 'asyncify-asserts', 'asyncify-verbose',
    'asyncify-memory', 'asyncify-in-secondary-memory', 'asyncify-secondary-memory-size',
  ]
  const savedArguments = passKeys.map(key => [key, binaryen.getPassArgument(key)])
  const oldOptimize = binaryen.getOptimizeLevel(), oldShrink = binaryen.getShrinkLevel(), oldDebug = binaryen.getDebugInfo()
  let transformed, transformedHash, savedGlobals
  try {
    for (const key of passKeys) binaryen.setPassArgument(key, null)
    binaryen.setPassArgument('asyncify-imports', 'chronolog_wait_probe.wait32,chronolog_wait_probe.wait64')
    binaryen.setPassArgument('asyncify-in-secondary-memory', '1')
    binaryen.setPassArgument('asyncify-secondary-memory-size', String(stackPages))
    binaryen.setOptimizeLevel(0); binaryen.setShrinkLevel(0); binaryen.setDebugInfo(false)
    module.runPasses(['asyncify'])
    module.addMemoryExport('asyncify_memory', 'chronolog_wait_control_stack')
    savedGlobals = []
    for (let index = 0; index < module.getNumGlobals(); index++) {
      const global = binaryen.getGlobalInfo(module.getGlobalByIndex(index))
      if (!global.mutable) continue
      assert.equal(global.type, binaryen.i32)
      const name = `chronolog_wait_saved_global_${index}`
      module.addGlobalExport(global.name, name)
      savedGlobals.push(name)
    }
    assert.ok(module.validate(), 'Invalid Asyncify wait kernel')
    const bytes = new Uint8Array(module.emitBinary())
    transformedHash = hash(bytes)
    transformed = new WebAssembly.Module(bytes)
    await writeFile(join(work, 'kernel-wait-asyncify.wasm'), bytes)
  } finally {
    for (const [key, value] of savedArguments) binaryen.setPassArgument(key, value)
    binaryen.setOptimizeLevel(oldOptimize); binaryen.setShrinkLevel(oldShrink); binaryen.setDebugInfo(oldDebug)
    module.dispose()
  }

  const WAIT_BOUNDARY = Symbol('wait boundary')
  const initialHost = () => ({ trace: [], workers: [], console: [], pending: null, clockReads: 0n, clockAdvanceNs: 0n, waitSerial: 0, hostCalls: 0, bootstrapGlobals: [] })
  const encodeMemory = memory => Buffer.from(new Uint8Array(memory.buffer)).toString('base64')

  function createMachine(code, snapshot) {
    const restored = snapshot === undefined ? undefined : parse(snapshot)
    if (restored) {
      assert.equal(restored.format, 'chronolog-linux-wait-continuation-probe/v1')
      assert.equal(restored.programHash, transformedHash, 'Wrong continuation program')
      assert.ok(restored.host.pending, 'A wait continuation must retain its pending wait state')
    }
    const host = restored ? clone(restored.host) : initialHost()
    const memory = new WebAssembly.Memory({ initial: initialPages, maximum: maximumPages, shared: true })
    /** @type {{ exports: Record<string, any> }} */
    /** @type {{ exports: Record<string, any> } | undefined} */
    let instance
    let entry = restored?.entry
    let suspended = false
    let completion
    const trace = event => {
      assert.ok(++host.hostCalls <= maxHostCalls, 'Fixture host-operation limit exceeded')
      host.trace.push(event)
    }
    const address = (offset, pointer, width) => {
      const effective = (offset >>> 0) + (pointer >>> 0)
      if (effective % width !== 0 || effective > memory.buffer.byteLength - width) {
        throw new WebAssembly.RuntimeError('Invalid atomic address')
      }
      return effective
    }
    const clockNow = () => clock.epochNs + host.clockReads * clock.incrementPerReadNs + host.clockAdvanceNs
    const wait = (width, offset, pointer, expected, timeoutNs) => {
      const at = address(offset, pointer, width)
      if (instance?.exports.asyncify_get_state?.() === 2) {
        assert.ok(host.pending && completion, 'Wait continuation requires an explicit completion')
        assert.deepEqual([width, at, expected, timeoutNs], [host.pending.width, host.pending.address, host.pending.expected, host.pending.timeoutNs])
        const result = completion.kind === 'notification' ? 0 : 2
        trace({ kind: 'wait-completed', token: host.pending.token, completion: clone(completion), result })
        host.pending = null
        completion = undefined
        instance.exports.asyncify_stop_rewind()
        return result
      }
      const actual = width === 4 ? Atomics.load(new Int32Array(memory.buffer, at, 1), 0)
        : Atomics.load(new BigInt64Array(memory.buffer, at, 1), 0)
      if (actual !== expected) { trace({ kind: 'wait-immediate', width, address: at, expected, timeoutNs, result: 1 }); return 1 }
      if (timeoutNs === 0n) { trace({ kind: 'wait-immediate', width, address: at, expected, timeoutNs, result: 2 }); return 2 }
      assert.ok(instance, 'The audited constructor must never block on fresh memory')
      assert.equal(host.pending, null)
      host.pending = {
        token: ++host.waitSerial, width, address: at, expected, timeoutNs,
        deadlineNs: timeoutNs < 0n ? null : clockNow() + timeoutNs,
      }
      trace({ kind: 'wait-entered', ...host.pending })
      if (code === lowered) throw WAIT_BOUNDARY
      const stack = instance.exports.chronolog_wait_control_stack
      new Uint8Array(stack.buffer).fill(0)
      const view = new DataView(stack.buffer)
      view.setUint32(0, 8, true); view.setUint32(4, stack.buffer.byteLength, true)
      suspended = true
      instance.exports.asyncify_start_unwind(0)
      return 0
    }
    const hostImports = {
      env: { memory },
      chronolog_wait_probe: {
        wait32: (offset, pointer, expected, timeout) => wait(4, offset, pointer, expected, timeout),
        wait64: (offset, pointer, expected, timeout) => wait(8, offset, pointer, expected, timeout),
        notify: (offset, pointer, count) => {
          const at = address(offset, pointer, 4)
          // Constructor normalization has no external waiter; it is not replayed
          // as an application operation. No other task instance runs in this probe.
          if (!instance) return 0
          trace({ kind: 'notify', address: at, count: count >>> 0, woken: 0 })
          return 0
        },
      },
    }
    const copy = (bytes, pointer, capacity) => {
      assert.ok((capacity >>> 0) >= bytes.length)
      new Uint8Array(memory.buffer, pointer >>> 0, bytes.length).set(bytes)
      return bytes.length
    }
    const perform = (name, args) => {
      const [a, b, c, d, e] = args
      switch (name) {
        case 'boot.get_devicetree': return a === 0 && b === 0 ? deviceTree.length : copy(deviceTree, a, b)
        case 'boot.get_initramfs': return copy(initramfs, a, b)
        case 'kernel.get_now_nsec': host.clockReads++; return clockNow()
        case 'kernel.return_address': return 0
        case 'kernel.boot_console_write': host.console.push(Buffer.from(new Uint8Array(memory.buffer, a >>> 0, b >>> 0)).toString('base64')); return undefined
        case 'kernel.boot_console_close': host.console.push('closed'); return undefined
        case 'kernel.spawn_worker':
          assert.equal(e, 0, 'This fixture does not admit a user address space')
          host.workers.push({ fn: a, arg: b, name: new TextDecoder().decode(new Uint8Array(memory.buffer, c >>> 0, d >>> 0)), userMemory: e })
          return 0
        default: throw new Error(`Unsupported actual-kernel host operation: ${name}`)
      }
    }
    for (const item of imports) {
      if (item.kind !== 'function') continue
      hostImports[item.module] ??= {}
      const name = `${item.module}.${item.name}`
      hostImports[item.module][item.name] = (...args) => {
        assert.ok(instance, 'The audited constructor does not call host services')
        const value = perform(name, args)
        trace({ kind: 'host-call', name, args, value: value ?? null })
        return value
      }
    }
    const instantiate = () => {
      // Avoid exposing the preceding instance to constructor callbacks.
      instance = undefined
      instance = new WebAssembly.Instance(code, hostImports)
    }
    instantiate()
    const live = () => { assert.ok(instance); return instance }
    if (restored) {
      const bytes = Buffer.from(restored.memory, 'base64')
      assert.ok(bytes.length >= memory.buffer.byteLength && bytes.length <= maxImageBytes && bytes.length % page === 0)
      memory.grow((bytes.length - memory.buffer.byteLength) / page)
      new Uint8Array(memory.buffer).set(bytes)
      const stack = Buffer.from(restored.stack, 'base64')
      assert.equal(stack.length, stackPages * page)
      new Uint8Array(live().exports.chronolog_wait_control_stack.buffer).set(stack)
      assert.deepEqual(restored.globals.map(([name]) => name), savedGlobals)
      for (const [name, value] of restored.globals) live().exports[name].value = value
    } else {
      live().exports.boot()
      assert.equal(host.workers.length, 1)
      assert.equal(host.workers[0].name, 'boot')
      entry = { ...host.workers[0] }
      host.bootstrapGlobals = originalGlobals.map(({ internal, exported }) => [internal, live().exports[exported].value])
      // The upstream worker entry uses its own kernel instance on shared memory.
      instantiate()
    }
    const observation = () => ({
      memoryHash: hash(new Uint8Array(memory.buffer)), memoryBytes: memory.buffer.byteLength,
      globals: originalGlobals.map(({ internal, exported }) => [internal, live().exports[exported].value]),
      host: clone(host), entry,
    })
    return {
      run(wake) {
        suspended = false
        if (host.pending) {
          assert.ok(wake && wake.token === host.pending.token, 'Completion must match the pending wait token')
          assert.ok(wake.kind === 'notification' || wake.kind === 'timeout', 'Invalid wait completion')
          if (wake.kind === 'timeout') {
            assert.ok(host.pending.deadlineNs !== null && wake.nowNs >= host.pending.deadlineNs, 'Timeout is not due')
            assert.ok(wake.nowNs >= clockNow(), 'Fixture time must not regress')
            host.clockAdvanceNs += wake.nowNs - clockNow()
          }
          completion = clone(wake)
          live().exports.asyncify_start_rewind(0)
        } else assert.equal(wake, undefined, 'A fresh task cannot consume a wake')
        try { live().exports.__indirect_function_table.get(entry.fn >>> 0)(entry.arg) }
        catch (error) {
          if (error !== WAIT_BOUNDARY) { lastObservation = observation(); throw error }
        }
        assert.ok(memory.buffer.byteLength <= maxImageBytes)
        const observed = observation()
        lastObservation = observed
        if (code === lowered) return { observation: observed }
        assert.ok(suspended, 'The initial kernel task did not suspend at an atomic wait')
        live().exports.asyncify_stop_unwind()
        const snapshotText = stringify({
          format: 'chronolog-linux-wait-continuation-probe/v1', programHash: transformedHash,
          memory: encodeMemory(memory), stack: encodeMemory(live().exports.chronolog_wait_control_stack),
          globals: savedGlobals.map(name => [name, live().exports[name].value]), host, entry,
        })
        return { observation: observed, snapshot: snapshotText, snapshotHash: hash(snapshotText) }
      },
    }
  }

  phase = 'actual initial task, lowered baseline'
  const baseline = createMachine(lowered).run()
  phase = 'actual initial task, Asyncify first wait'
  const live = createMachine(transformed)
  const first = live.run()
  assert.deepEqual(first.observation, baseline.observation, 'Asyncify must preserve state at the actual first wait')
  const repeat = createMachine(transformed).run()
  assert.equal(first.snapshot, repeat.snapshot, 'Fixed inputs must produce identical first-wait snapshots')
  await writeFile(join(work, 'kernel-wait-first-checkpoint.json'), first.snapshot + '\n')

  phase = 'explicit wait completion and fresh restore'
  const pending = first.observation.host.pending
  const wake = pending.deadlineNs === null ? { kind: 'notification', token: pending.token }
    : { kind: 'timeout', token: pending.token, nowNs: pending.deadlineNs }
  const uninterrupted = live.run(wake)
  const resumed = createMachine(transformed, first.snapshot).run(wake)
  assert.deepEqual(resumed, uninterrupted, 'Fresh restore must agree with the retained-instance continuation')
  assert.ok(resumed.observation.host.waitSerial > first.observation.host.waitSerial)
  assert.throws(() => createMachine(transformed, first.snapshot).run({ ...wake, token: wake.token + 1 }), /pending wait token/)
  const missingWait = parse(first.snapshot)
  missingWait.host.pending = null
  assert.throws(() => createMachine(transformed, stringify(missingWait)), /pending wait state/)
  if (pending.deadlineNs === null) {
    assert.throws(() => createMachine(transformed, first.snapshot).run({
      kind: 'timeout', token: pending.token, nowNs: 1n << 62n,
    }), /Timeout is not due/)
  }
  const result = {
    format: 'chronolog-linux-wait-continuation-probe-result/v1', status: 'passed',
    kernelSha256: auditedKernelHash, binaryenVersion: compilerPackage.version, transformedSha256: transformedHash,
    recipeSha256: hash(await readFile(fileURLToPath(import.meta.url))), deviceTreeSha256: hash(deviceTree),
    atomicSites: counts, clock, maxHostCalls, maxImageBytes,
    completionInput: wake, memoryBytes: first.observation.memoryBytes, stackBytes: stackPages * page,
    firstWait: first.observation.host.pending, nextWait: resumed.observation.host.pending,
    originalGlobalsAtWait: first.observation.globals,
    queuedWorkers: first.observation.host.workers,
    console: first.observation.host.console.map(text => Buffer.from(text, 'base64').toString('utf8')).join(''),
    firstCheckpointHash: first.snapshotHash, resumedCheckpointHash: resumed.snapshotHash,
    checks: {
      actualInitialKernelTask: true, atomicWaitSuspension: true, waitLoweredBaselineEquivalence: true,
      explicitWaitCompletion: true, freshMemoryAndInstanceRestore: true,
      fixedInputSnapshotsEqual: true, wrongWaitTokenRejected: true, missingWaitStateRejected: true,
      indefiniteTimeoutRejected: pending.deadlineNs === null,
      nativeAtomicWaitOracle: false, otherQueuedTasksExecuted: false,
      actualLinuxTaskSwitchCompletion: false, generalTimeoutScheduling: false,
      automaticInstructionFuel: false, untrustedSnapshotAdmission: false, acceptedDerivationProfile: false,
    },
  }
  await writeFile(reportFile, stringify(result, 2) + '\n')
  process.stdout.write(stringify(result, 2) + '\n')
} catch (error) {
  const result = {
    format: 'chronolog-linux-wait-continuation-probe-result/v1', status: 'blocked', phase,
    kernelSha256: auditedKernelHash, error: error instanceof Error ? error.message : String(error),
    observation: lastObservation,
  }
  await writeFile(reportFile, stringify(result, 2) + '\n')
  process.stderr.write(stringify(result, 2) + '\n')
  process.exitCode = 1
}
