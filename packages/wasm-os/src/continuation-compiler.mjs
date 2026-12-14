// SPDX-License-Identifier: MIT
// The OS's resumable compiler: arbitrary Wasm / WASI into a deterministic Asyncify continuation
// program (`chronolog-asyncify-secondary-memory-prototype/v1`) for `chronolog/proc-tree` and jobs.
//
// Chronolog's development line (the v3 page log) ships no resumable compiler; its main line does
// (`compileWasmContinuation` from `@chronolog/peer-session/kernel`, with side modules for dlopen,
// residency and its default cleanup). Until the development line carries it, the OS compiles with
// this copy, which keeps the same name, options and program format.
import { createHash } from 'node:crypto'
import { instrumentWasmModule, WASM_FUEL_GLOBAL_EXPORT } from '@chronolog/peer-session/kernel'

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
export const WASM_CONTINUATION_SIGNAL_EXPORT = 'raise'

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
export async function compileWasmContinuation(source, {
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
    if (mod.getExport(WASM_CONTINUATION_SIGNAL_EXPORT)) {
      const fn = binaryen.getFunctionInfo(mod.getFunction(binaryen.getExportInfo(mod.getExport(WASM_CONTINUATION_SIGNAL_EXPORT)).value))
      if (fn.params === binaryen.i32 && fn.results === binaryen.i32) raise = fn.name
      mod.removeExport(WASM_CONTINUATION_SIGNAL_EXPORT)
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
