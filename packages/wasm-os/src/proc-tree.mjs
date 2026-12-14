//! Unlock 2 — Sleep-at-Zero-Cost Resident Daemons & Reactive Agent Loops (`chronolog/proc-tree`).
//!
//! Bind a `chronolog/proc-tree` topic, spawn declarative WASI+Asyncify resident processes,
//! deliver inbox events or signals, O(1) CoW-fork live continuations, and run a zero-CPU
//! reactive driver (`createProcTreeDriver`) that only steps suspended processes when an inbox
//! delivery or deterministic deadline (`nextDeadlineMs`) wakes them.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { optionalArtifactPath, requireOptionalArtifact } from './optional-artifacts.mjs'
import { readStarterPackageBytes } from './packages.mjs'
import {
  instrumentWasmModule, WASM_FUEL_GLOBAL_EXPORT,
  putPackageDag,
  putWasiProcV3Descriptor,
  putWasmContinuationProgram,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel'

const appArtifact = file => optionalArtifactPath('wasm-os-apps', file)

export const INTERACTIVE_APPS = Object.freeze({
  'pi': Object.freeze({
    name: 'pi',
    kind: 'tui',
    wasmPath: appArtifact('pi.continuation.wasm'),
    manifestPath: appArtifact('pi.continuation.json'),
    description: 'Minimalist POSIX coding agent TUI with virtual OpenAI LLM bridge',
  }),
})

/** Load a pre-instrumented Asyncify continuation program (`pi`) with zero binaryen at runtime. */
export function readInteractiveAppProgram(name) {
  if (!Object.hasOwn(INTERACTIVE_APPS, name)) return null
  const spec = INTERACTIVE_APPS[name]
  const manifest = JSON.parse(readFileSync(requireOptionalArtifact(spec.manifestPath, 'wasm-os-apps'), 'utf8'))
  const bytes = new Uint8Array(readFileSync(requireOptionalArtifact(spec.wasmPath, 'wasm-os-apps')))
  return { ...manifest, bytes }
}

const PAGE = 65_536
const PREFIX = '__chronolog_continuation_'
const IMPORT_MOD = 'chronolog_continuation'
const IMPORT_NAME = 'poll'
const TRANSFORM_FORMAT = 'chronolog-asyncify-secondary-memory-prototype/v1'
const POLL_FN = `${PREFIX}poll`
const PASS_KEYS = [
  'asyncify-imports', 'asyncify-ignore-imports', 'asyncify-ignore-indirect', 'asyncify-onlylist',
  'asyncify-whitelist', 'asyncify-removelist', 'asyncify-blacklist', 'asyncify-addlist',
  'asyncify-propagate-addlist', 'asyncify-relocatable', 'asyncify-asserts', 'asyncify-verbose',
  'asyncify-memory', 'asyncify-in-secondary-memory', 'asyncify-secondary-memory-size',
]

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

// Imports where a guest may wait for input. `polls: 'io'` suspends only after these.
const WAIT_IMPORTS = new Map([
  ['wasi_snapshot_preview1.fd_read', 'eagain'], ['wasi_snapshot_preview1.poll_oneoff', 'eagain'],
  ['wasi_snapshot_preview1.sched_yield', 'always'], ['chronolog_proc.await_input', 'zero'],
])
const EAGAIN = 6
const EINTR = 27
/**
 * A program that exports its libc `raise(signo)` (and does not take signals itself through
 * `wasi_ext.sig_next`) gets its signals where it waits under `polls: 'io'`: a read or poll that
 * would block raises each queued signal, which runs the program's handler (CPython's raises
 * KeyboardInterrupt on SIGINT) or its default action, and returns EINTR, as an interrupted read
 * does. A job only ever stops at such a wait, so no signal is left waiting behind running code.
 */
export const SIGNAL_EXPORT = 'raise'

/**
 * Compile an arbitrary Wasm / WASI (`wasm32-wasip1`) binary into a deterministic Asyncify
 * resumable continuation program (`chronolog-wasm-continuation-program/v1`) for `chronolog/proc-tree`.
 *
 * `polls: 'fuel'` lets the process stop at every fuel check, so it runs in bounded quanta.
 * `polls: 'io'` stops it only where it waits for input: after a read, poll or `await_input`
 * that would block, after which the call is made once more. A quantum then runs until the
 * program waits or exits, and Asyncify instruments only the functions that can reach such a
 * call, which keeps a large program's continuation small enough to ship.
 */
export async function compileResumableWasm(source, {
  maxMemoryBytes = 16 * 1024 * 1024,
  stackMemoryBytes = 4 * PAGE,
  maxCounterBytes = 32,
  allowWasi = true,
  optimize = 'auto',
  polls = 'fuel',
} = {}) {
  if (polls !== 'fuel' && polls !== 'io') throw new Error('WASM_CONTINUATION_POLLS_INVALID')
  const { default: binaryen } = await import('binaryen')
  const raw = new Uint8Array(source)
  const numeric = (t) => {
    if (t === binaryen.i32) return 'i32'
    if (t === binaryen.i64) return 'i64'
    if (t === binaryen.f32) return 'f32'
    if (t === binaryen.f64) return 'f64'
    throw new Error('WASM_CONTINUATION_UNSUPPORTED:reference_or_vector_value')
  }
  const numericTypes = (t) => binaryen.expandType(t).map(numeric)
  const set = (name, ...vals) => binaryen[`_Binaryen${name}`](...vals)
  const get = (name, ...vals) => binaryen[`_Binaryen${name}`](...vals)

  const instrumentPolls = (mod, expr, fuelName, debit) => {
    if (expr === 0) return 0
    const info = binaryen.getExpressionInfo(expr)
    if (info.type !== binaryen.unreachable && info.type !== binaryen.none) numericTypes(info.type)
    const child = (name, v) => { if (v !== 0) set(name, expr, instrumentPolls(mod, v, fuelName, debit)) }
    if (info.id === binaryen.CallId && debit.waits.has(info.target)) binaryen.Call.setTarget(expr, debit.waits.get(info.target))
    const children = (name, vals) => { vals.forEach((v, i) => set(name, expr, i, instrumentPolls(mod, v, fuelName, debit))) }
    switch (info.id) {
      case binaryen.BlockId: children('BlockSetChildAt', info.children); break
      case binaryen.IfId: {
        child('IfSetCondition', info.condition)
        child('IfSetIfTrue', info.ifTrue)
        child('IfSetIfFalse', info.ifFalse)
        const cond = binaryen.getExpressionInfo(info.condition)
        if (cond.id === binaryen.BinaryId) {
          const left = binaryen.getExpressionInfo(cond.left)
          const right = binaryen.getExpressionInfo(cond.right)
          const zero = right.id === binaryen.ConstId ? right.value : null
          if (debit.fuelPolls && cond.op === binaryen.LtSInt64 && left.id === binaryen.GlobalGetId && left.name === fuelName &&
              zero !== null && typeof zero === 'object' && !Array.isArray(zero) && zero.low === 0 && zero.high === 0 &&
              binaryen.getExpressionInfo(info.ifTrue).id === binaryen.UnreachableId && info.ifFalse === 0) {
            debit.checks++
            return mod.block(null, [expr, mod.call(POLL_FN, [], binaryen.none)])
          }
        }
        break
      }
      case binaryen.LoopId: child('LoopSetBody', info.body); break
      case binaryen.BreakId: child('BreakSetCondition', info.condition); child('BreakSetValue', info.value); break
      case binaryen.SwitchId: child('SwitchSetCondition', info.condition); child('SwitchSetValue', info.value); break
      case binaryen.CallId: children('CallSetOperandAt', info.operands); break
      case binaryen.CallIndirectId: child('CallIndirectSetTarget', info.target); children('CallIndirectSetOperandAt', info.operands); break
      case binaryen.LocalSetId: child('LocalSetSetValue', info.value); break
      case binaryen.GlobalSetId: {
        if (info.name === fuelName) {
          const val = binaryen.getExpressionInfo(info.value)
          if (val.id === binaryen.BinaryId) {
            const right = binaryen.getExpressionInfo(val.right)
            if (right.id === binaryen.ConstId && typeof right.value === 'object' && !Array.isArray(right.value)) {
              debit.max = Math.max(debit.max, right.value.low >>> 0)
            }
          }
        }
        child('GlobalSetSetValue', info.value); break
      }
      case binaryen.LoadId: child('LoadSetPtr', info.ptr); break
      case binaryen.StoreId: child('StoreSetPtr', info.ptr); child('StoreSetValue', info.value); break
      case binaryen.UnaryId: child('UnarySetValue', info.value); break
      case binaryen.BinaryId: child('BinarySetLeft', info.left); child('BinarySetRight', info.right); break
      case binaryen.SelectId: child('SelectSetIfTrue', info.ifTrue); child('SelectSetIfFalse', info.ifFalse); child('SelectSetCondition', info.condition); break
      case binaryen.DropId: child('DropSetValue', info.value); break
      case binaryen.ReturnId: child('ReturnSetValue', info.value); break
      case binaryen.MemoryGrowId: child('MemoryGrowSetDelta', info.delta); break
      case binaryen.MemoryCopyId: debit.bulk = true; child('MemoryCopySetDest', info.dest); child('MemoryCopySetSource', info.source); child('MemoryCopySetSize', info.size); break
      case binaryen.MemoryFillId: debit.bulk = true; child('MemoryFillSetDest', info.dest); child('MemoryFillSetValue', info.value); child('MemoryFillSetSize', info.size); break
      case binaryen.TupleMakeId: children('TupleMakeSetOperandAt', info.operands); break
      case binaryen.TupleExtractId: child('TupleExtractSetTuple', info.tuple); break
      case binaryen.NopId: case binaryen.LocalGetId: case binaryen.GlobalGetId: case binaryen.ConstId:
      case binaryen.MemorySizeId: case binaryen.UnreachableId: break
      default: throw new Error(`WASM_CONTINUATION_UNSUPPORTED:expression_${info.id}`)
    }
    return expr
  }

  const instrumented = instrumentWasmModule(raw, {
    memoryMaxBytes: maxMemoryBytes,
    ...(allowWasi ? { allowWasiImports: true, allowProcImports: true, allowHttpWait: true } : {}),
  })
  const mod = binaryen.readBinary(instrumented.bytes)
  const prev = {
    opt: binaryen.getOptimizeLevel(), shrink: binaryen.getShrinkLevel(), dbg: binaryen.getDebugInfo(),
    fm: binaryen.getFastMath(), lmu: binaryen.getLowMemoryUnused(), zfm: binaryen.getZeroFilledMemory(),
  }
  try {
    binaryen.setOptimizeLevel(0); binaryen.setShrinkLevel(0); binaryen.setDebugInfo(false)
    binaryen.setFastMath(false); binaryen.setLowMemoryUnused(false); binaryen.setZeroFilledMemory(false)
    mod.setFeatures(binaryen.Features.All)
    let raise = null
    if (mod.getExport(SIGNAL_EXPORT)) {
      const fn = binaryen.getFunctionInfo(mod.getFunction(binaryen.getExportInfo(mod.getExport(SIGNAL_EXPORT)).value))
      if (fn.params === binaryen.i32 && fn.results === binaryen.i32) raise = fn.name
      mod.removeExport(SIGNAL_EXPORT)
    }
    const entries = []
    for (let i = 0; i < mod.getNumExports(); i++) {
      const exp = binaryen.getExportInfo(mod.getExportByIndex(i))
      if (exp.kind === binaryen.ExternalFunction) {
        const fn = binaryen.getFunctionInfo(mod.getFunction(exp.value))
        entries.push({ name: exp.name, params: numericTypes(fn.params), results: numericTypes(fn.results) })
      }
    }
    const fns = Array.from({ length: mod.getNumFunctions() }, (_, i) => mod.getFunctionByIndex(i))
    if (!mod.hasMemory()) mod.setMemory(1, maxMemoryBytes / PAGE, null, null, false, false, '0')
    mod.addMemoryExport('0', `${PREFIX}memory`)
    const fuelName = binaryen.getExportInfo(mod.getExport(WASM_FUEL_GLOBAL_EXPORT)).value
    mod.addFunctionImport(POLL_FN, IMPORT_MOD, IMPORT_NAME, binaryen.none, binaryen.none)
    const debit = { max: 0, checks: 0, bulk: false, fuelPolls: polls === 'fuel', waits: new Map() }
    let signals = null
    const imported = (module, base) => fns.map(fn => binaryen.getFunctionInfo(fn)).find(f => f.module === module && f.base === base)
    if (polls === 'io' && raise && !imported('wasi_ext', 'sig_next')) {
      // Take each queued signal (through 4 bytes at address 0, restored before the handler runs)
      // and raise it. Returns whether one was taken.
      const next = `${PREFIX}sig_next`
      mod.addFunctionImport(next, 'wasi_ext', 'sig_next', binaryen.i32, binaryen.i32)
      const [saved, signo, taken] = [0, 1, 2]
      const get = i => mod.local.get(i, binaryen.i32)
      const body = mod.block(null, [
        mod.loop('next', mod.block(null, [
          mod.local.set(saved, mod.i32.load(0, 4, mod.i32.const(0))),
          mod.drop(mod.call(next, [mod.i32.const(0)], binaryen.i32)),
          mod.local.set(signo, mod.i32.load(0, 4, mod.i32.const(0))),
          mod.i32.store(0, 4, mod.i32.const(0), get(saved)),
          mod.if(get(signo), mod.block(null, [
            mod.drop(mod.call(raise, [get(signo)], binaryen.i32)),
            mod.local.set(taken, mod.i32.const(1)),
            mod.br('next'),
          ])),
        ])),
        get(taken),
      ], binaryen.i32)
      signals = `${PREFIX}signals`
      mod.addFunction(signals, binaryen.none, binaryen.i32, [binaryen.i32, binaryen.i32, binaryen.i32], body)
    }
    if (polls === 'io') {
      // Route each waiting import through a wrapper: call it, and when it would block, stop at
      // the poll (the host suspends the process there) and call it again once resumed. A wait
      // that is still empty after a delivered signal returns EINTR.
      for (const fn of fns) {
        const info = binaryen.getFunctionInfo(fn)
        const kind = WAIT_IMPORTS.get(`${info.module}.${info.base}`)
        if (!kind || info.results !== binaryen.i32) continue
        const params = binaryen.expandType(info.params)
        const result = params.length
        const call = () => mod.call(info.name, params.map((t, i) => mod.local.get(i, t)), binaryen.i32)
        const poll = mod.call(POLL_FN, [], binaryen.none)
        const stored = mod.local.set(result, call())
        const isBlocked = () => kind === 'eagain' ? mod.i32.eq(mod.local.get(result, binaryen.i32), mod.i32.const(EAGAIN))
          : kind === 'zero' ? mod.i32.eqz(mod.local.get(result, binaryen.i32)) : null
        const blocked = isBlocked()
        // With signals: a signal already queued interrupts the wait before it stops, and one that
        // came while it was stopped interrupts it when it would still block.
        const interrupt = () => mod.local.set(result, mod.i32.const(EINTR))
        const waited = mod.block(null, [poll, mod.local.set(result, call()),
          ...(kind === 'eagain' && signals ? [mod.if(isBlocked(), mod.if(mod.call(signals, [], binaryen.i32), interrupt()))] : [])])
        const onBlocked = kind === 'eagain' && signals ? mod.if(mod.call(signals, [], binaryen.i32), interrupt(), waited) : waited
        const body = mod.block(null, blocked === null
          ? [stored, poll, mod.local.get(result, binaryen.i32)]
          : [stored, mod.if(blocked, onBlocked), mod.local.get(result, binaryen.i32)],
        binaryen.i32)
        const name = `${PREFIX}wait_${debit.waits.size}`
        mod.addFunction(name, info.params, binaryen.i32, [binaryen.i32], body)
        debit.waits.set(info.name, name)
      }
    }
    for (const fn of fns) {
      const info = binaryen.getFunctionInfo(fn)
      if ((info.module !== '' && info.module !== null) || info.body === 0) continue
      set('FunctionSetBody', fn, instrumentPolls(mod, info.body, fuelName, debit))
    }
    const saved = PASS_KEYS.map(k => [k, binaryen.getPassArgument(k)])
    try {
      for (const k of PASS_KEYS) binaryen.setPassArgument(k, null)
      binaryen.setPassArgument('asyncify-imports', `${IMPORT_MOD}.${IMPORT_NAME}`)
      binaryen.setPassArgument('asyncify-in-secondary-memory', '1')
      binaryen.setPassArgument('asyncify-secondary-memory-size', String(stackMemoryBytes / PAGE))
      mod.runPasses(['asyncify'])
    } finally {
      for (const [k, v] of saved) binaryen.setPassArgument(k, v)
    }
    mod.addMemoryExport('asyncify_memory', `${PREFIX}stack`)
    const globals = []
    for (let i = 0; i < mod.getNumGlobals(); i++) {
      const g = binaryen.getGlobalInfo(mod.getGlobalByIndex(i))
      if (!g.mutable) continue
      const type = numeric(g.type)
      const exportName = `${PREFIX}global_${i}`
      mod.addGlobalExport(g.name, exportName)
      globals.push({ exportName, type })
    }
    // Structural post-Asyncify cleanup: removes redundant blocks, dead locals, and duplicate
    // Asyncify scaffolding without inlining or rewriting arithmetic/NaN/fuel instructions.
    const optMode = optimize === 'auto' ? (raw.byteLength <= 262_144 ? 'fast' : 'none') : optimize
    if (optMode === 'size') {
      binaryen.setOptimizeLevel(2); binaryen.setShrinkLevel(2)
      mod.runPasses([
        'remove-unused-names', 'merge-blocks', 'vacuum', 'dce', 'remove-unused-brs',
        'simplify-locals', 'coalesce-locals', 'reorder-locals', 'rse', 'code-folding',
        'duplicate-function-elimination', 'merge-similar-functions',
        'vacuum', 'dce', 'remove-unused-names',
      ])
    } else if (optMode === 'fast') {
      binaryen.setOptimizeLevel(1); binaryen.setShrinkLevel(1)
      mod.runPasses(['remove-unused-names', 'merge-blocks', 'vacuum', 'dce', 'coalesce-locals'])
    }
    if (!mod.validate()) throw new Error('WASM_CONTINUATION_TRANSFORM_INVALID')
    const bytes = new Uint8Array(mod.emitBinary())
    return {
      format: TRANSFORM_FORMAT,
      sourceHash: sha256Hex(raw),
      moduleHash: sha256Hex(bytes),
      bytes,
      maxMemoryBytes,
      stackMemoryBytes,
      globals,
      entries,
      maxStaticFuelDebit: debit.max,
      maxFuelDebit: Math.max(debit.max, debit.bulk ? 67_108_863 : 0),
      maxCounterBytes,
    }
  } finally {
    mod.dispose()
    binaryen.setOptimizeLevel(prev.opt); binaryen.setShrinkLevel(prev.shrink); binaryen.setDebugInfo(prev.dbg)
    binaryen.setFastMath(prev.fm); binaryen.setLowMemoryUnused(prev.lmu); binaryen.setZeroFilledMemory(prev.zfm)
  }
}

const REPL_MEMORY_MIB = new Map([['js', 64], ['sqlite3', 32], ['python3', 64]])

/** Compile a shipped interpreter for use with args [name, '-i']. */
export async function compileReplProgram(name, options = {}) {
  const memoryMiB = REPL_MEMORY_MIB.get(name)
  if (!memoryMiB) throw new RangeError(`Unknown REPL program: ${name}`)
  const source = readStarterPackageBytes(name)
  const { default: binaryen } = await import('binaryen')
  const module = binaryen.readBinary(source)
  let compatible
  try {
    // The pinned continuation host exposes a smaller ABI than one-shot WASI.
    // Preserve the imports it implements and return errno from optional operations.
    const unavailableWasi = new Set([
      'fd_fdstat_set_flags', 'fd_filestat_set_size', 'fd_readdir',
      'path_create_directory', 'path_filestat_get', 'path_filestat_set_times',
      'path_link', 'path_readlink', 'path_remove_directory', 'path_rename', 'poll_oneoff',
    ])
    const unavailableProc = new Set(['log_query', 'sql_query'])
    const imports = Array.from({ length: module.getNumFunctions() }, (_, i) =>
      binaryen.getFunctionInfo(module.getFunctionByIndex(i)))
    for (const { module: namespace, base, name, params, results } of imports) {
      const wasi = namespace === 'wasi_snapshot_preview1' && unavailableWasi.has(base)
      const proc = namespace === 'chronolog_proc' && unavailableProc.has(base)
      if (!wasi && !proc) continue
      if (results !== binaryen.i32) throw new Error(`Unexpected REPL import signature: ${base}`)
      module.removeFunction(name)
      module.addFunction(name, params, results, [], module.i32.const(wasi ? 52 : -3))
    }
    compatible = module.emitBinary()
  } finally {
    module.dispose()
  }
  return compileResumableWasm(compatible, {
    maxMemoryBytes: memoryMiB * 1024 * 1024,
    stackMemoryBytes: 1024 * 1024,
    ...options,
    allowWasi: true,
  })
}

/**
 * Compile (if `asyncify: true`) and bind a `chronolog/proc-tree` topic on `app`.
 */
export async function putProcTreeProgram(cas) {
  const { ref } = await putPackageDag(cas, {
    name: 'chronolog-os/proc-tree-topic', version: '1.0.0', runtime: 'esm-quickjs',
    files: {
      'index.mjs': readFileSync(new URL('./proc-tree-topic.mjs', import.meta.url), 'utf8'),
      'staged-topic.mjs': readFileSync(new URL('./staged-topic.mjs', import.meta.url), 'utf8'),
    },
    exports: { '.': 'index.mjs' }, builtins: ['chronolog:derive', 'chronolog:crypto'],
  }, 'public')
  return ref
}

export async function bindProcTree(app, {
  topic = 'procs',
  domain = 'os',
  wasmBytes = null,
  compiledProgram = null,
  programs = null,
  asyncify = true,
  allowWasi = true,
  maxMemoryBytes = 16 * 1024 * 1024,
  maxFuel = 500_000,
  allowPublicWrite = false,
  capabilities,
  // Descriptors already stored, such as an OS's job builds (`jobDescriptors(osConfig)`).
  descriptors: extraDescriptors = [],
} = {}) {
  const specs = Array.isArray(programs) && programs.length > 0
    ? programs
    : wasmBytes === null && compiledProgram === null && extraDescriptors.length > 0
      ? []
      : [{ name: 'default', wasmBytes, compiledProgram, asyncify, allowWasi, maxMemoryBytes, maxFuel }]
  const [std, resolvedSpecs, module] = await Promise.all([
    seedStandardModules(app.cas),
    Promise.all(specs.map(async spec => {
      const mem = spec.maxMemoryBytes ?? maxMemoryBytes
      const fuel = spec.maxFuel ?? maxFuel
      let program = spec.compiledProgram ?? null
      if (program === null) {
        if (!(spec.wasmBytes instanceof Uint8Array)) throw new Error('PROC_TREE_WASM_REQUIRED')
        program = (spec.asyncify ?? asyncify)
          ? await compileResumableWasm(spec.wasmBytes, { maxMemoryBytes: mem, allowWasi: spec.allowWasi ?? allowWasi })
          : { wasmBytes: spec.wasmBytes, maxMemoryBytes: mem }
      }
      const programRef = await putWasmContinuationProgram(app.cas, program, 'public')
      const descriptorRef = await putWasiProcV3Descriptor(app.cas, {
        format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
        profile: WASI_PROC_V3_PROFILE,
        program: programRef,
        maxMemoryBytes: mem,
        maxFuel: fuel,
      })
      return { name: spec.name, programRef, descriptorRef }
    })),
    putProcTreeProgram(app.cas),
  ])
  const descriptors = []
  const byName = {}
  let firstProgramRef = null
  let firstDescriptorRef = null
  for (const { name, programRef, descriptorRef } of resolvedSpecs) {
    descriptors.push(descriptorRef)
    if (name) byName[name] = { programRef, descriptorRef }
    if (firstProgramRef === null) { firstProgramRef = programRef; firstDescriptorRef = descriptorRef }
  }
  for (const ref of extraDescriptors) if (!descriptors.includes(ref)) descriptors.push(ref)
  const bound = await app.session.bindTopic({
    domain,
    topic,
    module,
    imports: std,
    config: {
      derive: { descriptors },
      ...(capabilities ? { capabilities } : {}),
      ...(allowPublicWrite ? { allowPublicWrite: true } : {}),
    },
  })
  if (!bound.ok) throw new Error(`PROC_TREE_BIND_REFUSED:${topic}:${bound.code ?? 'refused'}`)
  await app.sync()
  return { topic, domain, programRef: firstProgramRef, descriptorRef: firstDescriptorRef, descriptors, programs: byName }
}

class ProcRefused extends Error {}

function submissionError(refused, reason) {
  const ErrorType = refused ? ProcRefused : Error
  return new ErrorType(`PROC_TREE_REFUSED:${reason ?? 'refused'}`)
}

async function submitProcAction(app, { topic = 'procs', domain = 'os', drive = null, input, attest = true, operationId }) {
  const updates = [
    { topic, input },
    ...(drive ? [{ topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }] : []),
  ]
  if (typeof app.sync !== 'function') {
    const preview = await app.submit({ updates, ...(operationId ? { operationId } : {}) })
    if (!preview.accepted) throw submissionError(preview.accepted === false, preview.outcomes?.[0]?.reason)
    return { outcome: 'accepted', preview }
  }
  const op = await app.submit({ domain, attest, updates, ...(operationId ? { operationId } : {}) })
  if (attest === 'deferred') {
    // A deferred intent folds here once the service has it back; that fold, not finality, answers.
    await app.sync()
    const done = await op.materialized()
    if (done.outcome !== 'accepted') throw submissionError(done.outcome === 'rejected', done.rejectionCode)
    return done
  }
  const done = await op.materialized()
  if (done.outcome !== 'accepted') throw submissionError(done.outcome === 'rejected', done.rejectionCode)
  await app.sync()
  return done
}

/** Spawn a process inside `chronolog/proc-tree`. */
export async function spawnProc(app, {
  topic = 'procs',
  domain = 'os',
  drive = null,
  pid,
  programRef = null,
  descriptorRef = null,
  lifecycle = 'resident',
  entry = '_start',
  wasi = entry === '_start',
  args = [],
  argv = [],
  env = {},
  cwd = '/mnt',
  tty = null,
  stdin = '',
  halt = { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 200_000, quantumFuel: 50_000 },
  capabilities,
  permissions = { compute: 'writers', deliver: 'writers', signal: 'owner', fork: 'owner' },
  step = true,
  attest = true,
} = {}) {
  await submitProcAction(app, {
    topic,
    domain,
    drive,
    attest,
    input: {
      command: 'spawn',
      arguments: {
        pid,
        ...(programRef !== null ? { programRef } : {}),
        ...(descriptorRef !== null ? { descriptorRef } : {}),
        lifecycle,
        entry,
        wasi,
        args,
        argv,
        env,
        cwd,
        ...(tty !== null ? { tty } : {}),
        ...(stdin ? { stdin } : {}),
        halt,
        permissions,
        ...(capabilities ? { capabilities } : {}),
        runFirstQuantum: step,
      },
    },
  })
  return app.query(topic, { query: 'get', arguments: { pid } })
}

/** Deliver an inbox event (`message` or `stdin`) to a process in `chronolog/proc-tree`. */
export async function deliverToProc(app, {
  topic = 'procs',
  domain = 'os',
  drive = null,
  pid,
  kind = 'message',
  data,
  step = false,
  attest = true,
  returnProc = true,
} = {}) {
  const res = await submitProcAction(app, {
    topic,
    domain,
    drive,
    attest,
    input: { command: 'deliver', arguments: { pid, kind, data, step } },
  })
  if (!returnProc) return null
  if (res?.preview?.states?.[topic]?.procs?.[pid]) return res.preview.states[topic].procs[pid]
  return app.query(topic, { query: 'get', arguments: { pid } })
}

/** Resize a process's virtual TTY dimensions (cols, rows) and optionally send SIGWINCH + step. */
export async function resizeProc(app, {
  topic = 'procs',
  domain = 'os',
  drive = null,
  pid,
  cols,
  rows,
  signal = true,
  step = true,
  attest = true,
} = {}) {
  await submitProcAction(app, {
    topic,
    domain,
    drive,
    attest,
    input: { command: 'resize', arguments: { pid, cols, rows, signal, step } },
  })
  return app.query(topic, { query: 'get', arguments: { pid } })
}

/** Send a POSIX-style signal (`SIGINT`, `SIGTERM`, `SIGUSR1`, `SIGKILL`, `SIGWINCH`, ...) to a process. */
export async function signalProc(app, {
  topic = 'procs',
  domain = 'os',
  drive = null,
  pid,
  signal,
  step = false,
  attest = true,
} = {}) {
  await submitProcAction(app, {
    topic,
    domain,
    drive,
    attest,
    input: { command: 'signal', arguments: { pid, signal, step } },
  })
  return app.query(topic, { query: 'get', arguments: { pid } })
}

/** O(1) CoW-fork a live suspended process inside `chronolog/proc-tree`. */
export async function forkProc(app, {
  topic = 'procs',
  domain = 'os',
  pid,
  childPid,
  capabilities,
  attest = true,
} = {}) {
  await submitProcAction(app, {
    topic,
    domain,
    attest,
    input: { command: 'fork', arguments: { pid, childPid, ...(capabilities ? { capabilities } : {}) } },
  })
  return app.query(topic, { query: 'get', arguments: { pid: childPid } })
}

/** Step one fenced continuation quantum for `pid`. */
export async function stepProc(app, {
  topic = 'procs',
  domain = 'os',
  drive = null,
  pid,
  proc = null,
  quantumFuel = null,
  deadlineMs = null,
  operationId,
  attest = 'deferred',
} = {}) {
  const cur = proc ?? await app.query(topic, { query: 'get', arguments: { pid } })
  if (!cur) throw new Error(`PROC_NOT_FOUND:${pid}`)
  const fence = cur.pendingContinuation
    ? {
        incarnation: cur.pendingContinuation.incarnation,
        expectedCheckpointRoot: cur.pendingContinuation.checkpointRoot,
        consumedStepId: cur.pendingContinuation.stepId,
      }
    : undefined
  const res = await submitProcAction(app, {
    topic,
    domain,
    drive,
    attest,
    operationId,
    input: {
      command: 'step',
      arguments: {
        pid,
        ...(deadlineMs !== null ? { deadlineMs } : {}),
        ...(quantumFuel !== null ? { quantumFuel } : {}),
        ...(fence !== undefined ? { fence } : {}),
      },
    },
  })
  if (res?.preview?.states?.[topic]?.procs?.[pid]) return res.preview.states[topic].procs[pid]
  return app.query(topic, { query: 'get', arguments: { pid } })
}

/**
 * Inspect `topic` and return every process that is due to execute a continuation quantum:
 * - `status === 'ready'` or `status === 'yielded'`
 * - `status === 'waiting'` AND (`inbox.length > 0` OR `nextDeadlineMs <= nowMs`)
 *
 * Sleeping daemons with empty inboxes and future (or null) deadlines consume ZERO CPU.
 */
export async function listDueProcs(app, { topic = 'procs', nowMs = Date.now() } = {}) {
  return (await inspectSchedule(app, topic, nowMs)).due
}

async function inspectSchedule(app, topic, nowMs) {
  const state = await app.query(topic, { query: 'list', arguments: {} })
  let deadline = Infinity
  const procs = state && typeof state.procs === 'object' && state.procs !== null ? Object.values(state.procs) : []
  const due = []
  for (const p of procs) {
    if (!p || p.status === 'exited' || p.status === 'killed') continue
    if (p.status === 'ready' || p.status === 'yielded' || (p.status === 'running' && p.step === 0)) {
      due.push({ pid: p.pid, reason: p.status, proc: p })
      continue
    }
    if (p.status === 'waiting') {
      if (p.httpRequest) continue
      if (Array.isArray(p.inbox) && p.inbox.length > 0) {
        due.push({ pid: p.pid, reason: 'inbox', proc: p })
      } else if (Number.isSafeInteger(p.nextDeadlineMs)) {
        if (p.nextDeadlineMs <= nowMs) due.push({ pid: p.pid, reason: 'deadline', proc: p })
        else deadline = Math.min(deadline, p.nextDeadlineMs)
      }
    }
  }
  return { due, deadline }
}

async function runQuantum(app, {
  topic = 'procs',
  domain = 'os',
  drive = null,
  nowMs = Date.now(),
  attest = 'deferred',
  maxSteps = 16,
  beforePublish = null,
  afterPublish = null,
} = {}) {
  if (typeof app.sync === 'function') await app.sync()
  const { due, deadline } = await inspectSchedule(app, topic, nowMs)
  const stepped = []
  let nextDeadline = deadline
  let needsFollowUp = due.length > maxSteps
  for (const item of due.slice(0, maxSteps)) {
    const basis = item.proc.pendingContinuation
    const operationId = basis ? 'wake.' + sha256Hex(JSON.stringify([topic, item.pid, basis.incarnation,
      basis.checkpointRoot, basis.stepId, item.proc.stateRoot ?? null, item.reason])) : undefined
    const after = await stepProc(app, { topic, domain, drive, pid: item.pid, proc: item.proc, attest,
      operationId,
      deadlineMs: item.reason === 'deadline' ? item.proc.nextDeadlineMs : null })
    stepped.push({ pid: item.pid, reason: item.reason, status: after?.status ?? null, step: after?.step ?? null })
    if (after && after.status !== 'exited' && after.status !== 'killed') {
      if (after.status === 'ready' || after.status === 'yielded' || (after.status === 'running' && after.step === 0)) {
        needsFollowUp = true
      } else if (after.status === 'waiting' && !after.httpRequest) {
        if (Array.isArray(after.inbox) && after.inbox.length > 0) {
          needsFollowUp = true
        } else if (Number.isSafeInteger(after.nextDeadlineMs)) {
          if (after.nextDeadlineMs <= nowMs) needsFollowUp = true
          else nextDeadline = Math.min(nextDeadline, after.nextDeadlineMs)
        }
      }
    }
  }
  if (stepped.length > 0 && attest === 'deferred' && typeof app.session?.publishAttestations === 'function') {
    beforePublish?.()
    try {
      await app.session.publishAttestations()
    } finally {
      afterPublish?.()
    }
  }
  return { stepped, idle: stepped.length === 0, deadline: nextDeadline, needsFollowUp }
}

/**
 * Create a reactive sleep-at-zero-cost driver for a `chronolog/proc-tree` topic.
 * Call `tick()` deterministically in tests, or `start()` / `stop()` for a live daemon host.
 * The driver wakes on `app.onChange` and on the earliest process deadline; it has no periodic
 * timer. Remote writes reach it through the session's own sync, which materializes them.
 */
export function createProcTreeDriver(app, {
  topic = 'procs',
  domain = 'os',
  drive = null,
  watches = [],
  attest = 'deferred',
  now = () => Date.now(),
  onStep = null,
  onError = null,
} = {}) {
  let timer = null
  let unsubscribe = null
  let active = false
  let running = false
  let dirty = false
  let ticks = 0
  let totalSteps = 0
  const watchedTopics = new Set([topic])
  let dirtyWatchTopics = null // null => scan all watches (initial / direct tick() / unknown event)
  for (const w of watches) { if (w?.topic) watchedTopics.add(w.topic) }

  async function processWatches(topicsFilter) {
    if (typeof app.sync === 'function') await app.sync()
    // Watches wake on this device's provisional state. The wake is a normal write fenced by the
    // cursor it read, so a reorder that changes the observation is a refused wake and a rescan.
    const read = (target, input) => app.query(target, input)
    const procs = (await read(topic, { query: 'list', arguments: {} }))?.procs ?? {}
    for (const w of watches) {
      if (!w?.pid || !w?.topic) continue
      if (topicsFilter !== null && !topicsFilter.has(w.topic)) continue
      const proc = Object.hasOwn(procs, w.pid) ? procs[w.pid] : null
      if (!proc?.incarnation || proc.status === 'exited' || proc.status === 'killed') continue
      const args = { pid: w.pid, subject: w.topic, prefix: w.prefix ?? '/', incarnation: proc.incarnation }
      const readCursor = await read(topic, { query: 'watchCursor', arguments: args })
      const cursor = readCursor?.incarnation === proc.incarnation ? readCursor : null
      const observed = w.prefix && w.topic === (drive ?? 'vfs')
        ? await read(w.topic, { query: 'readdir', arguments: { path: w.prefix } })
        : await read(w.topic, null)
      const digest = sha256Hex(JSON.stringify(observed ?? null))
      if (cursor?.digest === digest) continue
      const sequence = cursor?.sequence ?? -1
      const operationId = 'watch.' + sha256Hex(JSON.stringify([topic, args, sequence, digest, proc.stateRoot ?? null]))
      try {
        await submitProcAction(app, { topic, domain, attest, operationId,
          input: { command: 'watch', arguments: { ...args, sequence, digest } } })
      } catch (error) {
        dirtyWatchTopics = null
        throw error
      }
    }

  }

  function schedule(delay) {
    clearTimeout(timer)
    timer = null
    if (!active || !Number.isFinite(delay)) return
    // Node otherwise wraps a long sleep around to a 1 ms timeout.
    timer = setTimeout(() => {
      timer = null
      void tick().catch(err => { if (!onError) console.error(err) })
    }, Math.min(0x7fffffff, Math.max(0, delay)))
    timer.unref?.()
  }

  let publishingAttestations = false

  function changed(event) {
    if (!active || publishingAttestations || (event?.changedTopics && !event.changedTopics.some(t => watchedTopics.has(t)))) return
    if (event?.changedTopics) {
      if (dirtyWatchTopics !== null) {
        for (const t of event.changedTopics) dirtyWatchTopics.add(t)
      }
    } else {
      dirtyWatchTopics = null
    }
    if (running) dirty = true
    else schedule(0)
  }

  async function tick() {
    if (running) return { stepped: [], idle: true }
    running = true
    dirty = false
    const topicsFilter = unsubscribe ? dirtyWatchTopics : null
    dirtyWatchTopics = unsubscribe ? new Set() : null
    clearTimeout(timer)
    timer = null
    let next = Infinity
    try {
      ticks++
      if (watches.length > 0) await processWatches(topicsFilter)
      const { stepped, idle, deadline, needsFollowUp } = await runQuantum(app, {
        topic, domain, drive, nowMs: now(), attest,
        beforePublish: () => { publishingAttestations = true },
        afterPublish: () => { publishingAttestations = false },
      })
      totalSteps += stepped.length
      next = needsFollowUp ? 0 : deadline
      if (!idle && onStep) onStep(stepped)
      return { stepped, idle }
    } catch (err) {
      if (onError) onError(err)
      else throw err
      return { stepped: [], idle: true, error: err }
    } finally {
      running = false
      if (active) schedule(dirty ? 0 : next - now())
    }
  }

  function start() {
    if (active) return
    unsubscribe = app.onChange?.(changed)
    active = true
    changed()
  }

  function stop() {
    active = false
    clearTimeout(timer)
    timer = null
    unsubscribe?.()
    unsubscribe = null
  }

  return {
    tick,
    start,
    stop,
    stats: () => ({ ticks, totalSteps, active }),
  }
}
