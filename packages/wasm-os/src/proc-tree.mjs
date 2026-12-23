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
import { REDUCERS } from './reducers.generated.mjs'
import { timedProcessWrites } from './process-writes.mjs'
import { stepBasis, stepRefusals } from './step-refusals.mjs'
import { processRefusal } from './proc-interactions.mjs'
import { createTypedInput, foregroundProcess, isLongInput } from './typed-input.mjs'
import {
  compileWasmContinuation,
  putPackageDag,
  putWasiProcV3Descriptor,
  putWasmContinuationProgram,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel'

/** @import { CasRef, LogSession, OsApp, ProcCapabilities, ProcHalt, ProcPermissions, ProcRecord, ProcTreeState, Session, Tty } from './shapes.mjs' */
/** @import { WasmContinuationCompileOptions, WasmContinuationProgram } from '@chronolog/peer-session/kernel' */
/** @typedef {boolean | 'deferred'} Attest whether the device signs what it derived with the write, or after it */
/** @typedef {Pick<Session, 'cas' | 'sync'> & { session: Pick<LogSession, 'bindTopic'> }} BindApp */
/**
 * What every process call takes besides its own arguments.
 * @typedef {object} ProcCallOptions
 * @property {string} [topic]
 * @property {string} [domain]
 * @property {string} [operationId]
 */

const appArtifact = (/** @type {string} */ file) => optionalArtifactPath('wasm-os-apps', file)

export const INTERACTIVE_APPS = Object.freeze({
  'pi': Object.freeze({
    name: 'pi',
    kind: 'tui',
    wasmPath: appArtifact('pi.continuation.wasm'),
    manifestPath: appArtifact('pi.continuation.json'),
    description: 'Minimalist POSIX coding agent TUI with virtual OpenAI LLM bridge',
  }),
})

/**
 * Load a pre-instrumented Asyncify continuation program (`pi`) with zero binaryen at runtime.
 * @param {string} name
 * @returns {WasmContinuationProgram | null}
 */
export function readInteractiveAppProgram(name) {
  if (!Object.hasOwn(INTERACTIVE_APPS, name)) return null
  const spec = INTERACTIVE_APPS[/** @type {keyof typeof INTERACTIVE_APPS} */ (name)]
  const manifest = JSON.parse(readFileSync(requireOptionalArtifact(spec.manifestPath, 'wasm-os-apps'), 'utf8'))
  const bytes = new Uint8Array(readFileSync(requireOptionalArtifact(spec.wasmPath, 'wasm-os-apps')))
  return { ...manifest, bytes }
}

const sha256Hex = (/** @type {string | Uint8Array} */ bytes) => createHash('sha256').update(bytes).digest('hex')

const REPL_MEMORY_MIB = new Map([['js', 64], ['sqlite3', 32]])

/**
 * Compile a shipped interpreter for use with args [name, '-i'].
 * @param {string} name
 * @param {Partial<WasmContinuationCompileOptions>} [options]
 */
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

/** @param {Session['cas']} cas */
export async function putProcTreeProgram(cas) {
  const { ref } = await putPackageDag(cas, {
    name: 'chronolog-os/proc-tree-topic', version: '1.0.0', runtime: 'esm-quickjs',
    files: {
      'index.mjs': REDUCERS['proc-tree-topic.mjs'],
      'staged-topic.mjs': REDUCERS['staged-topic.mjs'],
      'kernel-runs.mjs': REDUCERS['kernel-runs.mjs'],
    },
    exports: { '.': 'index.mjs' }, builtins: ['chronolog:derive', 'chronolog:crypto', 'chronolog:prolly'],
  }, 'public')
  return ref
}

const DEFAULT_PROC_MEMORY_BYTES = 16 * 1024 * 1024

/**
 * A program a process tree may run: Wasm bytes to compile, or an already compiled one.
 * @typedef {object} ProcProgramSpec
 * @property {string} [name]
 * @property {Uint8Array | null} [wasmBytes]
 * @property {WasmContinuationProgram | null} [compiledProgram]
 * @property {boolean} [allowWasi]
 * @property {number | null} [maxMemoryBytes]
 * @property {number} [maxFuel]
 */
/** @typedef {{ programRef: CasRef, descriptorRef: CasRef }} StoredProgram */
/**
 * @typedef {object} ProcTreeSetup
 * @property {string} [rootPid] binds that process's own tree topic (`processTreeTopic`)
 * @property {string} [topic]
 * @property {string} [domain]
 * @property {readonly ProcProgramSpec[] | null} [programs] in place of a single program's fields
 * @property {boolean} [allowPublicWrite]
 * @property {ProcCapabilities} [capabilities] the ceiling of every process
 * @property {readonly CasRef[]} [descriptors]
 */
/** @typedef {ProcTreeSetup & Omit<ProcProgramSpec, 'name'>} BindProcTreeOptions */
/**
 * @typedef {object} BoundProcTree
 * @property {string} topic
 * @property {string} domain
 * @property {CasRef | null} programRef the first program's
 * @property {CasRef | null} descriptorRef
 * @property {CasRef[]} descriptors
 * @property {Record<string, StoredProgram>} programs by name
 */
/**
 * Compile the programs that need it and bind a `chronolog/proc-tree` topic on `app`.
 * @param {BindApp} app
 * @param {BindProcTreeOptions} [options]
 * @returns {Promise<BoundProcTree>}
 */
export async function bindProcTree(app, {
  rootPid,
  topic = rootPid === undefined ? 'procs' : processTreeTopic(rootPid),
  domain = 'os',
  wasmBytes = null,
  compiledProgram = null,
  programs = null,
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
      : [{ name: 'default', wasmBytes, compiledProgram, allowWasi, maxMemoryBytes, maxFuel }]
  const [std, resolvedSpecs, module] = await Promise.all([
    seedStandardModules(app.cas),
    Promise.all(specs.map(async spec => {
      const mem = spec.maxMemoryBytes ?? maxMemoryBytes ?? spec.compiledProgram?.maxMemoryBytes ?? DEFAULT_PROC_MEMORY_BYTES
      const fuel = spec.maxFuel ?? maxFuel
      let program = spec.compiledProgram ?? null
      if (program === null) {
        if (!(spec.wasmBytes instanceof Uint8Array)) throw new Error('PROC_TREE_WASM_REQUIRED')
        program = await compileWasmContinuation(spec.wasmBytes, { maxMemoryBytes: mem, allowWasi: spec.allowWasi ?? allowWasi })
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
  /** @type {CasRef[]} */
  const descriptors = []
  /** @type {Record<string, StoredProgram>} */
  const byName = {}
  /** @type {CasRef | null} */
  let firstProgramRef = null
  /** @type {CasRef | null} */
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
  if (bound.ok === false) throw new Error(`PROC_TREE_BIND_REFUSED:${topic}:${bound.code ?? 'refused'}`)
  await app.sync()
  return { topic, domain, programRef: firstProgramRef, descriptorRef: firstDescriptorRef, descriptors, programs: byName }
}

class ProcRefused extends Error {}

/** @param {boolean} refused @param {string | null | undefined} reason @param {string | undefined} operationId */
function submissionError(refused, reason, operationId) {
  const ErrorType = refused ? ProcRefused : Error
  return Object.assign(new ErrorType(`PROC_TREE_REFUSED:${reason ?? 'refused'}`), { reason, operationId, phase: 'materialized', ...(refused && { outcome: 'rejected' }) })
}

/** @typedef {ProcCallOptions & { input: Record<string, unknown>, attest?: Attest }} SubmitProcActionOptions */
/** @typedef {{ outcome: string, preview?: import('./shapes.mjs').LogBranchSubmitResult }} ProcActionDone `preview`: a branch's answer, with its states */
/**
 * Submit one action on a process tree, with the files it makes programs write (process-writes.mjs).
 * One that is refused when tried here is not submitted.
 * @param {OsApp} app
 * @param {SubmitProcActionOptions} options
 * @returns {Promise<ProcActionDone>}
 */
async function submitProcAction(app, { topic = 'procs', domain = 'os', input, attest = true, operationId = 'proc.' + globalThis.crypto.randomUUID() }) {
  const { submission, refused, sent } = await timedProcessWrites(app, domain, { operationId, updates: [{ topic, input }] })
  if (refused !== null) throw submissionError(true, refused, operationId)
  if (typeof app.sync !== 'function') {
    const preview = await submitOperation(app, submission)
    if (!preview.accepted) throw submissionError(preview.accepted === false, refusalReason(preview), operationId)
    return { outcome: 'accepted', preview: /** @type {import('./shapes.mjs').LogBranchSubmitResult} */ (preview) }
  }
  const op = sent ?? await submitOperation(app, { ...submission, domain, attest })
  if (attest === 'deferred') {
    // A deferred intent folds here once the service has it back; that fold, not finality, answers.
    await observeOperation(op, 'sync', () => app.sync?.())
    const done = await observeOperation(op)
    if (done.outcome !== 'accepted') throw submissionError(done.outcome === 'rejected', refusalReason(done), operationId)
    return done
  }
  const done = await observeOperation(op)
  if (done.outcome !== 'accepted') throw submissionError(done.outcome === 'rejected', refusalReason(done), operationId)
  await observeOperation(op, 'sync', () => app.sync?.())
  return done
}

/** @param {ProcActionDone} done @param {string} topic @param {string} pid */
function previewedProc(done, topic, pid) {
  return /** @type {ProcTreeState | undefined} */ (done.preview?.states?.[topic])?.procs?.[pid] ?? null
}

/** The process as an accepted write left it. @param {OsApp} app @param {string} topic @param {string} pid @param {string} operationId */
function readback(app, topic, pid, operationId) {
  return observeOperation({ operationId }, 'readback',
    () => /** @type {Promise<ProcRecord | null>} */ (app.query(topic, { query: 'get', arguments: { pid } })))
}

/**
 * @typedef {object} ProcLaunch
 * @property {string} pid
 * @property {CasRef | null} [programRef]
 * @property {CasRef | null} [descriptorRef]
 * @property {string} [lifecycle] `resident` or `ephemeral`
 * @property {string} [entry]
 * @property {boolean} [wasi]
 * @property {readonly unknown[]} [args]
 * @property {readonly string[]} [argv]
 * @property {Record<string, string>} [env]
 * @property {string} [cwd]
 * @property {Tty | null} [tty]
 * @property {string} [stdin]
 * @property {ProcHalt} [halt]
 * @property {ProcCapabilities} [capabilities]
 * @property {Partial<ProcPermissions>} [permissions]
 * @property {boolean} [step] run the first quantum in the same write
 * @property {Attest} [attest]
 */
/** @typedef {ProcCallOptions & ProcLaunch} SpawnProcOptions */
/**
 * Spawn a process inside `chronolog/proc-tree`.
 * @param {OsApp} app
 * @param {SpawnProcOptions} options
 */
export async function spawnProc(app, {
  topic = 'procs',
  domain = 'os',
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
} = /** @type {SpawnProcOptions} */ ({})) {
  await submitProcAction(app, {
    topic,
    domain,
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
  return readback(app, topic, pid, operationId)
}

/**
 * @typedef {object} ProcEvent
 * @property {string} pid
 * @property {string} [kind] `message` or `stdin`
 * @property {unknown} [data] text for `stdin`, any JSON for `message`
 * @property {boolean} [step]
 * @property {Attest} [attest]
 * @property {boolean} [returnProc] false: do not read the process back
 * @property {AbortSignal} [signal] ends a long `stdin` before its next piece
 * @property {import('./typed-input.mjs').TypedInputOptions['onWaiting']} [onWaiting] a long `stdin` waits for the program to read
 */
/** @typedef {ProcCallOptions & ProcEvent} DeliverToProcOptions */
/**
 * Deliver an inbox event (`message` or `stdin`) to a process in `chronolog/proc-tree`. A `stdin`
 * longer than one write may bring arrives in several (typed-input.mjs). If one is refused, or
 * `signal` ends it, the error has the text that was not delivered as `unsent`.
 * @param {OsApp} app
 * @param {DeliverToProcOptions} options
 */
export async function deliverToProc(app, {
  topic = 'procs',
  domain = 'os',
  pid,
  kind = 'message',
  data,
  step = false,
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
  attest = true,
  returnProc = true,
  signal,
  onWaiting,
} = /** @type {DeliverToProcOptions} */ ({})) {
  if (kind === 'stdin' && typeof data === 'string' && isLongInput(data)) {
    await deliverLongInput(app, { topic, domain, pid, data, step, operationId, attest, signal, onWaiting })
    return returnProc ? readback(app, topic, pid, operationId) : null
  }
  const res = await submitProcAction(app, {
    topic,
    domain,
    attest,
    operationId,
    input: { command: 'deliver', arguments: { pid, kind, data, step } },
  })
  if (!returnProc) return null
  const previewed = previewedProc(res, topic, pid)
  if (previewed) return previewed
  return readback(app, topic, pid, operationId)
}

/** @param {OsApp} app @param {ProcCallOptions & ProcEvent & { operationId: string, topic: string, data: string }} options */
async function deliverLongInput(app, { topic, pid, data, operationId, signal, onWaiting, ...options }) {
  signal?.throwIfAborted()
  /** @type {(() => void) | undefined} */
  let unsubscribe
  let abort = () => {}
  try {
    await new Promise((resolve, reject) => {
      let left = data, onItsWay = false
      const fail = (/** @type {unknown} */ error, unsent = left) => reject(Object.assign(error instanceof Error ? error : new Error(String(error)), { unsent }))
      const input = createTypedInput({
        // The same write when the whole delivery is tried again with its operation id
        send: async (piece, { offset, attempt }) => {
          onItsWay = true
          try {
            await deliverToProc(app, { ...options, topic, pid, kind: 'stdin', data: piece, returnProc: false,
              operationId: `${operationId}.${offset}${attempt > 0 ? '.' + attempt : ''}` })
            left = left.slice(piece.length)
            if (left === '') resolve(undefined)
          } catch (error) {
            // Whether it arrived is not known
            if (signal?.aborted && !(error instanceof ProcRefused)) fail(error)
            throw error
          } finally {
            onItsWay = false
            if (signal?.aborted) fail(signal.reason)
          }
        },
        getProc: async () => foregroundProcess(/** @type {ProcTreeState | null} */ (await app.query(topic, { query: 'list', arguments: {} }))?.procs ?? {}, pid),
        onWaiting: waiting => {
          // A branch: nobody else steps its processes
          if (waiting !== null && app.onChange === undefined) fail(processRefusal('proc:inbox_full'))
          onWaiting?.(waiting)
        },
        onStop: fail,
      })
      abort = () => {
        input.drop()
        if (!onItsWay) fail(signal?.reason)
      }
      signal?.addEventListener('abort', abort, { once: true })
      unsubscribe = app.onChange?.(event => { if (!event?.changedTopics || event.changedTopics.includes(topic)) input.changed() })
      input.type(data)
    })
  } finally {
    signal?.removeEventListener('abort', abort)
    unsubscribe?.()
  }
}

/**
 * Resize a process's virtual TTY dimensions (cols, rows) and optionally send SIGWINCH + step.
 * @param {OsApp} app
 * @param {ProcCallOptions & { pid: string, cols: number, rows: number, signal?: boolean, step?: boolean, attest?: Attest }} options
 */
export async function resizeProc(app, {
  topic = 'procs',
  domain = 'os',
  pid,
  cols,
  rows,
  signal = true,
  step = true,
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
  attest = true,
} = /** @type {ProcCallOptions & { pid: string, cols: number, rows: number, signal?: boolean, step?: boolean, attest?: Attest }} */ ({})) {
  await submitProcAction(app, {
    topic,
    domain,
    attest,
    operationId,
    input: { command: 'resize', arguments: { pid, cols, rows, signal, step } },
  })
  return readback(app, topic, pid, operationId)
}

/**
 * Send a POSIX-style signal (`SIGINT`, `SIGTERM`, `SIGUSR1`, `SIGKILL`, `SIGWINCH`, ...) to a process.
 * @param {OsApp} app
 * @param {ProcCallOptions & { pid: string, signal: string, step?: boolean, attest?: Attest }} options
 */
export async function signalProc(app, {
  topic = 'procs',
  domain = 'os',
  pid,
  signal,
  step = false,
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
  attest = true,
} = /** @type {ProcCallOptions & { pid: string, signal: string, step?: boolean, attest?: Attest }} */ ({})) {
  await submitProcAction(app, {
    topic,
    domain,
    attest,
    operationId,
    input: { command: 'signal', arguments: { pid, signal, step } },
  })
  return readback(app, topic, pid, operationId)
}

/**
 * O(1) CoW-fork a live suspended process inside `chronolog/proc-tree`.
 * @param {OsApp} app
 * @param {ProcCallOptions & { pid: string, childPid: string, capabilities?: ProcCapabilities, attest?: Attest }} options
 */
export async function forkProc(app, {
  topic = 'procs',
  domain = 'os',
  pid,
  childPid,
  capabilities,
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
  attest = true,
} = /** @type {ProcCallOptions & { pid: string, childPid: string, capabilities?: ProcCapabilities, attest?: Attest }} */ ({})) {
  await submitProcAction(app, {
    topic,
    domain,
    attest,
    operationId,
    input: { command: 'fork', arguments: { pid, childPid, ...(capabilities ? { capabilities } : {}) } },
  })
  return readback(app, topic, childPid, operationId)
}

/**
 * @typedef {object} ProcStepOptions
 * @property {string} pid
 * @property {Pick<ProcRecord, 'pendingContinuation'> | null} [proc] the record to step from, when the caller just read it
 * @property {number | null} [quantumFuel]
 * @property {number | null} [deadlineMs]
 * @property {Attest} [attest] `'deferred'` queues the intent first (the default); `true` signs the claim with it
 */
/** @typedef {ProcCallOptions & ProcStepOptions} StepProcOptions */
/**
 * Step one fenced continuation quantum for `pid`.
 * @param {OsApp} app
 * @param {StepProcOptions} options
 */
export async function stepProc(app, {
  topic = 'procs',
  domain = 'os',
  pid,
  proc = null,
  quantumFuel = null,
  deadlineMs = null,
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
  attest = 'deferred',
} = /** @type {StepProcOptions} */ ({})) {
  const cur = proc ?? /** @type {ProcRecord | null} */ (await app.query(topic, { query: 'get', arguments: { pid } }))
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
  const previewed = previewedProc(res, topic, pid)
  if (previewed) return previewed
  return readback(app, topic, pid, operationId)
}

/**
 * Inspect `topic` and return every process that is due to execute a continuation quantum:
 * - `status === 'ready'` or `status === 'yielded'`
 * - `status === 'waiting'` AND (`inbox.length > 0` OR `nextDeadlineMs <= nowMs`)
 *
 * Sleeping daemons with empty inboxes and future (or null) deadlines consume ZERO CPU.
 * @param {Pick<OsApp, 'query'>} app
 * @param {{ topic?: string, nowMs?: number }} [options]
 */
export async function listDueProcs(app, { topic = 'procs', nowMs = Date.now() } = {}) {
  return (await inspectSchedule(app, topic, nowMs)).due
}

/** @typedef {{ pid: string, reason: 'ready' | 'yielded' | 'running' | 'inbox' | 'deadline', proc: ProcRecord }} DueProc */
/** @param {Pick<OsApp, 'query'>} app @param {string} topic @param {number} nowMs @returns {Promise<{ due: DueProc[], deadline: number }>} */
async function inspectSchedule(app, topic, nowMs) {
  const state = /** @type {ProcTreeState | null} */ (await app.query(topic, { query: 'list', arguments: {} }))
  let deadline = Infinity
  const procs = state && typeof state.procs === 'object' && state.procs !== null ? Object.values(state.procs) : []
  /** @type {DueProc[]} */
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
      } else if (p.nextDeadlineMs !== null && Number.isSafeInteger(p.nextDeadlineMs)) {
        if (p.nextDeadlineMs <= nowMs) due.push({ pid: p.pid, reason: 'deadline', proc: p })
        else deadline = Math.min(deadline, p.nextDeadlineMs)
      }
    }
  }
  return { due, deadline }
}

/** @typedef {OsApp & Required<Pick<OsApp, 'caughtUp'>>} DriverApp */
/** @typedef {{ pid: string, reason: DueProc['reason'], status: ProcRecord['status'] | null, step: number | null }} SteppedItem */
/**
 * @param {DriverApp} app
 * @param {{ topic: string, domain: string, nowMs: number, attest: Attest,
 *   refusals: ReturnType<typeof stepRefusals>, maxSteps?: number,
 *   beforePublish?: (() => void) | null, afterPublish?: (() => void) | null }} options
 */
async function runQuantum(app, {
  topic,
  domain,
  nowMs,
  attest,
  refusals,
  maxSteps = 16,
  beforePublish = null,
  afterPublish = null,
} = /** @type {{ topic: string, domain: string, nowMs: number, attest: Attest, refusals: ReturnType<typeof stepRefusals>, maxSteps?: number, beforePublish?: (() => void) | null, afterPublish?: (() => void) | null }} */ ({})) {
  await app.caughtUp()
  const { due: all, deadline } = await inspectSchedule(app, topic, nowMs)
  refusals.keep(new Set(all.map(item => item.pid)))
  /** @type {SteppedItem[]} */
  const stepped = []
  /** @type {unknown[]} */
  const errors = []
  let nextDeadline = deadline
  const due = all.filter(item => {
    const until = refusals.waits(item.pid, stepBasis(item.proc))
    if (until !== null) nextDeadline = Math.min(nextDeadline, until)
    return until === null
  })
  let needsFollowUp = due.length > maxSteps
  for (const item of due.slice(0, maxSteps)) {
    const basis = item.proc.pendingContinuation
    const from = stepBasis(item.proc)
    // The log answers a refused operation's id with that refusal: another try is another operation.
    const tried = refusals.count(item.pid, from)
    const operationId = basis ? 'wake.' + sha256Hex(JSON.stringify([topic, item.pid, basis.incarnation,
      basis.checkpointRoot, basis.stepId, item.proc.stateRoot ?? null, item.reason, ...(tried > 0 ? [tried] : [])])) : undefined
    let after
    try {
      after = await stepProc(app, { topic, domain, pid: item.pid, proc: item.proc, attest,
        operationId,
        deadlineMs: item.reason === 'deadline' ? item.proc.nextDeadlineMs : null })
    } catch (error) {
      // The other processes go on: one refused step says nothing of theirs.
      nextDeadline = Math.min(nextDeadline, refusals.note(item.pid, from, error))
      errors.push(error)
      continue
    }
    stepped.push({ pid: item.pid, reason: item.reason, status: after?.status ?? null, step: after?.step ?? null })
    if (after && after.status !== 'exited' && after.status !== 'killed') {
      if (after.status === 'ready' || after.status === 'yielded' || (after.status === 'running' && after.step === 0)) {
        needsFollowUp = true
      } else if (after.status === 'waiting' && !after.httpRequest) {
        if (Array.isArray(after.inbox) && after.inbox.length > 0) {
          needsFollowUp = true
        } else if (after.nextDeadlineMs !== null && Number.isSafeInteger(after.nextDeadlineMs)) {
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
    if (left.some(item => !steppedPids.has(item.pid) && refusals.waits(item.pid, stepBasis(item.proc)) === null && (item.reason === 'yielded' || item.reason === 'ready'))) needsFollowUp = true
  }
  if (stepped.length > 0 && attest === 'deferred' && typeof app.session?.publishAttestations === 'function') {
    beforePublish?.()
    try {
      await app.session.publishAttestations()
    } finally {
      afterPublish?.()
    }
  }
  return { stepped, idle: stepped.length === 0, deadline: nextDeadline, needsFollowUp, errors }
}

/** @typedef {{ pid: string, topic: string, prefix?: string }} ProcWatch wake `pid` when `topic` (a drive: what is under `prefix`) changes */
/**
 * @typedef {object} ProcTreeDriverOptions
 * @property {string} [topic]
 * @property {string} [domain]
 * @property {string} [drive] the drive a watch's `prefix` is read on
 * @property {readonly ProcWatch[]} [watches]
 * @property {Attest} [attest]
 * @property {() => number} [now]
 * @property {((stepped: SteppedItem[]) => void) | null} [onStep]
 * @property {((error: unknown) => void) | null} [onError]
 */
/** @typedef {{ stepped: SteppedItem[], idle: boolean, error?: unknown }} DriverTick */
/**
 * @typedef {object} ProcTreeDriver
 * @property {() => Promise<DriverTick>} tick
 * @property {() => void} start
 * @property {() => void} stop
 * @property {() => { ticks: number, totalSteps: number, active: boolean }} stats
 */
/**
 * Create a reactive sleep-at-zero-cost driver for a `chronolog/proc-tree` topic.
 * Call `tick()` deterministically in tests, or `start()` / `stop()` for a live daemon host.
 * The driver wakes on `app.onChange` and on the earliest process deadline; it has no periodic
 * timer. `onError` is told of a refused step once; when it is submitted again: step-refusals.mjs. Remote writes reach it through the session's own sync, which materializes them.
 * @param {DriverApp} app
 * @param {ProcTreeDriverOptions} [options]
 * @returns {ProcTreeDriver}
 */
export function createProcTreeDriver(app, {
  topic = 'procs',
  domain = 'os',
  drive = 'vfs',
  watches = [],
  attest = 'deferred',
  now = () => Date.now(),
  onStep = null,
  onError = null,
} = {}) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  /** @type {(() => void) | null | undefined} */
  let unsubscribe = null
  let active = false
  let running = false
  let dirty = false
  const refusals = stepRefusals({ now })
  let ticks = 0
  let totalSteps = 0
  const watchedTopics = new Set([topic])
  /** @type {Set<string> | null} */
  let dirtyWatchTopics = null // null => scan all watches (initial / direct tick() / unknown event)
  for (const w of watches) { if (w?.topic) watchedTopics.add(w.topic) }

  /** @param {Set<string> | null} topicsFilter */
  async function processWatches(topicsFilter) {
    await app.caughtUp()
    // Watches wake on this device's provisional state. The wake is a normal write fenced by the
    // cursor it read, so a reorder that changes the observation is a refused wake and a rescan.
    const read = (/** @type {string} */ target, /** @type {unknown} */ input) => app.query(target, input)
    const procs = /** @type {ProcTreeState | null} */ (await read(topic, { query: 'list', arguments: {} }))?.procs ?? {}
    for (const w of watches) {
      if (!w?.pid || !w?.topic) continue
      if (topicsFilter !== null && !topicsFilter.has(w.topic)) continue
      const proc = Object.hasOwn(procs, w.pid) ? procs[w.pid] : null
      if (!proc?.incarnation || proc.status === 'exited' || proc.status === 'killed') continue
      const args = { pid: w.pid, subject: w.topic, prefix: w.prefix ?? '/', incarnation: proc.incarnation }
      const readCursor = /** @type {import('./proc-tree-topic.mjs').WatchCursor | null} */ (
        await read(topic, { query: 'watchCursor', arguments: args }))
      const cursor = readCursor?.incarnation === proc.incarnation ? readCursor : null
      const observed = w.prefix && w.topic === drive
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

  /** @param {number} delay */
  function schedule(delay) {
    clearTimeout(timer)
    timer = undefined
    if (!active || !Number.isFinite(delay)) return
    // Node otherwise wraps a long sleep around to a 1 ms timeout.
    timer = setTimeout(() => {
      timer = undefined
      void tick().catch(err => { if (!onError) console.error(err) })
    }, Math.min(0x7fffffff, Math.max(0, delay)))
    timer.unref?.()
  }

  let publishingAttestations = false

  /** @param {{ changedTopics?: readonly string[] }} [event] */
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

  /** @returns {Promise<DriverTick>} */
  async function tick() {
    if (running) return { stepped: [], idle: true }
    running = true
    dirty = false
    const topicsFilter = unsubscribe ? dirtyWatchTopics : null
    dirtyWatchTopics = unsubscribe ? new Set() : null
    clearTimeout(timer)
    timer = undefined
    let next = Infinity
    try {
      ticks++
      if (watches.length > 0) await processWatches(topicsFilter)
      const { stepped, idle, deadline, needsFollowUp, errors } = await runQuantum(app, {
        topic, domain, nowMs: now(), attest, refusals,
        beforePublish: () => { publishingAttestations = true },
        afterPublish: () => { publishingAttestations = false },
      })
      totalSteps += stepped.length
      next = needsFollowUp ? 0 : deadline
      if (!idle && onStep) onStep(stepped)
      if (errors.length > 0) {
        if (!onError) throw errors[0]
        for (const error of errors) onError(error)
        return { stepped, idle, error: errors[0] }
      }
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
    timer = undefined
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
