//! Unlock 2 — Sleep-at-Zero-Cost Resident Daemons & Reactive Agent Loops (`chronolog/proc-tree`).
//!
//! Bind a `chronolog/proc-tree` topic, spawn declarative resident processes,
//! deliver inbox events or signals, O(1) CoW-fork live continuations, and run a zero-CPU
//! reactive driver (`createProcTreeDriver`) that only steps suspended processes when an inbox
//! delivery or deterministic deadline (`nextDeadlineMs`) wakes them.

import { observeOperation, submitOperation, refusalReason } from './operation.ts'
import { resolveTopicDomain } from './internal/util.ts'
import { COMMAND_SENDERS, isProcessTreeTopic, PROCESS_TREE_PREFIX, processTreeTopic, RUN_CLOCK } from './jobs.ts'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readContinuationFile } from './continuation-file.ts'
import { optionalArtifactPath, requireOptionalArtifact } from './optional-artifacts.ts'
import { REDUCERS } from './reducers.generated.ts'
import { overBudget, stepBasis, stepRefusals } from './step-refusals.ts'
import { sliceFuel } from './slice-fuel.ts'
import { processRefusal } from './proc-interactions.ts'
import { createTypedInput, isLongInput } from './typed-input.ts'
import {
  compileWasmContinuation,
  putPackageDag,
  putWasiProcV3Descriptor,
  putWasmContinuationProgram,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel'

import type { CasRef, LogSession, OsApp, ProcCapabilities, ProcHalt, ProcPermissions, ProcRecord, ProcTreeState, Session, Tty } from './shapes.ts'
import type { WasmContinuationProgram } from '@chronolog/peer-session/kernel'
export type BindApp = Pick<Session, 'cas' | 'sync'> & { session: Pick<LogSession, 'bindTopic' | 'setReducer'> & Partial<Pick<LogSession, 'domainOfTopic' | 'domains'>> }
/** What every process call takes besides its own arguments. */
export interface ProcCallOptions {
  topic?: string
  domain?: string
  operationId?: string
}

const appArtifact = (file: string) => optionalArtifactPath('wasm-os-apps', file)

export const INTERACTIVE_APPS = Object.freeze({
  'pi': Object.freeze({
    name: 'pi',
    kind: 'tui',
    wasmPath: appArtifact('pi.continuation.wasm'),
    manifestPath: appArtifact('pi.continuation.json'),
    description: 'Minimalist POSIX coding agent TUI with virtual OpenAI LLM bridge',
  }),
  'freedoom': Object.freeze({
    name: 'freedoom',
    kind: 'canvas',
    wasmPath: appArtifact('freedoom.continuation.wasm'),
    manifestPath: appArtifact('freedoom.continuation.json'),
    description: 'Freedoom for up to four players, a live process (freedoom.lib.zip is its package)',
  }),
  'life': Object.freeze({
    name: 'life',
    kind: 'canvas',
    wasmPath: appArtifact('life.continuation.wasm'),
    manifestPath: appArtifact('life.continuation.json'),
    description: 'Conway\'s Game of Life on one board for everybody, a live process',
  }),
})

/** Load a continuation program made ahead (`pi`). */
export function readInteractiveAppProgram(name: string): WasmContinuationProgram | null {
  if (!Object.hasOwn(INTERACTIVE_APPS, name)) return null
  const spec = INTERACTIVE_APPS[(name as keyof typeof INTERACTIVE_APPS)]
  const manifest = JSON.parse(readFileSync(requireOptionalArtifact(spec.manifestPath, 'wasm-os-apps'), 'utf8'))
  const bytes = new Uint8Array(readFileSync(requireOptionalArtifact(spec.wasmPath, 'wasm-os-apps')))
  return readContinuationFile(manifest, bytes, name)
}

const sha256Hex = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export async function putProcTreeProgram(cas: Session['cas']) {
  const { ref } = await putPackageDag(cas, {
    name: 'chronolog-os/proc-tree-topic', version: '1.0.0', runtime: 'esm-quickjs',
    files: {
      'index.mjs': REDUCERS['proc-tree-topic.mjs'],
      'staged-topic.mjs': REDUCERS['staged-topic.mjs'],
      'kernel-runs.mjs': REDUCERS['kernel-runs.mjs'],
      'live-lines.mjs': REDUCERS['live-lines.mjs'],
      'live-tree.mjs': REDUCERS['live-tree.mjs'],
      'processes.mjs': REDUCERS['processes.mjs'],
    },
    exports: { '.': 'index.mjs' }, builtins: ['chronolog:derive', 'chronolog:crypto', 'chronolog:prolly'],
  }, 'public')
  return ref
}

const DEFAULT_PROC_MEMORY_BYTES = 16 * 1024 * 1024

/** A program a process tree may run: Wasm bytes to compile, or an already compiled one. */
export interface ProcProgramSpec {
  name?: string
  wasmBytes?: Uint8Array | null
  compiledProgram?: WasmContinuationProgram | null
  allowWasi?: boolean
  maxMemoryBytes?: number | null
  maxFuel?: number
}
export type StoredProgram = { programRef: CasRef, descriptorRef: CasRef }
export interface ProcTreeSetup {
  rootPid?: string // binds that process's own tree topic (`processTreeTopic`)
  topic?: string
  domain?: string
  programs?: readonly ProcProgramSpec[] | null // in place of a single program's fields
  allowPublicWrite?: boolean
  capabilities?: ProcCapabilities // the ceiling of every process
  descriptors?: readonly CasRef[]
}
export type BindProcTreeOptions = ProcTreeSetup & Omit<ProcProgramSpec, 'name'>
export interface BoundProcTree {
  topic: string
  domain: string
  programRef: CasRef | null // the first program's
  descriptorRef: CasRef | null
  descriptors: CasRef[]
  programs: Record<string, StoredProgram> // by name
}
/**
 * Compile the programs that need it and make a `chronolog/proc-tree` topic on `app`. A tree for all processes (`procs`, or `proc-tree/*`) is the log's, so its
 * administrators bind it. A process's own tree (`rootPid`) is introduced by whoever may write.
 */
export async function bindProcTree(app: BindApp, {
  rootPid,
  topic = rootPid === undefined ? 'procs' : processTreeTopic(rootPid),
  domain: rawDomain,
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
}: BindProcTreeOptions = {}): Promise<BoundProcTree> {
  if (rootPid !== undefined && topic !== processTreeTopic(rootPid)) throw new TypeError('proc:wrong_tree')
  const domain = resolveTopicDomain(app, topic, rawDomain)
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
  const descriptors: CasRef[] = []
  const byName: Record<string, StoredProgram> = {}
  let firstProgramRef: CasRef | null = null
  let firstDescriptorRef: CasRef | null = null
  for (const { name, programRef, descriptorRef } of resolvedSpecs) {
    descriptors.push(descriptorRef)
    if (name) byName[name] = { programRef, descriptorRef }
    if (firstProgramRef === null) { firstProgramRef = programRef; firstDescriptorRef = descriptorRef }
  }
  for (const ref of extraDescriptors) if (!descriptors.includes(ref)) descriptors.push(ref)
  const reducer = { domain, module, imports: std, config: {
    derive: { descriptors },
    takesFrom: COMMAND_SENDERS,
    ...RUN_CLOCK,
    ...(capabilities ? { capabilities } : {}),
    ...(allowPublicWrite ? { allowPublicWrite: true } : {}),
  } }
  if (isProcessTreeTopic(topic)) {
    // A process's own tree is whoever's starts it, with the programs they bring: nobody has to allow either
    // It takes from families, never from a single name like `procs`: that could be somebody's own topic, made after this one
    const takesFrom = COMMAND_SENDERS.filter(name => name.includes('*'))
    const { provisionalOutcome } = await app.session.setReducer({ topic, ...reducer, config: { ...reducer.config, takesFrom } })
    if (provisionalOutcome?.status === 'rejected') throw new Error(`PROC_TREE_REFUSED:${topic}:${provisionalOutcome.reason ?? 'refused'}`)
  } else {
    // For all: the trees below `proc-tree/` stay free for those who start one
    const bound = await app.session.bindTopic({ topic, ...reducer, config: { ...reducer.config, ...(topic === PROCESS_TREE_PREFIX + '*' ? { introduce: true } : {}) } })
    if (bound.ok === false) throw new Error(`PROC_TREE_BIND_REFUSED:${topic}:${bound.code ?? 'refused'}`)
  }
  await app.sync()
  return { topic, domain, programRef: firstProgramRef, descriptorRef: firstDescriptorRef, descriptors, programs: byName }
}

class ProcRefused extends Error {}

export function submissionError(refused: boolean, reason: string | null | undefined, operationId: string | undefined) {
  const ErrorType = refused ? ProcRefused : Error
  return Object.assign(new ErrorType(`PROC_TREE_REFUSED:${reason ?? 'refused'}`), { reason, operationId, phase: 'materialized', ...(refused && { outcome: 'rejected' }) })
}

export type SubmitProcActionOptions = ProcCallOptions & { input: Record<string, unknown>, attest?: boolean }
/** `preview`: a branch's answer, with its states */
export type ProcActionDone = { outcome: string, preview?: import('./shapes.ts').LogBranchSubmitResult }
/**
 * Submit one action on a process tree. The files it makes programs write are its own: the tree
 * names the drive that takes them (proc-tree-topic.ts).
 */
async function submitProcAction(app: OsApp, { topic = 'procs', domain: rawDomain, input, attest = true, operationId }: SubmitProcActionOptions): Promise<ProcActionDone> {
  const domain = resolveTopicDomain(app, topic, rawDomain)
  const submission = { updates: [{ topic, input }], ...(operationId ? { operationId } : {}) }
  if (typeof app.sync !== 'function') {
    const preview = await submitOperation(app, submission)
    if (!preview.accepted) throw submissionError(preview.accepted === false, refusalReason(preview), operationId)
    return { outcome: 'accepted', preview: (preview as import('./shapes.ts').LogBranchSubmitResult) }
  }
  const op = await submitOperation(app, { domain, attest, ...submission })
  const done = await observeOperation(op)
  if (done.outcome !== 'accepted') throw submissionError(done.outcome === 'rejected', refusalReason(done), operationId)
  await observeOperation(op, 'sync', () => app.sync?.())
  return done
}

function previewedProc(done: ProcActionDone, topic: string, pid: string) {
  return (done.preview?.states?.[topic] as ProcTreeState | undefined)?.procs?.[pid] ?? null
}

/** The process as an accepted write left it. */
function readback(app: OsApp, topic: string, pid: string, operationId: string) {
  return observeOperation({ operationId }, 'readback',
    () => (app.query(topic, { query: 'get', arguments: { pid } }) as Promise<ProcRecord | null>))
}

export interface ProcLaunch {
  pid: string
  programRef?: CasRef | null
  descriptorRef?: CasRef | null
  lifecycle?: string // `resident` or `ephemeral`
  entry?: string
  wasi?: boolean
  args?: readonly unknown[]
  argv?: readonly string[]
  env?: Record<string, string>
  cwd?: string
  tty?: Tty | null
  stdin?: string
  halt?: ProcHalt
  capabilities?: ProcCapabilities
  permissions?: Partial<ProcPermissions>
  step?: boolean // run the first quantum in the same write
  attest?: boolean
}
export type SpawnProcOptions = ProcCallOptions & ProcLaunch
/** Spawn a process inside `chronolog/proc-tree`. */
export async function spawnProc(app: OsApp, {
  topic = 'procs',
  domain,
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
}: SpawnProcOptions = ({} as SpawnProcOptions)) {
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

export interface ProcEvent {
  pid: string
  kind?: string // `message` or `stdin`
  data?: unknown // text for `stdin`, any JSON for `message`
  step?: boolean
  attest?: boolean
  returnProc?: boolean // false: do not read the process back
  signal?: AbortSignal // ends a long `stdin` before its next piece
  onWaiting?: import('./typed-input.ts').TypedInputOptions['onWaiting'] // a long `stdin` waits for the program to read
}
export type DeliverToProcOptions = ProcCallOptions & ProcEvent
/**
 * Deliver an inbox event (`message` or `stdin`) to a process in `chronolog/proc-tree`. A `stdin`
 * longer than one write may bring arrives in several (typed-input.ts). If one is refused, or
 * `signal` ends it, the error has the text that was not delivered as `unsent`.
 */
export async function deliverToProc(app: OsApp, {
  topic = 'procs',
  domain,
  pid,
  kind = 'message',
  data,
  step = false,
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
  attest = true,
  returnProc = true,
  signal,
  onWaiting,
}: DeliverToProcOptions = ({} as DeliverToProcOptions)) {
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

async function deliverLongInput(app: OsApp, { topic, pid, data, operationId, signal, onWaiting, ...options }: ProcCallOptions & ProcEvent & { operationId: string, topic: string, data: string }) {
  signal?.throwIfAborted()
  let unsubscribe: (() => void) | undefined
  let abort = () => {}
  try {
    await new Promise((resolve, reject) => {
      let left = data, onItsWay = false
      const fail = (error: unknown, unsent = left) => reject(Object.assign(error instanceof Error ? error : new Error(String(error)), { unsent }))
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
        getProc: async () => (await app.query(topic, { query: 'get', arguments: { pid } }) as ProcRecord | null),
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

/** Resize a process's virtual TTY dimensions (cols, rows) and optionally send SIGWINCH + step. */
export async function resizeProc(app: OsApp, {
  topic = 'procs',
  domain,
  pid,
  cols,
  rows,
  signal = true,
  step = true,
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
  attest = true,
}: ProcCallOptions & { pid: string, cols: number, rows: number, signal?: boolean, step?: boolean, attest?: boolean } = ({} as ProcCallOptions & { pid: string, cols: number, rows: number, signal?: boolean, step?: boolean, attest?: boolean })) {
  await submitProcAction(app, {
    topic,
    domain,
    attest,
    operationId,
    input: { command: 'resize', arguments: { pid, cols, rows, signal, step } },
  })
  return readback(app, topic, pid, operationId)
}

/** Send a POSIX-style signal (`SIGINT`, `SIGTERM`, `SIGUSR1`, `SIGKILL`, `SIGWINCH`, ...) to a process. */
export async function signalProc(app: OsApp, {
  topic = 'procs',
  domain,
  pid,
  signal,
  step = false,
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
  attest = true,
}: ProcCallOptions & { pid: string, signal: string, step?: boolean, attest?: boolean } = ({} as ProcCallOptions & { pid: string, signal: string, step?: boolean, attest?: boolean })) {
  await submitProcAction(app, {
    topic,
    domain,
    attest,
    operationId,
    input: { command: 'signal', arguments: { pid, signal, step } },
  })
  return readback(app, topic, pid, operationId)
}

/** O(1) CoW-fork a live suspended process inside `chronolog/proc-tree`. */
export async function forkProc(app: OsApp, {
  topic = 'procs',
  domain,
  pid,
  childPid,
  capabilities,
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
  attest = true,
}: ProcCallOptions & { pid: string, childPid: string, capabilities?: ProcCapabilities, attest?: boolean } = ({} as ProcCallOptions & { pid: string, childPid: string, capabilities?: ProcCapabilities, attest?: boolean })) {
  await submitProcAction(app, {
    topic,
    domain,
    attest,
    operationId,
    input: { command: 'fork', arguments: { pid, childPid, ...(capabilities ? { capabilities } : {}) } },
  })
  return readback(app, topic, childPid, operationId)
}

export interface ProcStepOptions {
  pid: string
  proc?: Pick<ProcRecord, 'pendingContinuation'> | null // the record to step from, when the caller just read it
  quantumFuel?: number | null
  deadlineMs?: number | null
  attest?: boolean // claim what the step came to, so that others need not run it (the default)
}
export type StepProcOptions = ProcCallOptions & ProcStepOptions
/** Step one fenced continuation quantum for `pid`. */
export async function stepProc(app: OsApp, {
  topic = 'procs',
  domain,
  pid,
  proc = null,
  quantumFuel = null,
  deadlineMs = null,
  operationId = 'proc.' + globalThis.crypto.randomUUID(),
  attest = true,
}: StepProcOptions = ({} as StepProcOptions)) {
  const cur = proc ?? (await app.query(topic, { query: 'get', arguments: { pid } }) as ProcRecord | null)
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
 */
export async function listDueProcs(app: Pick<OsApp, 'query'>, { topic = 'procs', nowMs = Date.now() }: { topic?: string, nowMs?: number } = {}) {
  return (await inspectSchedule(app, topic, nowMs)).due
}

/** Nothing but an answer from the network lets it go on: no input, no time. */
const onlyHttp = (proc: ProcRecord) => typeof proc.waitReason === 'string' && proc.waitReason.startsWith('http:')

export type DueProc = { pid: string, reason: 'ready' | 'yielded' | 'running' | 'inbox' | 'deadline', proc: ProcRecord }
async function inspectSchedule(app: Pick<OsApp, 'query'>, topic: string, nowMs: number): Promise<{ due: DueProc[], deadline: number }> {
  const state = (await app.query(topic, { query: 'list', arguments: {} }) as ProcTreeState | null)
  let deadline = Infinity
  const procs = state && typeof state.procs === 'object' && state.procs !== null ? Object.values(state.procs) : []
  const due: DueProc[] = []
  for (const p of procs) {
    if (!p || p.status === 'exited' || p.status === 'killed') continue
    if (p.status === 'ready' || p.status === 'yielded' || (p.status === 'running' && p.step === 0)) {
      due.push({ pid: p.pid, reason: p.status, proc: p })
      continue
    }
    if (p.status === 'waiting') {
      if (onlyHttp(p)) continue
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

/** Refusals that say that the process is not where it was. */
const MOVED_ON = /^proc:(?:continuation_fenced|terminated|already_terminated|unknown_pid)$/u
/**
 * End a process whose step writes more than the page takes at once, as a crash ends a program: every
 * device refuses that step, so it would wait for ever. Only while it still is where that step began.
 */
async function endOverBudget(app: OsApp, { topic, domain, attest, proc: { pid, incarnation, stateRoot }, from }: { topic: string, domain: string, attest: boolean, proc: ProcRecord, from: string }) {
  try {
    await submitProcAction(app, {
      topic, domain, attest,
      operationId: 'over-budget.' + sha256Hex(JSON.stringify([topic, pid, from])),
      input: { command: 'signal', arguments: { pid, signal: 'SIGKILL', step: false, expectedProcess: { incarnation, stateRoot: stateRoot ?? null } } },
    })
  } catch (error) {
    // Another device was faster, or the process moved on
    const { outcome, reason } = (error as { outcome?: unknown, reason?: unknown })
    if (outcome !== 'rejected' || !MOVED_ON.test(String(reason))) throw error
  }
}

export type DriverApp = OsApp & Required<Pick<OsApp, 'caughtUp'>>
export type SteppedItem = { pid: string, reason: DueProc['reason'], status: ProcRecord['status'] | null, step: number | null }
async function runQuantum(app: DriverApp, {
  topic,
  domain,
  nowMs,
  attest,
  refusals,
  slices,
  maxSteps = 16,
}: { topic: string, domain: string, nowMs: number, attest: boolean, refusals: ReturnType<typeof stepRefusals>, slices: ReturnType<typeof sliceFuel>, maxSteps?: number }) {
  await app.caughtUp()
  const { due: all, deadline } = await inspectSchedule(app, topic, nowMs)
  const pids = new Set(all.map(item => item.pid))
  refusals.keep(pids)
  slices.keep(pids)
  const stepped: SteppedItem[] = []
  const errors: unknown[] = []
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
    const fuel = slices.next(item.proc)
    const operationId = basis ? 'wake.' + sha256Hex(JSON.stringify([topic, item.pid, basis.incarnation,
      basis.checkpointRoot, basis.stepId, item.proc.stateRoot ?? null, item.reason, ...(tried > 0 ? [tried] : []), ...(fuel === undefined ? [] : [{ fuel }])])) : undefined
    let after
    const started = performance.now()
    try {
      after = await stepProc(app, { topic, domain, pid: item.pid, proc: item.proc, attest,
        operationId, quantumFuel: fuel ?? null,
        deadlineMs: item.reason === 'deadline' ? item.proc.nextDeadlineMs : null })
      slices.took(item.proc, after, performance.now() - started)
    } catch (error) {
      if (slices.less(item.proc, error)) { needsFollowUp = true; continue }
      // Another device's step or an answer from outside came first: look again at once, and only if nothing changed wait
      if (tried === 0 && MOVED_ON.test(String((error as { reason?: unknown }).reason))) { refusals.note(item.pid, from, error, { moved: true }); needsFollowUp = true; continue }
      // The other processes go on: one refused step says nothing of theirs.
      nextDeadline = Math.min(nextDeadline, refusals.note(item.pid, from, error))
      errors.push(error)
      if (overBudget(error)) await endOverBudget(app, { topic, domain, attest, proc: item.proc, from }).catch(failure => errors.push(failure))
      continue
    }
    stepped.push({ pid: item.pid, reason: item.reason, status: after?.status ?? null, step: after?.step ?? null })
    if (after && after.status !== 'exited' && after.status !== 'killed') {
      if (after.status === 'ready' || after.status === 'yielded' || (after.status === 'running' && after.step === 0)) {
        needsFollowUp = true
      } else if (after.status === 'waiting' && !onlyHttp(after)) {
        if (Array.isArray(after.inbox) && after.inbox.length > 0) {
          needsFollowUp = true
        } else if (after.nextDeadlineMs !== null && Number.isSafeInteger(after.nextDeadlineMs)) {
          if (after.nextDeadlineMs <= nowMs) needsFollowUp = true
          else nextDeadline = Math.min(nextDeadline, after.nextDeadlineMs)
        }
      }
    }
  }
  // A step may leave others ready that were not stepped here (a write to a topic they watch), so look
  // again before going idle.
  if (stepped.length > 0 && !needsFollowUp) {
    const steppedPids = new Set(stepped.map(item => item.pid))
    const { due: left } = await inspectSchedule(app, topic, nowMs)
    if (left.some(item => !steppedPids.has(item.pid) && refusals.waits(item.pid, stepBasis(item.proc)) === null && (item.reason === 'yielded' || item.reason === 'ready'))) needsFollowUp = true
  }
  return { stepped, idle: stepped.length === 0, deadline: nextDeadline, needsFollowUp, errors }
}

/** wake `pid` when `topic` (a drive: what is under `prefix`) changes */
export type ProcWatch = { pid: string, topic: string, prefix?: string }
export interface ProcTreeDriverOptions {
  topic?: string
  domain?: string
  drive?: string // the drive a watch's `prefix` is read on
  watches?: readonly ProcWatch[]
  attest?: boolean
  now?: () => number
  onStep?: ((stepped: SteppedItem[]) => void) | null
  onError?: ((error: unknown) => void) | null
}
export type DriverTick = { stepped: SteppedItem[], idle: boolean, error?: unknown }
export interface ProcTreeDriver {
  tick: () => Promise<DriverTick>
  start: () => void
  stop: () => void
  stats: () => { ticks: number, totalSteps: number, active: boolean }
}
/**
 * Create a reactive sleep-at-zero-cost driver for a `chronolog/proc-tree` topic.
 * Call `tick()` deterministically in tests, or `start()` / `stop()` for a live daemon host.
 * The driver wakes on `app.onChange` and on the earliest process deadline; it has no periodic
 * timer. `onError` is told of a refused step once; when it is submitted again: step-refusals.ts. Remote writes reach it through the session's own sync, which materializes them.
 */
export function createProcTreeDriver(app: DriverApp, {
  topic = 'procs',
  domain: rawDomain,
  drive = 'vfs',
  watches = [],
  attest = true,
  now = () => Date.now(),
  onStep = null,
  onError = null,
}: ProcTreeDriverOptions = {}): ProcTreeDriver {
  const domain = resolveTopicDomain(app, topic, rawDomain)
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | null | undefined = null
  let active = false
  let running = false
  let dirty = false
  const refusals = stepRefusals({ now })
  const slices = sliceFuel()
  let ticks = 0
  let totalSteps = 0
  const watchedTopics = new Set([topic])
  let dirtyWatchTopics: Set<string> | null = null // null => scan all watches (initial / direct tick() / unknown event)
  for (const w of watches) { if (w?.topic) watchedTopics.add(w.topic) }

  async function processWatches(topicsFilter: Set<string> | null) {
    await app.caughtUp()
    // Watches wake on this device's provisional state. The wake is a normal write fenced by the
    // cursor it read, so a reorder that changes the observation is a refused wake and a rescan.
    const read = (target: string, input: unknown) => app.query(target, input)
    const procs = (await read(topic, { query: 'list', arguments: {} }) as ProcTreeState | null)?.procs ?? {}
    for (const w of watches) {
      if (!w?.pid || !w?.topic) continue
      if (topicsFilter !== null && !topicsFilter.has(w.topic)) continue
      const proc = Object.hasOwn(procs, w.pid) ? procs[w.pid] : null
      if (!proc?.incarnation || proc.status === 'exited' || proc.status === 'killed') continue
      const args = { pid: w.pid, subject: w.topic, prefix: w.prefix ?? '/', incarnation: proc.incarnation }
      const readCursor = (
        await read(topic, { query: 'watchCursor', arguments: args }) as import('./proc-tree-topic.ts').WatchCursor | null)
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

  function schedule(delay: number) {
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

  function changed(event?: { changedTopics?: readonly string[] }) {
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

  async function tick(): Promise<DriverTick> {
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
      const { stepped, idle, deadline, needsFollowUp, errors } = await runQuantum(app, { topic, domain, nowMs: now(), attest, refusals, slices })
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
