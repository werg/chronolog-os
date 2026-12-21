//! Unlock 2 — Sleep-at-Zero-Cost Resident Daemons & Reactive Agent Loops (`chronolog/proc-tree`).
//!
//! Bind a `chronolog/proc-tree` topic, spawn declarative WASI+Asyncify resident processes,
//! deliver inbox events or signals, O(1) CoW-fork live continuations, and run a zero-CPU
//! reactive driver (`createProcTreeDriver`) that only steps suspended processes when an inbox
//! delivery or deterministic deadline (`nextDeadlineMs`) wakes them.

import { observeOperation, submitOperation, refusalReason } from './operation.mjs'
import { processTreeTopic } from './jobs.mjs'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { optionalArtifactPath, requireOptionalArtifact } from './optional-artifacts.mjs'
import { readStarterPackageBytes } from './packages.mjs'
import {
  compileWasmContinuation,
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

const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex')

const REPL_MEMORY_MIB = new Map([['js', 64], ['sqlite3', 32]])

/** Compile a shipped interpreter for use with args [name, '-i']. */
export async function compileReplProgram(name, options = {}) {
  const memoryMiB = REPL_MEMORY_MIB.get(name)
  if (!memoryMiB) throw new RangeError(`Unknown REPL program: ${name}`)
  const source = readStarterPackageBytes(name)
  const { default: binaryen } = await import('binaryen')
  const module = binaryen.readBinary(/** @type {Uint8Array} */ (source)) // a name in REPL_MEMORY_MIB is a shipped package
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
      const wasi = namespace === 'wasi_snapshot_preview1' && unavailableWasi.has(base ?? '')
      const proc = namespace === 'chronolog_proc' && unavailableProc.has(base ?? '')
      if (!wasi && !proc) continue
      if (results !== binaryen.i32) throw new Error(`Unexpected REPL import signature: ${base}`)
      module.removeFunction(name)
      module.addFunction(name, params, results, [], module.i32.const(wasi ? 52 : -3))
    }
    compatible = module.emitBinary()
  } finally {
    module.dispose()
  }
  return compileWasmContinuation(compatible, {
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
      'kernel-runs.mjs': readFileSync(new URL('./kernel-runs.mjs', import.meta.url), 'utf8'),
    },
    exports: { '.': 'index.mjs' }, builtins: ['chronolog:derive', 'chronolog:crypto', 'chronolog:prolly'],
  }, 'public')
  return ref
}

const DEFAULT_PROC_MEMORY_BYTES = 16 * 1024 * 1024

/**
 * @typedef {object} BindProcTreeOptions
 * @property {any} [rootPid]
 * @property {any} [topic]
 * @property {string} [domain]
 * @property {any} [wasmBytes]
 * @property {any} [compiledProgram]
 * @property {any} [programs]
 * @property {boolean} [asyncify]
 * @property {boolean} [allowWasi]
 * @property {any} [maxMemoryBytes]
 * @property {number} [maxFuel]
 * @property {boolean} [allowPublicWrite]
 * @property {any} [capabilities]
 * @property {any[]} [descriptors]
 */
export async function bindProcTree(app, /** @type {BindProcTreeOptions} */ {
  rootPid,
  topic = rootPid === undefined ? 'procs' : processTreeTopic(rootPid),
  domain = 'os',
  wasmBytes = null,
  compiledProgram = null,
  programs = null,
  asyncify = true,
  allowWasi = true,
  // The descriptor's memory cap. Unset, a precompiled program gets the maximum it was compiled
  // for (a descriptor below it is refused), and source bytes are compiled for 16 MiB.
  maxMemoryBytes = null,
  maxFuel = 500_000,
  allowPublicWrite = false,
  capabilities,
  // Descriptors already stored, such as an OS's job builds (`jobDescriptors(osConfig)`).
  descriptors: extraDescriptors = [],
} = {}) {
  if (rootPid !== undefined && topic !== processTreeTopic(rootPid)) throw new TypeError('proc:wrong_tree')
  const specs = Array.isArray(programs) && programs.length > 0
    ? programs
    : wasmBytes === null && compiledProgram === null && extraDescriptors.length > 0
      ? []
      : [{ name: 'default', wasmBytes, compiledProgram, asyncify, allowWasi, maxMemoryBytes, maxFuel }]
  const [std, resolvedSpecs, module] = await Promise.all([
    seedStandardModules(app.cas),
    Promise.all(specs.map(async spec => {
      const mem = spec.maxMemoryBytes ?? maxMemoryBytes ?? spec.compiledProgram?.maxMemoryBytes ?? DEFAULT_PROC_MEMORY_BYTES
      const fuel = spec.maxFuel ?? maxFuel
      let program = spec.compiledProgram ?? null
      if (program === null) {
        if (!(spec.wasmBytes instanceof Uint8Array)) throw new Error('PROC_TREE_WASM_REQUIRED')
        program = (spec.asyncify ?? asyncify)
          ? await compileWasmContinuation(spec.wasmBytes, { maxMemoryBytes: mem, allowWasi: spec.allowWasi ?? allowWasi })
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

function submissionError(refused, reason, operationId) {
  const ErrorType = refused ? ProcRefused : Error
  return Object.assign(new ErrorType(`PROC_TREE_REFUSED:${reason ?? 'refused'}`), { reason, operationId, phase: 'materialized', ...(refused && { outcome: 'rejected' }) })
}

/**
 * @typedef {object} SubmitProcActionOptions
 * @property {string} [topic]
 * @property {string} [domain]
 * @property {any} [drive]
 * @property {any} [input]
 * @property {boolean | 'deferred'} [attest]
 * @property {any} [operationId]
 */
async function submitProcAction(app, /** @type {SubmitProcActionOptions} */ { topic = 'procs', domain = 'os', drive = null, input, attest = true, operationId }) {
  const updates = [
    { topic, input },
    ...(drive ? [{ topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }] : []),
  ]
  if (typeof app.sync !== 'function') {
    const preview = await submitOperation(app, { updates, ...(operationId ? { operationId } : {}) })
    if (!preview.accepted) throw submissionError(preview.accepted === false, refusalReason(preview), operationId)
    return { outcome: 'accepted', preview }
  }
  const op = await submitOperation(app, { domain, attest, updates, ...(operationId ? { operationId } : {}) })
  if (attest === 'deferred') {
    // A deferred intent folds here once the service has it back; that fold, not finality, answers.
    await observeOperation(op, 'sync', () => app.sync())
    const done = await observeOperation(op)
    if (done.outcome !== 'accepted') throw submissionError(done.outcome === 'rejected', refusalReason(done), operationId)
    return done
  }
  const done = await observeOperation(op)
  if (done.outcome !== 'accepted') throw submissionError(done.outcome === 'rejected', refusalReason(done), operationId)
  await observeOperation(op, 'sync', () => app.sync())
  return done
}

/**
 * @typedef {object} SpawnProcOptions
 * @property {string} [topic]
 * @property {string} [domain]
 * @property {any} [drive]
 * @property {any} [pid]
 * @property {any} [programRef]
 * @property {any} [descriptorRef]
 * @property {string} [lifecycle]
 * @property {string} [entry]
 * @property {any} [wasi]
 * @property {any[]} [args]
 * @property {any[]} [argv]
 * @property {Record<string, any>} [env]
 * @property {string} [cwd]
 * @property {any} [tty]
 * @property {string} [stdin]
 * @property {Record<string, any>} [halt]
 * @property {any} [capabilities]
 * @property {Record<string, any>} [permissions]
 * @property {boolean} [step]
 * @property {any} [operationId]
 * @property {boolean} [attest]
 */
/** Spawn a process inside `chronolog/proc-tree`. */
export async function spawnProc(app, /** @type {SpawnProcOptions} */ {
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
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
  attest = true,
} = {}) {
  await submitProcAction(app, {
    topic,
    domain,
    drive,
    attest,
    operationId,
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
  return observeOperation({ operationId }, 'readback', () => app.query(topic, { query: 'get', arguments: { pid } }))
}

/**
 * @typedef {object} DeliverToProcOptions
 * @property {string} [topic]
 * @property {string} [domain]
 * @property {any} [drive]
 * @property {any} [pid]
 * @property {string} [kind]
 * @property {any} [data]
 * @property {boolean} [step]
 * @property {any} [operationId]
 * @property {boolean} [attest]
 * @property {boolean} [returnProc]
 */
/** Deliver an inbox event (`message` or `stdin`) to a process in `chronolog/proc-tree`. */
export async function deliverToProc(app, /** @type {DeliverToProcOptions} */ {
  topic = 'procs',
  domain = 'os',
  drive = null,
  pid,
  kind = 'message',
  data,
  step = false,
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
  attest = true,
  returnProc = true,
} = {}) {
  const res = await submitProcAction(app, {
    topic,
    domain,
    drive,
    attest,
    operationId,
    input: { command: 'deliver', arguments: { pid, kind, data, step } },
  })
  if (!returnProc) return null
  if (res?.preview?.states?.[topic]?.procs?.[pid]) return res.preview.states[topic].procs[pid]
  return observeOperation({ operationId }, 'readback', () => app.query(topic, { query: 'get', arguments: { pid } }))
}

/**
 * @typedef {object} ResizeProcOptions
 * @property {string} [topic]
 * @property {string} [domain]
 * @property {any} [drive]
 * @property {any} [pid]
 * @property {any} [cols]
 * @property {any} [rows]
 * @property {boolean} [signal]
 * @property {boolean} [step]
 * @property {any} [operationId]
 * @property {boolean} [attest]
 */
/** Resize a process's virtual TTY dimensions (cols, rows) and optionally send SIGWINCH + step. */
export async function resizeProc(app, /** @type {ResizeProcOptions} */ {
  topic = 'procs',
  domain = 'os',
  drive = null,
  pid,
  cols,
  rows,
  signal = true,
  step = true,
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
  attest = true,
} = {}) {
  await submitProcAction(app, {
    topic,
    domain,
    drive,
    attest,
    operationId,
    input: { command: 'resize', arguments: { pid, cols, rows, signal, step } },
  })
  return observeOperation({ operationId }, 'readback', () => app.query(topic, { query: 'get', arguments: { pid } }))
}

/**
 * @typedef {object} SignalProcOptions
 * @property {string} [topic]
 * @property {string} [domain]
 * @property {any} [drive]
 * @property {any} [pid]
 * @property {any} [signal]
 * @property {boolean} [step]
 * @property {any} [operationId]
 * @property {boolean} [attest]
 */
/** Send a POSIX-style signal (`SIGINT`, `SIGTERM`, `SIGUSR1`, `SIGKILL`, `SIGWINCH`, ...) to a process. */
export async function signalProc(app, /** @type {SignalProcOptions} */ {
  topic = 'procs',
  domain = 'os',
  drive = null,
  pid,
  signal,
  step = false,
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
  attest = true,
} = {}) {
  await submitProcAction(app, {
    topic,
    domain,
    drive,
    attest,
    operationId,
    input: { command: 'signal', arguments: { pid, signal, step } },
  })
  return observeOperation({ operationId }, 'readback', () => app.query(topic, { query: 'get', arguments: { pid } }))
}

/**
 * @typedef {object} ForkProcOptions
 * @property {string} [topic]
 * @property {string} [domain]
 * @property {any} [pid]
 * @property {any} [childPid]
 * @property {any} [capabilities]
 * @property {any} [operationId]
 * @property {boolean} [attest]
 */
/** O(1) CoW-fork a live suspended process inside `chronolog/proc-tree`. */
export async function forkProc(app, /** @type {ForkProcOptions} */ {
  topic = 'procs',
  domain = 'os',
  pid,
  childPid,
  capabilities,
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
  attest = true,
} = {}) {
  await submitProcAction(app, {
    topic,
    domain,
    attest,
    operationId,
    input: { command: 'fork', arguments: { pid, childPid, ...(capabilities ? { capabilities } : {}) } },
  })
  return observeOperation({ operationId }, 'readback', () => app.query(topic, { query: 'get', arguments: { pid: childPid } }))
}

/**
 * @typedef {object} StepProcOptions
 * @property {string} [topic]
 * @property {string} [domain]
 * @property {any} [drive]
 * @property {any} [pid]
 * @property {any} [proc]
 * @property {any} [quantumFuel]
 * @property {any} [deadlineMs]
 * @property {any} [operationId]
 * @property {boolean | 'deferred'} [attest] `'deferred'` queues the intent first (the default); `true` signs the claim with it
 */
/** Step one fenced continuation quantum for `pid`. */
export async function stepProc(app, /** @type {StepProcOptions} */ {
  topic = 'procs',
  domain = 'os',
  drive = null,
  pid,
  proc = null,
  quantumFuel = null,
  deadlineMs = null,
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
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
  return observeOperation({ operationId }, 'readback', () => app.query(topic, { query: 'get', arguments: { pid } }))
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

async function runQuantum(app, /** @type {{ topic?: string, domain?: string, drive?: any, nowMs?: number, attest?: boolean | 'deferred', maxSteps?: number, beforePublish?: any, [key: string]: any }} */ {
  topic = 'procs',
  domain = 'os',
  drive = null,
  nowMs = Date.now(),
  attest = 'deferred',
  maxSteps = 16,
  beforePublish = null,
  afterPublish = null,
} = {}) {
  await app.caughtUp()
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
  // A step that changes a pipe between processes wakes the processes waiting on it in the same
  // fact, up to its chain of quanta; the rest are left `yielded`, ready to step. They are not the
  // processes stepped here, so look again before going idle.
  if (stepped.length > 0 && !needsFollowUp) {
    const steppedPids = new Set(stepped.map(item => item.pid))
    const { due: left } = await inspectSchedule(app, topic, nowMs)
    if (left.some(item => !steppedPids.has(item.pid) && (item.reason === 'yielded' || item.reason === 'ready'))) needsFollowUp = true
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
export function createProcTreeDriver(app, /** @type {{ topic?: string, domain?: string, drive?: any, watches?: any[], attest?: boolean | 'deferred', now?: () => number, onStep?: any, onError?: any, [key: string]: any }} */ {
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
    await app.caughtUp()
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
