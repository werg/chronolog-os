//! Unlock 2 — Sleep-at-Zero-Cost Resident Daemons & Reactive Agent Loops (`chronolog/proc-tree`).
//!
//! Bind a `chronolog/proc-tree` topic, spawn declarative WASI+Asyncify resident processes,
//! deliver inbox events or signals, O(1) CoW-fork live continuations, and run a zero-CPU
//! reactive driver (`createProcTreeDriver`) that only steps suspended processes when an inbox
//! delivery or deterministic deadline (`nextDeadlineMs`) wakes them.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  instrumentWasmModule, WASM_FUEL_GLOBAL_EXPORT,
  putWasiProcV3Descriptor,
  putWasmContinuationProgram,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel'

const ARTIFACTS_DIR = resolve(import.meta.dirname, '..', 'artifacts')

export const INTERACTIVE_APPS = Object.freeze({
  'tui-repl': Object.freeze({
    name: 'tui-repl',
    kind: 'tui',
    wasmPath: resolve(ARTIFACTS_DIR, 'tui-repl.continuation.wasm'),
    manifestPath: resolve(ARTIFACTS_DIR, 'tui-repl.continuation.json'),
    description: 'Interactive ANSI TUI/REPL blocking on WASI fd_read(0) with TTY resize & O(1) fork',
  }),
  'tui-edit': Object.freeze({
    name: 'tui-edit',
    kind: 'tui',
    wasmPath: resolve(ARTIFACTS_DIR, 'tui-edit.continuation.wasm'),
    manifestPath: resolve(ARTIFACTS_DIR, 'tui-edit.continuation.json'),
    description: 'Full-screen VT100 TUI text editor blocking on WASI fd_read(0) with /mnt VFS read/write',
  }),
  'canvas-paint': Object.freeze({
    name: 'canvas-paint',
    kind: 'canvas',
    wasmPath: resolve(ARTIFACTS_DIR, 'canvas-paint.continuation.wasm'),
    manifestPath: resolve(ARTIFACTS_DIR, 'canvas-paint.continuation.json'),
    description: 'Multiplayer Canvas2D display-list drawing app using chronolog_proc.present_frame',
  }),
  'data-explorer': Object.freeze({
    name: 'data-explorer',
    kind: 'view',
    wasmPath: resolve(ARTIFACTS_DIR, 'data-explorer.continuation.wasm'),
    manifestPath: resolve(ARTIFACTS_DIR, 'data-explorer.continuation.json'),
    description: 'Multiplayer Data & CSV Explorer emitting native HTML chronolog-view/v1 + SVG charts',
  }),
  'life-sim': Object.freeze({
    name: 'life-sim',
    kind: 'canvas',
    wasmPath: resolve(ARTIFACTS_DIR, 'life-sim.continuation.wasm'),
    manifestPath: resolve(ARTIFACTS_DIR, 'life-sim.continuation.json'),
    description: 'Multiplayer deterministic Conway Game of Life (chronolog-canvas/v1) with O(1) fork',
  }),
  'kilo': Object.freeze({
    name: 'kilo',
    kind: 'tui',
    wasmPath: resolve(ARTIFACTS_DIR, 'kilo.continuation.wasm'),
    manifestPath: resolve(ARTIFACTS_DIR, 'kilo.continuation.json'),
    description: 'VT100 syntax-highlighted editor',
  }),
  'calc-grid': Object.freeze({
    name: 'calc-grid',
    kind: 'canvas',
    wasmPath: resolve(ARTIFACTS_DIR, 'calc-grid.continuation.wasm'),
    manifestPath: resolve(ARTIFACTS_DIR, 'calc-grid.continuation.json'),
    description: 'Reactive spreadsheet',
  }),
  'canvas-diagram': Object.freeze({
    name: 'canvas-diagram',
    kind: 'canvas',
    wasmPath: resolve(ARTIFACTS_DIR, 'canvas-diagram.continuation.wasm'),
    manifestPath: resolve(ARTIFACTS_DIR, 'canvas-diagram.continuation.json'),
    description: 'Architecture diagrammer',
  }),
  'chip8': Object.freeze({
    name: 'chip8',
    kind: 'canvas',
    wasmPath: resolve(ARTIFACTS_DIR, 'chip8.continuation.wasm'),
    manifestPath: resolve(ARTIFACTS_DIR, 'chip8.continuation.json'),
    description: 'Deterministic CHIP-8 emulator',
  }),
})

/** Load a pre-instrumented Asyncify continuation program (`tui-repl` | `canvas-paint`) with zero binaryen at runtime. */
export function readInteractiveAppProgram(name) {
  const spec = INTERACTIVE_APPS[name]
  if (!spec || !existsSync(spec.wasmPath) || !existsSync(spec.manifestPath)) return null
  const manifest = JSON.parse(readFileSync(spec.manifestPath, 'utf8'))
  const bytes = new Uint8Array(readFileSync(spec.wasmPath))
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

/**
 * Compile an arbitrary Wasm / WASI (`wasm32-wasip1`) binary into a deterministic Asyncify
 * resumable continuation program (`chronolog-wasm-continuation-program/v1`) for `chronolog/proc-tree`.
 */
export async function compileResumableWasm(source, {
  maxMemoryBytes = 16 * 1024 * 1024,
  stackMemoryBytes = 4 * PAGE,
  maxCounterBytes = 32,
  allowWasi = true,
} = {}) {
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
          if (cond.op === binaryen.LtSInt64 && left.id === binaryen.GlobalGetId && left.name === fuelName &&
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
    const debit = { max: 0, checks: 0, bulk: false }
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

const REPL_ARTIFACTS = new Map([
  ['js', ['js.wasm', 64]],
  ['sqlite3', ['sqlite3.wasm', 32]],
  ['python3', ['py.wasm', 64]],
])

/** Compile a shipped interpreter for use with args [name, '-i']. */
export async function compileReplProgram(name, options = {}) {
  const spec = REPL_ARTIFACTS.get(name)
  if (!spec) throw new RangeError(`Unknown REPL program: ${name}`)
  const [file, memoryMiB] = spec
  const source = readFileSync(resolve(ARTIFACTS_DIR, file))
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
} = {}) {
  const std = await seedStandardModules(app.cas)
  const specs = Array.isArray(programs) && programs.length > 0
    ? programs
    : [{ name: 'default', wasmBytes, compiledProgram, asyncify, allowWasi, maxMemoryBytes, maxFuel }]
  const descriptors = []
  const byName = {}
  let firstProgramRef = null
  let firstDescriptorRef = null
  for (const spec of specs) {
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
    descriptors.push(descriptorRef)
    if (spec.name) byName[spec.name] = { programRef, descriptorRef }
    if (firstProgramRef === null) { firstProgramRef = programRef; firstDescriptorRef = descriptorRef }
  }
  const bound = await app.session.bindTopic({
    domain,
    topic,
    module: std['chronolog/proc-tree'],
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

async function submitProcAction(app, { topic = 'procs', domain = 'os', drive = null, input, attest = true }) {
  const updates = [
    { topic, input },
    ...(drive ? [{ topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }] : []),
  ]
  if (typeof app.sync !== 'function') {
    const preview = await app.submit({ updates })
    if (!preview.accepted) throw new Error(`PROC_TREE_REFUSED:${preview.outcomes?.[0]?.reason ?? 'refused'}`)
    return { outcome: 'accepted', preview }
  }
  const op = await app.submit({ domain, attest, updates })
  if (attest === 'deferred') {
    await app.sync()
    const done = await op.finalized()
    if (done.outcome !== 'accepted') throw new Error(`PROC_TREE_REFUSED:${done.rejectionCode ?? 'refused'}`)
    return done
  }
  const done = await op.materialized()
  if (done.outcome !== 'accepted') throw new Error(`PROC_TREE_REFUSED:${done.rejectionCode ?? 'refused'}`)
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
} = {}) {
  await submitProcAction(app, {
    topic,
    domain,
    drive,
    attest,
    input: { command: 'deliver', arguments: { pid, kind, data, step } },
  })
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
  quantumFuel = null,
  deadlineMs = null,
  attest = 'deferred',
} = {}) {
  const cur = await app.query(topic, { query: 'get', arguments: { pid } })
  if (!cur) throw new Error(`PROC_NOT_FOUND:${pid}`)
  const fence = cur.pendingContinuation
    ? {
        incarnation: cur.pendingContinuation.incarnation,
        expectedCheckpointRoot: cur.pendingContinuation.checkpointRoot,
        consumedStepId: cur.pendingContinuation.stepId,
      }
    : undefined
  await submitProcAction(app, {
    topic,
    domain,
    drive,
    attest,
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

/** Step all currently due processes once; returns `{ stepped, idle }`. */
export async function stepDueProcesses(app, options = {}) {
  const { stepped, idle } = await runQuantum(app, options)
  return { stepped, idle }
}

async function runQuantum(app, {
  topic = 'procs',
  domain = 'os',
  drive = null,
  nowMs = Date.now(),
  attest = 'deferred',
  maxSteps = 16,
} = {}) {
  if (typeof app.sync === 'function') await app.sync()
  const { due, deadline } = await inspectSchedule(app, topic, nowMs)
  const stepped = []
  for (const item of due.slice(0, maxSteps)) {
    const after = await stepProc(app, { topic, domain, drive, pid: item.pid, attest,
      deadlineMs: item.reason === 'deadline' ? item.proc.nextDeadlineMs : null })
    stepped.push({ pid: item.pid, reason: item.reason, status: after?.status ?? null, step: after?.step ?? null })
  }
  if (stepped.length > 0 && attest === 'deferred' && typeof app.session?.publishAttestations === 'function') {
    await app.session.publishAttestations()
  }
  return { stepped, idle: stepped.length === 0, deadline }
}

/**
 * Whether `createProcTreeDriver` may relay an unauthenticated shared-VFS bus entry
 * (`/var/run/bus/<pid>.ndjson`) to `proc` without escalating past `proc.permissions`.
 *
 * - Signals (`op === 'signal'`) are refused by default (`allowBusSignals = false`) and even
 *   when opted in are allowed ONLY if `proc.permissions?.signal === 'anyone'`. Authorized
 *   callers should submit a signed `signalProc` fact directly so `chronolog/proc-tree`
 *   checks `tx.author` against `proc.permissions.signal`.
 * - Deliveries (`op === 'send'`) are allowed ONLY when `proc.permissions?.deliver === 'anyone'`,
 *   or `'writers'` when guests cannot write to `busDrive`.
 */
export function canRelayBusAction(proc, op, { allowBusSignals = false, busAllowsGuests = false } = {}) {
  if (!proc || proc.status === 'exited' || proc.status === 'killed') return false
  if (op === 'signal') {
    return allowBusSignals === true && proc.permissions?.signal === 'anyone'
  }
  if (op === 'send') {
    const rule = proc.permissions?.deliver
    if (rule === 'anyone') return true
    if (rule === 'writers' && !busAllowsGuests) return true
    return false
  }
  return false
}

/**
 * Create a reactive sleep-at-zero-cost driver for a `chronolog/proc-tree` topic.
 * Call `tick()` deterministically in tests, or `start()` / `stop()` for a live daemon host.
 * An app with live sync needs no periodic driver timer. Provide pollMs for
 * offline sessions that must pull remote writes or for legacy hosts.
 */
export function createProcTreeDriver(app, {
  topic = 'procs',
  domain = 'os',
  drive = null,
  watches = [],
  busDir = null,
  busDrive = drive ?? 'vfs',
  allowBusSignals = false,
  pollMs = typeof app.onChange === 'function' ? null : 200,
  attest = 'deferred',
  now = () => Date.now(),
  onStep = null,
  onError = null,
} = {}) {
  if (pollMs !== null && (!Number.isSafeInteger(pollMs) || pollMs <= 0 || pollMs > 0x7fffffff)) {
    throw new Error('PROC_INVALID_INTERVAL')
  }
  let timer = null
  let unsubscribe = null
  let active = false
  let running = false
  let dirty = false
  let ticks = 0
  let totalSteps = 0
  const watchDigests = new Map()
  const busOffsets = new Map()
  const watchedTopics = new Set([topic])
  let dirtyWatchTopics = null // null => scan all watches (initial / direct tick() / unknown event)
  for (const w of watches) { if (w?.topic) watchedTopics.add(w.topic) }
  if (busDir && busDrive) watchedTopics.add(busDrive)

  async function processWatchesAndBus(topicsFilter) {
    // 1. Reactive topic/VFS prefix watches (`inotify` for resident daemons)
    for (const w of watches) {
      if (!w?.pid || !w?.topic) continue
      if (topicsFilter !== null && !topicsFilter.has(w.topic)) continue
      const key = `${w.pid}:${w.topic}:${w.prefix ?? ''}`
      const digest = w.prefix && w.topic === (drive ?? 'vfs')
        ? JSON.stringify(await app.query(w.topic, { query: 'readdir', arguments: { path: w.prefix } }).catch(() => null))
        : JSON.stringify(await app.query(w.topic, { query: 'treeRoot', arguments: {} }).catch(() =>
            app.query(w.topic, null).catch(() => null)))
      if (watchDigests.has(key) && watchDigests.get(key) !== digest) {
        watchDigests.set(key, digest)
        await deliverToProc(app, {
          topic, domain, pid: w.pid,
          kind: 'watch',
          data: JSON.stringify({ type: 'watch', topic: w.topic, prefix: w.prefix ?? '/' }),
          attest,
        })
      } else {
        watchDigests.set(key, digest)
      }
    }
    // 2. Socket-activation `/var/run/bus/<pid>.ndjson` delivery
    if (busDir && busDrive) {
      const guestWrites = typeof app.guestWrites === 'function'
        ? app.guestWrites()
        : (app.session?.authority?.latest().registers?.guestWrites ?? null)
      const busAllowsGuests = guestWrites !== null && (guestWrites.topics === null || guestWrites.topics.includes(busDrive))
      const listed = await app.query(busDrive, { query: 'readdir', arguments: { path: busDir } }).catch(() => null)
      const entries = Array.isArray(listed?.entries) ? listed.entries : (Array.isArray(listed) ? listed : [])
      for (const entry of entries) {
        const full = typeof entry === 'string'
          ? (entry.startsWith('/') ? entry : `${busDir.replace(/\/$/u, '')}/${entry}`)
          : (typeof entry?.path === 'string' ? entry.path : (entry?.name ? `${busDir.replace(/\/$/u, '')}/${entry.name}` : null))
        if (!full || !full.endsWith('.ndjson')) continue
        const filePid = full.slice(full.lastIndexOf('/') + 1, -'.ndjson'.length)
        const res = await app.query(busDrive, { query: 'readRange', arguments: { path: full, encoding: 'utf8' } }).catch(() => null)
        const text = typeof res?.text === 'string' ? res.text : ''
        const lines = text.split('\n').filter(Boolean)
        const prev = busOffsets.get(full) ?? 0
        if (lines.length <= prev) continue
        busOffsets.set(full, lines.length)
        for (const rawLine of lines.slice(prev)) {
          try {
            const msg = JSON.parse(rawLine)
            if (msg?.format !== 'chronolog-bus/v1' || typeof msg.pid !== 'string' || msg.pid !== filePid) continue
            if (typeof msg.topic === 'string' && msg.topic !== topic) continue
            const op = msg.op === 'signal' ? 'signal' : msg.op === 'send' ? 'send' : null
            if (op === null) continue
            const targetProc = await app.query(topic, { query: 'get', arguments: { pid: msg.pid } }).catch(() => null)
            if (!canRelayBusAction(targetProc, op, { allowBusSignals, busAllowsGuests })) continue
            if (op === 'signal') {
              await signalProc(app, { topic, domain, pid: msg.pid, signal: String(msg.payload || 'SIGINT'), attest })
            } else {
              await deliverToProc(app, { topic, domain, pid: msg.pid, kind: 'message', data: String(msg.payload ?? '{}'), attest })
            }
          } catch {}
        }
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

  function changed(event) {
    if (!active || (event?.changedTopics && !event.changedTopics.some(t => watchedTopics.has(t)))) return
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
      if (watches.length > 0 || (busDir && busDrive)) await processWatchesAndBus(topicsFilter)
      const { stepped, idle, deadline } = await runQuantum(app, { topic, domain, drive, nowMs: now(), attest })
      totalSteps += stepped.length
      // A yielded process or another batch may be ready. Re-read after
      // advancing instead of scheduling from a pre-step snapshot.
      next = idle ? deadline : 0
      if (!idle && onStep) onStep(stepped)
      return { stepped, idle }
    } catch (err) {
      if (onError) onError(err)
      else throw err
      return { stepped: [], idle: true, error: err }
    } finally {
      running = false
      if (active) schedule(dirty ? 0 : Math.min(pollMs ?? Infinity, next - now()))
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
