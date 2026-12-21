#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// P1/P2 integration experiment. Executes the actual kernel's bootstrap before
// any worker starts; it does not implement a Linux scheduler or accepted profile.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const { values: options } = parseArgs({ options: {
  work: { type: 'string' }, binaryen: { type: 'string' }, kernel: { type: 'string' },
} })
assert.ok(options.work && options.binaryen,
  'Usage: node kernel-bootstrap-continuation.mjs --work PATH --binaryen PATH_TO_BINARYEN_INDEX_JS [--kernel PATH]')
const work = resolve(options.work)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const workRelative = relative(root, work)
assert.ok(workRelative === '..' || workRelative.startsWith(`..${sep}`), 'Keep generated kernel files outside this repository')
const compilerPath = resolve(options.binaryen)
const compilerPackage = JSON.parse(await readFile(join(dirname(compilerPath), 'package.json'), 'utf8'))
assert.equal(compilerPackage.name, 'binaryen')
assert.equal(compilerPackage.version, '123.0.0', 'The transformation is pinned to Binaryen 123.0.0')
const { default: binaryen } = await import(pathToFileURL(compilerPath).href)
const kernelPath = resolve(options.kernel ?? join(work, 'kernel-build/vmlinux.wasm'))
const input = await readFile(kernelPath)
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
// The constructor audit below applies to this exact source-built fixture, not
// to arbitrary kernels with start functions or passive segments.
const auditedKernelHash = 'eb32452d41c9c4389fcfdebe7dc1f8abc397e0cf8153f0f3c80c4b64d8bd77a2'
assert.equal(hash(input), auditedKernelHash, 'A changed kernel needs a new initializer/hidden-state audit')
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
const initialPages = Number(memoryTypes.imports[0].type.minimum)
assert.equal(memoryTypes.imports[0].module, 'env')
assert.equal(memoryTypes.imports[0].name, 'memory')
assert.equal(memoryTypes.imports[0].type.shared, true)
const maximumPages = 0xffff
const page = 65536
const stackPages = 16
const maximumSnapshotBytes = 64 * 1024 * 1024
const deviceTree = generate_devicetree({
  '#address-cells': 1,
  '#size-cells': 1,
  chosen: { 'rng-seed': new Uint8Array(64).fill(0x5a), bootargs: 'console=hvc0', ncpus: 1, sections },
  aliases: {},
  memory: { device_type: 'memory', reg: [0, maximumPages * page] },
  'reserved-memory': { '#address-cells': 1, '#size-cells': 1, ranges: undefined },
}, { memory_reservations: [] })

// Every mutable global is exposed; original globals also form a differential
// oracle against the kernel before Asyncify. The source-built fixture uses i32.
const module = binaryen.readBinary(input)
module.setFeatures(binaryen.Features.All)
const originals = []
for (let index = 0; index < module.getNumGlobals(); index++) {
  const global = binaryen.getGlobalInfo(module.getGlobalByIndex(index))
  if (!global.mutable) continue
  assert.equal(global.type, binaryen.i32, 'This fixed kernel probe requires i32 mutable globals')
  const exported = `chronolog_original_global_${index}`
  module.addGlobalExport(global.name, exported)
  originals.push({ internal: global.name, exported })
}
const baseline = new WebAssembly.Module(module.emitBinary())
const argumentKeys = [
  'asyncify-imports', 'asyncify-ignore-imports', 'asyncify-ignore-indirect',
  'asyncify-addlist', 'asyncify-removelist', 'asyncify-onlylist',
  'asyncify-propagate-addlist', 'asyncify-relocatable', 'asyncify-asserts',
  'asyncify-verbose', 'asyncify-memory', 'asyncify-in-secondary-memory',
  'asyncify-secondary-memory-size',
]
const savedArguments = argumentKeys.map(key => [key, binaryen.getPassArgument(key)])
const oldOptimize = binaryen.getOptimizeLevel(), oldShrink = binaryen.getShrinkLevel()
let transformed, transformedHash, globals
try {
  for (const key of argumentKeys) binaryen.setPassArgument(key, null)
  binaryen.setPassArgument('asyncify-imports', imports.filter(item => item.kind === 'function')
    .map(item => `${item.module}.${item.name}`).join(','))
  binaryen.setPassArgument('asyncify-in-secondary-memory', '1')
  binaryen.setPassArgument('asyncify-secondary-memory-size', String(stackPages))
  binaryen.setOptimizeLevel(0)
  binaryen.setShrinkLevel(0)
  module.runPasses(['asyncify'])
  module.addMemoryExport('asyncify_memory', 'chronolog_control_stack')
  globals = []
  for (let index = 0; index < module.getNumGlobals(); index++) {
    const global = binaryen.getGlobalInfo(module.getGlobalByIndex(index))
    if (!global.mutable) continue
    assert.equal(global.type, binaryen.i32)
    const exported = `chronolog_saved_global_${index}`
    module.addGlobalExport(global.name, exported)
    globals.push(exported)
  }
  assert.ok(module.validate(), 'Invalid transformed kernel')
  const bytes = new Uint8Array(module.emitBinary())
  transformedHash = hash(bytes)
  transformed = new WebAssembly.Module(bytes)
  await writeFile(join(work, 'kernel-bootstrap-asyncify.wasm'), bytes)
} finally {
  for (const [key, value] of savedArguments) binaryen.setPassArgument(key, value)
  binaryen.setOptimizeLevel(oldOptimize)
  binaryen.setShrinkLevel(oldShrink)
  module.dispose()
}

const stringify = (value, space) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? { bigint: String(item) } : item, space)
const parse = value => JSON.parse(value, (_key, item) => item?.bigint !== undefined ? BigInt(item.bigint) : item)
const encode = memory => Buffer.from(new Uint8Array(memory.buffer)).toString('base64')

function run(code, schedule, { omitPendingResult = false } = {}) {
  let saved = null
  const checkpointHashes = []
  for (let step = 0; step < 64; step++) {
    const memory = new WebAssembly.Memory({ initial: initialPages, maximum: maximumPages, shared: true })
    /** @type {{ exports: Record<string, any> }} */
    let instance
    let suspended = false
    let remaining = schedule[step % schedule.length]
    const host = saved ? parse(stringify(saved.host)) : { trace: [], workers: [], console: [], pending: null }
    if (omitPendingResult) host.pending = null
    const copy = (bytes, address, capacity) => {
      assert.ok(capacity >= bytes.length)
      new Uint8Array(memory.buffer, address >>> 0, bytes.length).set(bytes)
      return bytes.length
    }
    const perform = (name, args) => {
      const [a, b, c, d, e] = args
      switch (name) {
        case 'boot.get_devicetree': return a === 0 && b === 0 ? deviceTree.length : copy(deviceTree, a, b)
        case 'boot.get_initramfs': return copy(initramfs, a, b)
        case 'kernel.boot_console_write':
          host.console.push(Buffer.from(new Uint8Array(memory.buffer, a >>> 0, b >>> 0)).toString('base64'))
          return undefined
        case 'kernel.boot_console_close': host.console.push('closed'); return undefined
        case 'kernel.spawn_worker':
          host.workers.push({ fn: a, arg: b, name: new TextDecoder().decode(new Uint8Array(memory.buffer, c >>> 0, d >>> 0)), userMemory: e })
          return 0
        case 'kernel.return_address': return 0
        case 'kernel.get_now_nsec': return 1_000_000_000n
        default: throw new Error(`Unexpected bootstrap host call: ${name}`)
      }
    }
    const hostImports = { env: { memory } }
    for (const item of imports) {
      if (item.kind !== 'function') continue
      hostImports[item.module] ??= {}
      const name = `${item.module}.${item.name}`
      hostImports[item.module][item.name] = (...args) => {
        assert.ok(instance, 'The pinned start function must not invoke a host operation')
        if (instance.exports.asyncify_get_state?.() === 2) {
          assert.ok(host.pending, 'A resumed host call must retain its completed result')
          assert.equal(host.pending.name, name)
          assert.deepEqual(host.pending.args, args)
          const value = host.pending.value
          host.pending = null
          instance.exports.asyncify_stop_rewind()
          return value
        }
        const value = perform(name, args)
        host.trace.push({ name, args, value })
        if (code === transformed && --remaining === 0) {
          const stack = instance.exports.chronolog_control_stack
          new Uint8Array(stack.buffer).fill(0)
          const view = new DataView(stack.buffer)
          view.setUint32(0, 8, true)
          view.setUint32(4, stack.buffer.byteLength, true)
          host.pending = { name, args, value }
          suspended = true
          instance.exports.asyncify_start_unwind(0)
        }
        return value
      }
    }
    instance = new WebAssembly.Instance(code, hostImports)
    if (saved) {
      const bytes = Buffer.from(saved.memory, 'base64')
      assert.ok(bytes.length >= memory.buffer.byteLength && bytes.length <= maximumSnapshotBytes)
      memory.grow((bytes.length - memory.buffer.byteLength) / page)
      new Uint8Array(memory.buffer).set(bytes)
      new Uint8Array(instance.exports.chronolog_control_stack.buffer).set(Buffer.from(saved.stack, 'base64'))
      for (const [name, value] of saved.globals) instance.exports[name].value = value
      instance.exports.asyncify_start_rewind(0)
    }
    instance.exports.boot()
    assert.ok(memory.buffer.byteLength <= maximumSnapshotBytes)
    if (!suspended) {
      assert.equal(host.pending, null)
      assert.equal(host.workers.length, 1, 'Bootstrap must queue exactly the initial kernel task')
      assert.equal(host.workers[0].name, 'boot')
      return {
        memoryHash: hash(new Uint8Array(memory.buffer)),
        memoryBytes: memory.buffer.byteLength,
        globals: code === original ? null : originals.map(({ internal, exported }) => [internal, instance.exports[exported].value]),
        host, quanta: step + 1, checkpointHashes,
      }
    }
    instance.exports.asyncify_stop_unwind()
    saved = {
      format: 'chronolog-linux-bootstrap-continuation-probe/v1',
      programHash: transformedHash,
      memory: encode(memory),
      stack: encode(instance.exports.chronolog_control_stack),
      globals: globals.map(name => [name, instance.exports[name].value]),
      host,
    }
    const serialized = stringify(saved)
    checkpointHashes.push(hash(serialized))
    saved = parse(serialized)
  }
  throw new Error('Bootstrap exceeded the experimental transition bound')
}

const observation = (/** @type {{ quanta?: any, checkpointHashes?: any, [key: string]: any }} */ { quanta: _quanta, checkpointHashes: _hashes, ...result }) => result
const withoutGlobals = (/** @type {{ globals?: any, [key: string]: any }} */ { globals: _globals, ...result }) => result
const rawReference = run(original, [1_000_000])
const reference = run(baseline, [1_000_000])
assert.deepEqual(withoutGlobals(observation(reference)), withoutGlobals(observation(rawReference)),
  'Binaryen round-trip and added global exports must preserve the literal original kernel')
assert.deepEqual(observation(run(transformed, [1_000_000])), observation(reference), 'Asyncify must preserve original bootstrap behavior')
const cases = []
for (const schedule of [[1], [2], [3], [1, 3, 2]]) {
  const restored = run(transformed, schedule)
  assert.deepEqual(observation(restored), observation(reference), 'Fresh-instance restore must match the original kernel')
  assert.deepEqual(restored, run(transformed, schedule), 'Fixed schedules must produce identical checkpoint bytes')
  cases.push({ schedule, quanta: restored.quanta, checkpointHashes: restored.checkpointHashes })
}
assert.throws(() => run(transformed, [1], { omitPendingResult: true }), /completed result/)
const result = {
  format: 'chronolog-linux-bootstrap-continuation-probe-result/v1',
  recipeSha256: hash(await readFile(fileURLToPath(import.meta.url))),
  kernelSha256: hash(input),
  binaryenVersion: compilerPackage.version,
  binaryenEntrySha256: hash(await readFile(compilerPath)),
  transformedSha256: transformedHash,
  deviceTreeSha256: hash(deviceTree),
  pinnedInitializerAudit: {
    startFunction: '__wasm_init_memory',
    passiveDataSegments: 4807,
    allSegmentsInitializedAndDroppedBeforeSnapshot: true,
    laterMemoryInitOrDataDrop: false,
    laterTableMutationOrElementDrop: false,
    staticTableEntries: 5191,
    scope: 'Source review of the exact auditedKernelHash fixture; no general start/segment-state admission.',
  },
  result: observation(reference),
  cases,
  checks: {
    actualLinuxBootstrap: true,
    originalKernelEquivalence: true,
    literalOriginalKernelExecuted: true,
    freshMemoryAndInstances: true,
    completeBootstrapHostState: true,
    fixedScheduleSnapshotsEqual: true,
    missingHostResultRejected: true,
    workerTasksExecuted: false,
    arbitraryKernelTaskRestore: false,
    automaticInstructionFuel: false,
    acceptedDerivationProfile: false,
    untrustedSnapshotAdmission: false,
  },
}
await writeFile(join(work, 'kernel-bootstrap-continuation-result.json'), stringify(result, 2) + '\n')
process.stdout.write(stringify(result, 2) + '\n')
