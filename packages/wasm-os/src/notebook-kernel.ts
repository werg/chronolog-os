// SPDX-License-Identifier: MIT
// Browser/Worker safe. A notebook kernel is an ordinary process in the
// `procs` topic running chronolog_kernel.py on CPython. Running a cell is one
// operation: deliver one request line to the kernel's stdin and step until the
// kernel waits for the next line (or, for a cell that fetches, for its owner's
// HTTP receipt: the delivery's step then finishes the cell). The operation names the kernel state it ran
// against, so concurrent runs are applied in accepted order and a stale run is
// refused, never silently reordered. A fork is the process tree's O(1) fork of
// that state; a rewind forks the retained state a document names.

import { observeOperation, refusalReason, write } from './operation.ts'
import { PYTHON_EXECUTABLE, PYTHON_FUEL, pythonEnv } from './jobs.ts'
import { stepOutputReader } from './run-output.ts'
import { replyText } from './kernel-runs.ts'
import { sha256Hex } from './notebook-outputs.ts'
import { tryAhead } from './start-ahead.ts'
import { coprocessBackupDelayMs, createProcessCoprocessor, processLiveStatus } from './proc-coprocessor.ts'
import { deviceAccount, waitsForAccount } from './principal.ts'

import type { OsApp, ProcView, CasRef } from './shapes.ts'
import type { NotebookOutput } from './notebook-outputs.ts'
/** a kernel's process, as the tree answers it */
export type KernelProc = ProcView
export type KernelProcs = Record<string, KernelProc>
/** the state a run names */
export type KernelState = { pid: string, incarnation: number | null, step: number | null, checkpointRoot: CasRef | null }
/** The kernel a document records with its outputs. */
export type KernelName = KernelState & { window?: string, implementation?: string, python?: string, count?: number,
   forkedFrom?: { pid: string, step: number | null | undefined } }
/** One protocol line of the kernel's stdout. Only `type` is checked by the parser. */
export interface KernelFrame {
  type: string // `ready`, `execute_reply`, `refused` or `progress`
  id?: string // the request
  cell?: string
  status?: unknown // a reply's `ok` or `error`; a fetch's HTTP status
  execution_count?: number
  outputs?: unknown
  clipped?: boolean
  ename?: string
  evalue?: string
  message?: string
  implementation?: string
  python?: string
  event?: string // a progress frame's `fetch`, `fetched`, `failed` or `stream`
  url?: unknown
  bytes?: number
  error?: unknown
  name?: unknown
  text?: unknown
}
export type KernelReply = { status: 'ok' | 'error', executionCount: number, outputs: NotebookOutput[], clipped?: true, ename?: string, evalue?: string }
export type KernelEvent = { event: 'fetch' | 'fetched' | 'failed', url: string, status?: number, bytes?: number, error?: string, name?: undefined, text?: undefined } |
   { event: 'stream', name: 'stdout' | 'stderr', text: string, url?: undefined, status?: undefined, bytes?: undefined, error?: undefined }
export type KernelStream = { name: 'stdout' | 'stderr', text: string }
export interface KernelFetches {
  requests: number
  wheels: { file: string, bytes: number }[]
  bytes: number
  waiting: string | null // the file still being fetched
  failed: { file: string, error: string }[]
  streams?: KernelStream[]
}
export type KernelQuantum = { event: 'quantum', pid: string, step: number | null, steps: number, maxQuanta: number, streams?: KernelStream[] }
export type OnKernelProgress = (progress: KernelFetches | KernelQuantum) => void
export type KernelUpdate = { topic: string, command: string, input: { command: string, arguments: Record<string, unknown> } }
/** What applies updates to the process tree. */
export interface KernelTransport {
  get: (pid: string) => Promise<KernelProc | null | undefined>
  apply: (updates: KernelUpdate[], options: { check: (procs: KernelProcs) => void, expected?: KernelState | null, signal?: AbortSignal | null }) =>
   Promise<KernelProcs | null | undefined>
  settled?: (pid: string, options?: { signal?: AbortSignal | null, onStep?: ((proc: KernelProc) => void) | null, fromStep?: number | null }) =>
   Promise<KernelProc | null | undefined>
  /** Compute `updates` ahead of the write that will name them (start-ahead.ts). */
  ahead?: (updates: KernelUpdate[], options: { signal?: AbortSignal | null }) => Promise<boolean>
  /** Whom this device signs for: what waits for them it steps too. */
  account?: () => string | undefined
}
export type KernelError = Error & { code?: string, reason?: string, refused?: boolean }

export const KERNEL_PROTOCOL = 'chronolog-kernel/1'
export const KERNEL_MODULE = 'chronolog_kernel'
export const KERNEL_ARGS = Object.freeze([PYTHON_EXECUTABLE, '-u', '-m', KERNEL_MODULE])
export const KERNEL_LIMITS = Object.freeze({ source: 32 * 1024, reply: 256 * 1024, startQuanta: 8 })
// Fuel is the process tree's unit. A cell that needs more stops and is refused. A cell gets what a
// line of the python job gets (PYTHON_FUEL), which also covers the kernel's start.
export const KERNEL_BUDGET = Object.freeze({ cellFuel: PYTHON_FUEL })

const MARK = '\x1e' + KERNEL_PROTOCOL + ' '
// A checkpoint already read by this session can supply the next expected
// basis. The transport still compares it with the live head before writing.
const observedCheckpoint = Symbol('observed checkpoint')
const PID = /^[A-Za-z0-9._-]{1,64}$/u
const CHECKPOINT = /^cas:sha256-[a-f0-9]{64}$/u
const CELL = /^[A-Za-z0-9_-]{1,64}$/u
const record = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value)
const outputTypes = new Set(['stream', 'display_data', 'execute_result', 'error'])

function refusal(code: string, message?: string, extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(message), { code: 'kernel:' + code, refused: true, ...extra })
}
/** Whether someone else moved the kernel on before this step. */
const kernelMoved = (error: KernelError | null | undefined) => error?.code === 'kernel:stale' || error?.reason === 'proc:continuation_fenced'
/** Interrupt: the run is abandoned before it is signed; the kernel keeps its last checkpoint. */
export const interrupted = () => refusal('interrupted', 'Interrupted. The kernel keeps its state from before the cell.')

/** The request line a run delivers to the kernel's stdin. */
export function encodeKernelRequest({ id, cell, source, stream = false }: { id: string, cell: string, source: string, stream?: boolean }) {
  if (typeof id !== 'string' || !id || id.length > 128) throw refusal('invalid_request', 'A kernel request needs an id.')
  if (typeof cell !== 'string' || !cell || cell.length > 64) throw refusal('invalid_request', 'A kernel request names one cell.')
  if (typeof source !== 'string') throw refusal('invalid_request', 'A cell source is text.')
  if (new TextEncoder().encode(source).length > KERNEL_LIMITS.source)
    throw refusal('source_limit', `A cell can hold at most ${KERNEL_LIMITS.source / 1024} KiB of source.`)
  return JSON.stringify({
    id, op: 'execute', cell, source,
    ...(stream ? { stream: true } : {}),
  }) + '\n'
}

function validOutput(value: unknown): value is NotebookOutput {
  const item = (value as NotebookOutput) // every field read is checked
  if (!record(item) || !outputTypes.has(item.output_type)) return false
  if (item.output_type === 'stream') return ['stdout', 'stderr'].includes((item.name as string)) && typeof item.text === 'string'
  if (item.output_type === 'error')
    return typeof item.ename === 'string' && typeof item.evalue === 'string' &&
      Array.isArray(item.traceback) && item.traceback.every(line => typeof line === 'string')
  if (!record(item.data) || !record(item.metadata ?? {})) return false
  if (item.output_type === 'execute_result' && !Number.isSafeInteger(item.execution_count)) return false
  return Object.entries((item.data as Record<string, unknown>)).every(([mime, value]) => /^[a-z]+\/[a-z0-9.+-]+$/u.test(mime) &&
    (mime === 'application/json' || typeof value === 'string'))
}

/** Every reply frame in a stretch of kernel stdout, in order. Other text is ignored. */
export function parseKernelFrames(text: unknown) {
  const frames: KernelFrame[] = []
  if (typeof text !== 'string') return frames
  for (const line of text.split('\n')) {
    if (!line.startsWith(MARK)) continue
    let frame
    try { frame = JSON.parse(line.slice(MARK.length)) } catch { continue }
    if (record(frame) && typeof frame.type === 'string') frames.push(frame)
  }
  return frames
}

/**
 * The digest of the outputs a recorded run answered with (the process tree's `kernelRuns`), to
 * compare a cell's outputs with. The record holds it, or for a long reply names the blob, which
 * `read` (a `stepOutputReader`) reads. Null: no reply yet (`run` has neither), or the blob is not at hand.
 */
export async function kernelRunReply(run: Pick<import('./kernel-runs.ts').KernelRun, 'id' | 'reply' | 'replyRef'>, read: ReturnType<typeof stepOutputReader>) {
  if (run.reply !== undefined || run.replyRef === undefined) return run.reply ?? null
  const printed = await read({ stdoutDelta: '', stdoutDeltaRef: (run.replyRef as import('./shapes.ts').CasRef) })
  const frame = parseKernelFrames(printed?.stdoutDelta).findLast(item => item.type === 'execute_reply' && item.id === run.id)
  return frame ? sha256Hex(new TextEncoder().encode(replyText(frame.outputs))) : null
}

/** The kernel state a run names and a document records. */
export function kernelBasis(proc: KernelProc | null | undefined, pid: string | undefined = proc?.pid) {
  if (!proc || !record(proc) || typeof pid !== 'string') return null
  return {
    pid,
    incarnation: proc.incarnation ?? null,
    step: Number.isSafeInteger(proc.step) ? (proc.step as number) : null,
    checkpointRoot: typeof proc.checkpointRoot === 'string' ? proc.checkpointRoot : null,
  }
}

/** The basis of a process the caller has read as a record and names by a string pid. */
const basisOf = (proc: KernelProc | null | undefined, pid: string) => (kernelBasis(proc, pid) as KernelState)

export const sameKernelState = (a: Partial<KernelState> | null | undefined, b: Partial<KernelState> | null | undefined) => !!a && !!b && a.pid === b.pid &&
  a.step === b.step && a.checkpointRoot === b.checkpointRoot && (a.incarnation ?? null) === (b.incarnation ?? null)

/** A cell that fetches (`%pip install` from PyPI) waits for its owner's HTTP receipt mid-cell. */
export const waitingForHttp = (proc: KernelProc | null | undefined) => proc?.status === 'waiting' && (
  (Array.isArray(proc.exchanges) && proc.exchanges.length > 0) ||
  Boolean(proc.frame?.request) ||
  String(proc.waitReason ?? '').startsWith('http:')
)
const waitingForInput = (proc: KernelProc | null | undefined) => proc?.status === 'waiting' && !waitingForHttp(proc) && ['stdin', 'input'].includes((proc.waitReason as string))
/** Whether the process's last step used its whole quantum: for a kernel, the cell's budget. */
const spentQuantum = (proc: KernelProc | null | undefined) => {
  try {
    return proc?.halt?.quantumFuel != null && proc.fuelUsed != null && BigInt(proc.fuelUsed) >= BigInt(proc.halt.quantumFuel)
  } catch {
    return false
  }
}
/** A cell whose next writes are for another account than signed the last step waits for a device of theirs. */
const waitingForWriter = (proc: KernelProc | null | undefined) => proc?.status === 'waiting' && proc.waitReason === 'writer'
/**
 * Whether a committed cell is still on its way: waiting for its owner's HTTP receipt, for a device of
 * the account it writes for, or left ready to step (`yielded`) because it, or a process it started, has more to do. The device's process scheduler steps such processes; the
 * reply is in the step that finishes the cell. A kernel that yielded because its own step used the
 * cell's whole budget is not on its way: that cell is refused (kernelReply, `kernel:budget`).
 */
export const kernelPending = (proc: KernelProc | null | undefined) => waitingForHttp(proc) || waitingForWriter(proc) || (proc?.status === 'yielded' && !spentQuantum(proc))
const HTTP_PENDING = Object.freeze({ pending: 'http' })
const YIELDED_PENDING = Object.freeze({ pending: 'yielded' })

/** Whether the kernel finished starting: it printed its ready frame and waits for a cell. */
export function kernelReady(proc: KernelProc | null | undefined) {
  if (!proc || !waitingForInput(proc)) return null
  const ready = parseKernelFrames(proc.stdout ?? proc.stdoutDelta).find(frame => frame.type === 'ready') ??
    // The first line it printed, and gone once only the end of its output is kept
    (proc.stdoutBytes === undefined ? undefined : { implementation: undefined, python: undefined })
  return ready ? { implementation: String(ready.implementation ?? 'python'), python: String(ready.python ?? '') } : null
}

/**
 * Read the result of one run from the process state after its step. A run
 * that did not finish within its budget, ended the process or produced no
 * reply is refused; its operation must not be committed.
 */
export function kernelReply(proc: KernelProc | null | undefined, requestId: string, { cellFuel = KERNEL_BUDGET.cellFuel, cell = '' }: { cellFuel?: number, cell?: string } = {}) {
  const which = cell ? 'This cell' : 'The cell'
  if (!proc || !record(proc)) throw refusal('missing', 'The kernel process is gone.')
  if (proc.status === 'exited' || proc.status === 'killed')
    throw refusal('exited', `${which} ended the kernel process (exit code ${proc.exitCode ?? 'unknown'}). The kernel keeps its state from before the cell.`)
  if (!waitingForInput(proc))
    throw refusal('budget', `${which} did not finish within its budget of ${cellFuel.toLocaleString('en-US')} fuel. The kernel keeps its state from before the cell.`)
  const frame = parseKernelFrames(proc.stdoutDelta).findLast(item => item.id === requestId && item.type !== 'progress')
  if (!frame && proc.stdoutDeltaRef !== undefined)
    throw refusal('long_reply', `${which} ran, but what it printed is too long to show here.`)
  if (!frame) throw refusal('no_reply', 'The kernel did not answer. Its stdout may be full; restart the kernel.')
  if (frame.type === 'refused') throw refusal('kernel_refused', String(frame.message ?? 'The kernel refused the request.'))
  if (frame.type !== 'execute_reply' || !completeReply(frame)) throw refusal('invalid_reply', 'The kernel sent an invalid reply.')
  return replyOf(frame)
}

const completeReply = (frame: KernelFrame): frame is KernelFrame & { status: 'ok' | 'error', execution_count: number, outputs: NotebookOutput[] } => ['ok', 'error'].includes((frame.status as string)) &&
  Number.isSafeInteger(frame.execution_count) && Array.isArray(frame.outputs) && frame.outputs.every(validOutput)

const replyOf = (frame: KernelFrame & { status: 'ok' | 'error', execution_count: number, outputs: NotebookOutput[] }): KernelReply => ({
  status: frame.status,
  executionCount: frame.execution_count,
  outputs: frame.outputs,
  ...(frame.clipped ? { clipped: (true as const) } : {}),
  ...(frame.ename ? { ename: frame.ename, evalue: String(frame.evalue ?? '') } : {}),
})

/**
 * What a notebook window shows of a kernel it has not run or loaded: each cell's latest reply, as
 * the kernel recorded it in its output. The output is part of the process state every replica
 * folds from the signed facts, so a visitor sees who ran what without the kernel's program, its
 * checkpoint or its memory. Returns `{ cells: { [cell]: { requestId, executionCount, status,
 * outputs } }, runs }`, `runs` being the replies in order.
 */
export function kernelOutputs(proc: KernelProc | null | undefined) {
  type CellRun = { cell: string, requestId: string, executionCount: number, status: 'ok' | 'error', outputs: NotebookOutput[] }
  const cells: Record<string, CellRun> = {}
  const runs: CellRun[] = []
  for (const frame of parseKernelFrames(record(proc) ? proc?.stdout : '')) {
    if (frame.type !== 'execute_reply' || !CELL.test(frame.cell ?? '') || !Array.isArray(frame.outputs) ||
        !Number.isSafeInteger(frame.execution_count) || !frame.outputs.every(validOutput)) continue
    const cell = (frame.cell as string) // CELL matched it
    const run = { cell, requestId: String(frame.id ?? ''), executionCount: (frame.execution_count as number),
      status: ((frame.status === 'ok' ? 'ok' : 'error') as 'ok' | 'error'), outputs: frame.outputs }
    runs.push(run)
    cells[cell] = run
  }
  return { cells, runs }
}

/**
 * What a running cell has reported so far: pip's requests (`fetch`, then `fetched` with the
 * response's status and bytes, or `failed`), and incremental `stream` stdout/stderr chunks,
 * from the kernel's own progress frames in the process output. A cell that waits for its owner's
 * HTTP receipt has written the request it waits on.
 */
export function kernelProgress(proc: KernelProc | null | undefined, requestId: string) {
  if (!proc || !record(proc)) return []
  const out: KernelEvent[] = []
  for (const frame of parseKernelFrames(proc.stdout ?? proc.stdoutDelta)) {
    if (frame.type !== 'progress' || frame.id !== requestId) continue
    if (['fetch', 'fetched', 'failed'].includes((frame.event as string)) && typeof frame.url === 'string') {
      const { event, url, status, bytes, error } = frame
      out.push({
        event: (event as 'fetch' | 'fetched' | 'failed'), url,
        ...(Number.isSafeInteger(status) && { status: (status as number) }),
        ...(Number.isSafeInteger(bytes) && (bytes as number) >= 0 && { bytes }),
        ...(typeof error === 'string' && { error }),
      })
    } else if (frame.event === 'stream' && (frame.name === 'stdout' || frame.name === 'stderr') && typeof frame.text === 'string' && frame.text.length > 0) {
      out.push({ event: 'stream', name: frame.name, text: frame.text })
    }
  }
  return out
}

/** Coalesce incremental stream progress events into nbformat-like `{ name, text }` chunks. */
function coalesceStreams(events: readonly KernelEvent[]) {
  const streams: KernelStream[] = []
  for (const event of events) {
    if (event.event !== 'stream') continue
    const last = streams.at(-1)
    if (last && last.name === event.name) last.text += event.text
    else streams.push({ name: event.name, text: event.text })
  }
  return streams
}

/** The last part of a fetched address, for people. The program reported it, so it may be no good URL. */
function fetchedName(url: unknown) {
  const text = String(url)
  const last = (text.split(/[?#]/u)[0] ?? '').split('/').filter(Boolean).at(-1) ?? text
  try { return decodeURIComponent(last) } catch { return last }
}

/** A summary of a cell's fetches and live stream output, in order. */
export function summarizeProgress(events: readonly KernelEvent[]): KernelFetches {
  const fetched = events.filter(event => event.event === 'fetched')
  const fetchEvents = events.filter(event => event.event !== 'stream')
  const streams = coalesceStreams(events)
  return {
    requests: fetchEvents.filter(event => event.event === 'fetch').length,
    wheels: fetched.filter(event => /\.whl$/u.test(fetchedName(event.url))).map(event => ({ file: fetchedName(event.url), bytes: event.bytes ?? 0 })),
    bytes: fetched.reduce((sum, event) => sum + (event.bytes ?? 0), 0),
    waiting: fetchEvents.at(-1)?.event === 'fetch' ? fetchedName(fetchEvents.at(-1)?.url) : null,
    failed: fetchEvents.filter(event => event.event === 'failed').map(event => ({ file: fetchedName(event.url), error: event.error ?? '' })),
    ...(streams.length > 0 && { streams }),
  }
}

export interface KernelLiveStatus {
  state: string
  pid: string | null
  step: number | null
  checkpointRoot: CasRef | null
  incarnation: number | null
  ownerKey: string | null
  canContinue: boolean
  waitingForOtherOwner: boolean
  waiting: string | null // the file another owner's device is fetching
  streams?: KernelStream[] // what the running cell wrote so far, per stream (only while it runs)
  activeCell?: string // the cell that wrote them
}
/**
 * Zero-execution live status of a shared kernel process, folded purely from `proc`.
 * Tells peers whether the kernel is idle, paused mid-computation (`canContinue: true`, any peer
 * with `compute` permission can step it forward), waiting on child pipes, or waiting on another
 * owner's browser for an HTTP receipt (`waitingForOtherOwner: true`, so an offline-owner peer can
 * fork onto a kernel they own).
 */
export function kernelLiveStatus(proc: KernelProc | null | undefined, { deviceKey = null, account = null, pid = proc?.pid }: { deviceKey?: string | null, account?: string | null, pid?: string } = {}): KernelLiveStatus {
  if (!proc || !record(proc)) {
    return { state: 'missing', pid: typeof pid === 'string' ? pid : null, step: null, checkpointRoot: null,
      incarnation: null, ownerKey: null, canContinue: false, waitingForOtherOwner: false, waiting: null }
  }
  const basis = kernelBasis(proc, typeof pid === 'string' ? pid : proc.pid)
  const live = processLiveStatus(proc, { deviceKey, account })
  const ownerKey = live.owner
  const isEnded = live.state === 'exited' || live.state === 'killed'
  const isHttp = live.state === 'waiting-http'
  const isYielded = live.cooperative
  const isWaitingForWriter = live.state === 'waiting-writer' && !isYielded
  const state = isEnded ? 'ended' : isHttp ? 'waiting_http' : isYielded ? 'yielded' : isWaitingForWriter ? 'waiting_writer' : 'idle'
  const waitingForOtherOwner = live.waitingForOtherOwner
  let waiting: string | null = null
  let liveStreams: KernelStream[] = []
  let activeCell: string | null = null
  if (isHttp || isYielded || isWaitingForWriter) {
    const frames = parseKernelFrames(proc.stdout ?? proc.stdoutDelta)
    if (isHttp) {
      const lastFetch = frames
        .findLast(frame => frame.type === 'progress' && frame.event === 'fetch' && typeof frame.url === 'string')
      if (lastFetch) waiting = fetchedName(lastFetch.url)
    }
    let lastTerminal = -1
    for (let i = frames.length - 1; i >= 0; i--) {
      const type = frames[i]?.type
      if (type === 'ready' || type === 'execute_reply' || type === 'refused') {
        lastTerminal = i
        break
      }
    }
    const tail = frames.slice(lastTerminal + 1).filter(f => f.type === 'progress' && f.event === 'stream' &&
      (f.name === 'stdout' || f.name === 'stderr') && typeof f.text === 'string' && f.text.length > 0)
    if (tail.length > 0) {
      const cell = tail.at(-1)?.cell
      activeCell = typeof cell === 'string' ? cell : null
      liveStreams = coalesceStreams((tail as KernelEvent[])) // filtered to stream events above
    }
  }
  return {
    state,
    pid: basis?.pid ?? null,
    step: basis?.step ?? null,
    checkpointRoot: basis?.checkpointRoot ?? null,
    incarnation: basis?.incarnation ?? null,
    ownerKey,
    canContinue: isYielded,
    waitingForOtherOwner,
    waiting,
    ...(liveStreams.length > 0 && { streams: liveStreams, ...(activeCell && { activeCell }) }),
  }
}

/** Read only the last valid JSON kernel frame from the tail of `stdout`, avoiding O(N) full-history parsing. */
function lastKernelFrame(stdout: unknown): (Record<string, unknown> & { type: string }) | undefined {
  if (typeof stdout !== 'string' || !stdout) return undefined
  let end = stdout.length
  while (end > 0) {
    const nl = stdout.lastIndexOf('\n', end - 1)
    const line = stdout.slice(nl + 1, end)
    end = nl
    if (!line.startsWith(MARK)) continue
    try {
      const parsed = JSON.parse(line.slice(MARK.length))
      if (record(parsed) && typeof parsed.type === 'string') return (parsed as Record<string, unknown> & { type: string })
    } catch { /* ignore non-JSON tail lines */ }
  }
  return undefined
}

/**
 * The kernel as it was at `atMs`: the last retained step at or before that time that ended
 * between cells (the last frame it wrote is a reply or the ready frame), as a state a fork can name. Null
 * when the process kept no such step that early. Returns `{ pid, incarnation, step,
 * checkpointRoot, timeMs }`.
 */
export function kernelPointAt(proc: KernelProc | null | undefined, atMs: number, pid: string = (proc?.pid as string)) {
  if (!proc || !record(proc) || !Array.isArray(proc.stepHistory) || !Number.isFinite(atMs)) return null
  let point: KernelState & { step: number, timeMs: number } | null = null
  for (const entry of proc.stepHistory) {
    if (!record(entry) || !Number.isSafeInteger(entry.step) || !Number.isFinite(entry.timeMs) || (entry.timeMs as number) > atMs) continue
    if (!CHECKPOINT.test(entry.checkpointRoot ?? '')) continue
    // A step's output is the process output so far: it ended between cells when the last thing
    // the kernel wrote is a reply (or its ready frame), not a request it waits on.
    const last = lastKernelFrame(entry.stdout)
    const between = last?.type === 'ready' || last?.type === 'execute_reply' || last?.type === 'refused'
    if (between && (!point || entry.step > point.step)) {
      point = { pid, incarnation: proc.incarnation ?? null, step: entry.step, checkpointRoot: (entry.checkpointRoot as CasRef),
        timeMs: (entry.timeMs as number) }
    }
  }
  return point
}

/**
 * Decide how a run proceeds. `named` is the kernel state the document's
 * outputs came from (its `kernel` record); `head` is the kernel's current
 * state; `window` is the window that runs the cell.
 *   spawn    the document names no kernel, or a kernel that no longer exists
 *   fork     the document came from another window's kernel (a forked
 *            notebook), or asks to restore an earlier retained state (rewind)
 *   run      the kernel is at the named state, or the user chose run anyway
 *   stale    the kernel moved on: the user decides, nothing is reordered
 */
export interface KernelDecision {
  decision: 'spawn' | 'fork' | 'run' | 'stale'
  basis?: KernelState // with `run` and `stale`: the current state
  from?: KernelName // with `fork`
  reason?: string
  requeued?: boolean
}
export function decideKernelRun({ named = null, head = null, window, intent = 'run' }: { named?: KernelName | null, head?: KernelState | null, window?: string, intent?: string }): KernelDecision {
  if (!['run', 'run-anyway', 'restore', 'attach'].includes(intent)) throw refusal('invalid_intent', 'Unknown run intent.')
  if (!named?.pid) return { decision: 'spawn' }
  if (intent === 'attach' && head) return { decision: 'run', basis: head }
  if (named.window !== window) {
    if (!head) return { decision: 'spawn', reason: 'The kernel this notebook came from has ended.' }
    return { decision: 'fork', from: named, reason: 'This notebook is a fork: its kernel forks too.' }
  }
  if (!head) return { decision: 'spawn', reason: 'The kernel has ended.' }
  if (sameKernelState(named, head)) return { decision: 'run', basis: head }
  if (intent === 'run-anyway') return { decision: 'run', basis: head, requeued: true }
  if (intent === 'restore') return { decision: 'fork', from: named, reason: 'Restore the kernel to this notebook\'s point.' }
  return {
    decision: 'stale', basis: head,
    reason: 'The kernel has moved on since this notebook\'s outputs: another run was accepted first, or this is an earlier point.',
  }
}

/** A fresh, deterministic-looking child pid for a window. */
export function kernelPid(window: string, suffix: string) {
  const base = String(window).replace(/[^A-Za-z0-9._-]/gu, '').slice(0, 40) || 'nb'
  const pid = `nb-${base}-${String(suffix).replace(/[^A-Za-z0-9]/gu, '').slice(0, 12)}`
  if (!PID.test(pid)) throw refusal('invalid_pid', 'Invalid kernel process id.')
  return pid
}

const kernelPermissions = { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' }
const procUpdate = (topic: string, command: string, args: Record<string, unknown>) =>
  ({ topic, command, input: { command, arguments: args } } as KernelUpdate)

/** The `procs` updates for the three kernel operations. */
export const kernelUpdates = {
  spawn({ topic = 'procs', pid, descriptorRef, cellFuel = KERNEL_BUDGET.cellFuel, quantumFuel = cellFuel, env = {}, cwd = '/mnt',
    permissions = { ...kernelPermissions } }: { topic?: string, pid: string, descriptorRef?: CasRef | null, cellFuel?: number, quantumFuel?: number, env?: Record<string, string>, cwd?: string, permissions?: object }) {
    if (!PID.test(pid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
    if (typeof descriptorRef !== 'string' || !descriptorRef.startsWith('cas:sha256-'))
      throw refusal('no_program', 'This Desktop has no CPython kernel program.')
    return [procUpdate(topic, 'spawn', {
      pid, descriptorRef, lifecycle: 'resident', entry: '_start', wasi: true,
      args: [...KERNEL_ARGS], argv: [...KERNEL_ARGS], env: { PWD: cwd, ...pythonEnv(), PYTHONUNBUFFERED: '1', ...env },
      // A raw terminal: an empty read waits for the next request instead of ending input, and
      // requests are neither echoed nor edited.
      tty: { cols: 80, rows: 24, raw: true },
      halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: cellFuel, quantumFuel },
      permissions, runFirstQuantum: true,
    })]
  },
  execute({ topic = 'procs', pid, line }: { topic?: string, pid: string, line: string }) {
    return [procUpdate(topic, 'deliver', { pid, kind: 'stdin', data: line, step: true })]
  },
  step({ topic = 'procs', pid }: { topic?: string, pid: string }) {
    return [procUpdate(topic, 'step', { pid })]
  },
  fork({ topic = 'procs', from, childPid }: { topic?: string, from: KernelState, childPid: string }) {
    if (!PID.test(childPid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
    const args: Record<string, unknown> = { pid: from.pid, childPid }
    if (Number.isSafeInteger(from.step)) args.fromStep = from.step
    if (CHECKPOINT.test(from.checkpointRoot ?? '')) args.fromCheckpointRoot = from.checkpointRoot
    return [procUpdate(topic, 'fork', args)]
  },
  /** A fork in one write with its first cell delivery & step. */
  forkAndExecute({ topic = 'procs', from, childPid, line }: { topic?: string, from: KernelState, childPid: string, line: string }) {
    const updates = kernelUpdates.fork({ topic, from, childPid })
    updates.push(procUpdate(topic, 'deliver', { pid: childPid, kind: 'stdin', data: line, step: true }))
    return updates
  },
  // End a kernel for good: SIGKILL makes the process `killed`, and it runs no more cells.
  end({ topic = 'procs', pid }: { topic?: string, pid: string }) {
    if (!PID.test(pid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
    return [procUpdate(topic, 'signal', { pid, signal: 'SIGKILL' })]
  },
}

/** What `execute` answers (the fields a path does not produce are absent). */
export interface KernelRun {
  decision: string // `spawn`, `run` or `fork`
  requeued: boolean
  kernel: KernelName // the kernel to name for the next cell
  reply: KernelReply | null // the cell's reply (nbformat outputs); null when the run yielded after its first quantum
  yielded?: boolean // true when the run stopped after its first quantum (`yieldAfterFirst`)
  requestId?: string // the request to hand to `continueRun` when the run yielded
  steps?: number // the quanta a multi-quantum run took
  fetches?: KernelFetches // the requests the cell made, and what they brought
}
export interface CreateKernelSessionOptions {
  transport: KernelTransport
  window: string
  descriptorRef?: CasRef | null
  topic?: string
  cellFuel?: number
  quantumFuel?: number
  env?: Record<string, string>
  permissions?: object
  newId?: () => string
}
/**
 * A notebook window's kernel. `transport` applies updates to the process tree:
 *   get(pid) -> proc | null
 *   apply(updates, { check(procs) }) -> procs after the operation
 * `check` sees the projected processes before anything is committed; when it
 * throws, the transport commits nothing. Nor does it once `signal` aborts. The Desktop's transport simulates
 * first, then submits the planned operation with its read assumptions.
 */
export function createKernelSession({ transport, window, descriptorRef, topic = 'procs', cellFuel = KERNEL_BUDGET.cellFuel,
  quantumFuel = cellFuel, env = {}, permissions, newId = () => globalThis.crypto.randomUUID() }: CreateKernelSessionOptions) {
  const pidFor = () => kernelPid(window, newId())
  const boot = (pid: string) =>
    kernelUpdates.spawn({ topic, pid, descriptorRef, cellFuel, quantumFuel, env, ...(permissions && { permissions }) })

  async function start(pid: string, updates: KernelUpdate[], signal: AbortSignal | null = null) {
    if (signal?.aborted) throw interrupted()
    let procs = await transport.apply(updates, { check: () => {}, signal })
    let proc = procs?.[pid] ?? await transport.get(pid)
    // A slow start may yield before the kernel prints its ready frame.
    for (let quantum = 1; !kernelReady(proc) && quantum < KERNEL_LIMITS.startQuanta; quantum++) {
      if (!proc || proc.status === 'exited' || proc.status === 'killed') break
      if (waitingForInput(proc)) break
      procs = await transport.apply(kernelUpdates.step({ topic, pid }), { check: () => {}, signal })
      proc = procs?.[pid] ?? await transport.get(pid)
    }
    return proc
  }

  /** Compute this window's kernel start before a cell needs it. Whether the log would take it now. */
  const startAhead = async (signal: AbortSignal | null = null) => await transport.ahead?.(boot(pidFor()), { signal }) ?? false

  /** Start a kernel and name it. */
  async function spawn(signal: AbortSignal | null = null): Promise<KernelName & { count: number }> {
    if (signal?.aborted) throw interrupted()
    const pid = pidFor()
    const proc = await start(pid, boot(pid), signal)
    const ready = kernelReady(proc)
    if (!ready) throw refusal('start', 'The kernel did not start. ' + String(proc?.stderr ?? '').trim().split('\n').at(-1))
    return { ...basisOf(proc, pid), window, ...ready, count: 0 }
  }

  async function fork(from: KernelName, signal: AbortSignal | null = null): Promise<KernelName & { count: number }> {
    if (signal?.aborted) throw interrupted()
    const childPid = pidFor()
    const procs = await transport.apply(kernelUpdates.fork({ topic, from, childPid }), { check: () => {}, signal })
    const proc = procs?.[childPid] ?? await transport.get(childPid)
    if (!proc) throw refusal('fork', 'The kernel could not be forked.')
    // A historical fork resumes at the same read, so it waits again at once.
    const resumed = waitingForInput(proc) ? proc : await start(childPid, kernelUpdates.step({ topic, pid: childPid }), signal)
    return {
      ...basisOf(resumed, childPid), window,
      implementation: from.implementation, python: from.python, count: from.count ?? 0, forkedFrom: { pid: from.pid, step: from.step },
    }
  }

  /**
   * End a kernel process of this window (a comparison's fork once it is closed). Returns false
   * when it had already ended; a refused or unchecked end throws and commits nothing.
   */
  async function end(pid: string) {
    const proc = await transport.get(pid)
    if (!proc || proc.status === 'exited' || proc.status === 'killed') return false
    await transport.apply(kernelUpdates.end({ topic, pid }), { check: procs => {
      if (procs[pid]?.status !== 'killed') throw refusal('end', 'The kernel process did not end.')
    } })
    return true
  }

  /**
   * Advance a yielded kernel process by one committed quantum. Any peer with `compute`
   * permission on the kernel can call this to cooperatively step a long-running cell.
   */
  async function stepOnce(pid: string, { signal = null, [observedCheckpoint]: observed }: { signal?: AbortSignal | null, [observedCheckpoint]?: KernelProc | null } = {}) {
    if (!PID.test(pid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
    if (signal?.aborted) throw interrupted()
    const current = observed ?? await transport.get(pid)
    if (!current) throw refusal('missing', 'The kernel process is gone.')
    if (current.status !== 'yielded' && !waitsForAccount(current, transport.account?.())) {
      return { proc: current, basis: kernelBasis(current, pid), stepped: false, waiting: waitingForInput(current), yielded: false }
    }
    const procs = await transport.apply(kernelUpdates.step({ topic, pid }), {
      expected: kernelBasis(current, pid),
      signal,
      check: () => {},
    })
    const next = procs?.[pid] ?? await transport.get(pid)
    return { proc: next, basis: kernelBasis(next, pid), stepped: true, waiting: waitingForInput(next), yielded: next?.status === 'yielded' }
  }

  /**
   * Collaboratively continue a yielded cell computation on `pid` until it finishes or hits
   * `maxQuanta` steps. If another peer advances the kernel concurrently (`kernel:stale`), re-reads
   * the newer shared checkpoint and continues from there.
   */
  async function continueRun({ pid, requestId, [observedCheckpoint]: observed, cell = '', maxQuanta = 16, signal = null, onProgress = null }: { pid: string, requestId?: string, [observedCheckpoint]?: KernelProc | null, cell?: string, maxQuanta?: number, signal?: AbortSignal | null, onProgress?: OnKernelProgress | null }) {
    if (!PID.test(pid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
    if (!Number.isSafeInteger(maxQuanta) || maxQuanta < 1) throw refusal('invalid_budget', 'maxQuanta must be a positive integer.')
    let proc = observed ?? await transport.get(pid)
    if (!proc) throw refusal('missing', 'The kernel process is gone.')
    let steps = 0
    for (;;) {
      // What its processes or an answer do for it takes none of its quanta, and it may yield again after that
      if (kernelPending(proc)) {
        if (typeof transport.settled !== 'function') throw refusal('http', 'This cell waits for an HTTP response or for its processes, and this notebook cannot wait for them.')
        const step: number | null = proc?.step ?? null
        proc = await transport.settled(pid, { signal, fromStep: step })
        // Nothing came of the wait: another would be the same
        if (kernelPending(proc) && (proc?.step ?? null) === step) break
        continue
      }
      if (proc?.status !== 'yielded' || steps >= maxQuanta) break
      if (signal?.aborted) throw interrupted()
      try {
        const res = await stepOnce(pid, { signal, [observedCheckpoint]: proc })
        proc = res.proc
        if (res.stepped) steps += 1
        const streamSummary = requestId ? summarizeProgress(kernelProgress(proc, requestId)) : null
        onProgress?.({
          event: 'quantum', pid, step: proc?.step ?? null, steps, maxQuanta,
          ...(streamSummary?.streams?.length ? { streams: streamSummary.streams } : {}),
        })
      } catch (error) {
        if (kernelMoved((error as KernelError))) {
          const next = await transport.get(pid)
          // Refused as stale, yet this device still sees the state it stepped: a later run looks again.
          if (sameKernelState(kernelBasis(next, pid), kernelBasis(proc, pid))) throw error
          proc = next
          continue
        }
        throw error
      }
    }
    let reply: KernelReply | null = null
    if (waitingForInput(proc) && requestId) {
      try {
        reply = kernelReply(proc, requestId, { cellFuel: cellFuel * maxQuanta, cell })
      } catch (error) {
        if ((error as KernelError | null)?.code === 'kernel:no_reply') {
          const all = parseKernelFrames(proc?.stdout).findLast(item => item.id === requestId && item.type === 'execute_reply')
          if (all && completeReply(all)) {
            reply = replyOf(all)
          } else throw error
        } else throw error
      }
    } else if (!waitingForInput(proc)) {
      kernelReply(proc, requestId ?? '', { cellFuel: cellFuel * maxQuanta, cell })
    }
    return {
      kernel: { ...kernelBasis(proc, pid), window, ...(reply ? { count: reply.executionCount } : {}) },
      reply,
      steps,
    }
  }

  /**
   * Run one cell. Returns { kernel, reply, decision } where `kernel` is the
   * record the document stores with the outputs. Throws a refusal with
   * code kernel:stale when the kernel moved on and the user has not chosen.
   * Aborting `signal` (Interrupt) before the run is signed abandons it.
   *
   * When `maxQuanta > 1`, a long-running cell commits checkpointed `yielded` steps so this peer
   * or any other peer with `compute` permission can collaboratively step it to completion.
   * Pass `yieldAfterFirst: true` with `maxQuanta > 1` to return immediately after committing
   * the initial yielded checkpoint (so another peer can call `continueRun()`).
   */
  async function execute({ named = null, cell, source, intent = 'run', requestId = newId(), signal = null, onProgress = null, maxQuanta = 1, yieldAfterFirst = false, stream = maxQuanta > 1 }: { named?: KernelName | null, cell: string, source: string, intent?: string, requestId?: string, signal?: AbortSignal | null, onProgress?: OnKernelProgress | null, maxQuanta?: number, yieldAfterFirst?: boolean, stream?: boolean } = ({} as { cell: string, source: string })): Promise<KernelRun> {
    if (!Number.isSafeInteger(maxQuanta) || maxQuanta < 1) throw refusal('invalid_budget', 'maxQuanta must be a positive integer.')
    const line = encodeKernelRequest({ id: requestId, cell, source, stream: Boolean(stream) })
    const head = named?.pid ? await transport.get(named.pid) : null
    const live = head && head.status !== 'exited' && head.status !== 'killed' ? kernelBasis(head, named?.pid) : null
    const choice = decideKernelRun({ named, head: live, window, intent })
    if (choice.decision === 'stale') throw refusal('stale', choice.reason, { head: live })
    let basis = (choice.basis as KernelState) // every other decision sets it below
    let kernel = (named as KernelName) // as does this
    let previewed: KernelReply | typeof HTTP_PENDING | typeof YIELDED_PENDING | null | undefined
    let procs: KernelProcs | null | undefined = null
    const checkProjected = (pid: string) => (projected: KernelProcs | null | undefined) => {
      const proc = projected?.[pid]
      if (maxQuanta > 1 && proc?.status === 'yielded') previewed = YIELDED_PENDING
      else {
        try {
          previewed = kernelPending(proc) ? HTTP_PENDING : kernelReply(proc, requestId, { cellFuel, cell })
        } catch (error) {
          // A preview stores no blob: a long reply is read once the run is written.
          if ((error as KernelError).code !== 'kernel:long_reply') throw error
          previewed = null
        }
      }
    }
    if (choice.decision === 'spawn') {
      kernel = basis = await spawn(signal)
    } else if (choice.decision === 'fork') {
      const from = (choice.from as KernelName)
      // Forking an existing waiting kernel (notebook fork / rewind) also combines fork + first cell
      // into one atomic fact whenever the source state is already waiting for input.
      if (head && waitingForInput(head)) {
        if (signal?.aborted) throw interrupted()
        const childPid = pidFor()
        procs = await transport.apply(
          kernelUpdates.forkAndExecute({ topic, from, childPid, line }),
          { signal, check: checkProjected(childPid) },
        )
        basis = { pid: childPid, incarnation: from.incarnation ?? null, step: from.step ?? null, checkpointRoot: from.checkpointRoot ?? null }
        kernel = {
          ...basis, window,
          implementation: from.implementation, python: from.python,
          count: from.count ?? 0,
          forkedFrom: { pid: from.pid, step: from.step },
        }
      } else {
        kernel = basis = await fork(from, signal)
      }
    }
    if (!procs) {
      procs = await transport.apply(kernelUpdates.execute({ topic, pid: basis.pid, line }), {
        expected: basis,
        signal,
        check: checkProjected(basis.pid),
      })
    }
    // The committed state answers; a transport that returns its preview gives
    // the same state, since the run executes with the same operation inputs.
    let after = procs?.[basis.pid] ?? await transport.get(basis.pid)
    // Progress is what the cell itself reported, step by step: the requests it made and the bytes
    // each receipt brought.
    let events: KernelEvent[] = []
    const heard = (proc: KernelProc | null | undefined) => {
      const all = kernelProgress(proc, requestId)
      if (all.length <= events.length) return
      events = all
      onProgress?.(summarizeProgress(events))
    }
    heard(after)
    if (kernelPending(after)) {
      // The cell is committed and waits for the owner's device to release its request, or for its
      // processes, which the device's scheduler steps; the reply is in the step that finishes the cell.
      if (typeof transport.settled !== 'function') throw refusal('http', 'This cell waits for an HTTP response or for its processes, and this notebook cannot wait for them.')
      after = await transport.settled(basis.pid, { signal, onStep: heard, fromStep: after?.step ?? null })
      previewed = null
    }
    if (maxQuanta > 1 && after?.status === 'yielded') {
      if (yieldAfterFirst) {
        return {
          decision: choice.decision, requeued: !!choice.requeued, yielded: true, requestId,
          kernel: { ...kernel, ...kernelBasis(after, basis.pid), window },
          reply: null,
        }
      }
      const resumed = await continueRun({ pid: basis.pid, requestId, cell, [observedCheckpoint]: after, maxQuanta: maxQuanta - 1, signal, onProgress })
      return {
        decision: choice.decision, requeued: !!choice.requeued, steps: resumed.steps + 1,
        kernel: { ...kernel, ...resumed.kernel, window },
        reply: resumed.reply,
        ...(events.length > 0 && { fetches: summarizeProgress(events) }),
      }
    }
    let reply: KernelReply
    try { reply = kernelReply(after, requestId, { cellFuel, cell }) } catch (error) {
      if (!previewed || previewed === HTTP_PENDING || previewed === YIELDED_PENDING) throw error
      // The preview answers for a kernel that has gone on past this run. One that is still where the
      // run began, or was never made, does not have it, whatever the preview said.
      if (!after || sameKernelState(kernelBasis(after, basis.pid), basis))
        throw refusal('not_kept', 'This cell ran, but its result was not kept. The kernel is as it was before the cell.')
      reply = (previewed as KernelReply) // not one of the pending marks
    }
    return {
      decision: choice.decision, requeued: !!choice.requeued,
      kernel: { ...kernel, ...kernelBasis(after, basis.pid), window, count: reply.executionCount },
      reply,
      ...(events.length > 0 && { fetches: summarizeProgress(events) }),
    }
  }

  return { execute, spawn, startAhead, fork, end, stepOnce, continueRun }
}

/**
 * A transport over a Chronolog application session (Node or browser):
 * `simulate(submission)` previews the operation when available, so a cell
 * that exceeds its budget is refused before anything is signed. Without it
 * the run commits first; a refused cell then leaves the kernel past the state
 * the document names, and the next run is stale until the user restores it.
 */
export function procTreeKernelTransport(app: OsApp, { topic = 'procs', simulate = null }: { topic?: string, simulate?: ((input: { updates: KernelUpdate[], states: string[], signal?: AbortSignal }) => unknown) | null } = {}): KernelTransport {
  const whole = stepOutputReader(app, topic)
  const query = async (pid: string) => whole((await app.query(topic, { query: 'get', arguments: { pid } }) as KernelProc | null | undefined))
  /** The processes `updates` address or make. */
  const touched = (updates: KernelUpdate[]) => (new Set(updates.filter(update => update.topic === topic)
    .map(update => update.input.arguments.childPid ?? update.input.arguments.pid)) as Set<string>)
  return {
    get: query,
    account: () => deviceAccount(app),
    ahead: (updates, options) => tryAhead(app, updates, options),
    async apply(updates, { check, expected = null, signal = null }) {
      if (expected && !sameKernelState(kernelBasis(await query(expected.pid), expected.pid), expected))
        throw refusal('stale', 'The kernel moved on before this run was sent.')
      let operationId: string | undefined
      if (simulate) {
        const preview = (await simulate({ updates, states: [topic], ...(signal && { signal }) }) as { outcomes?: { outcome?: string, reason?: string | null }[], operationId?: string,
          states?: Record<string, import('./shapes.ts').ProcTreeState | undefined> })
        const outcomes = preview?.outcomes
        const deniedAt = Array.isArray(outcomes) ? outcomes.findIndex(item => item?.outcome !== 'accepted') : -1
        if (!Array.isArray(outcomes) || outcomes.length !== updates.length || deniedAt >= 0) {
          const reason = refusalReason(preview)
          throw refusal('refused', String(reason ?? 'The kernel operation was refused.'), { reason })
        }
        const projected: KernelProcs = { ...preview.states?.[topic]?.procs }
        for (const pid of touched(updates)) {
          const proc = await whole(projected[pid], { localOnly: true })
          if (proc) projected[pid] = proc
        }
        check(projected)
        operationId = preview.operationId // the write is the one that was previewed
      }
      if (signal?.aborted) throw interrupted()
      const { op, accepted, reason } = await write(app, { updates, ...(operationId !== undefined && { operationId }), ...(signal && { signal }) })
      if (!accepted) throw refusal('refused', String(reason ?? 'The kernel operation was refused.'), { reason })
      const procs: KernelProcs = {}
      for (const pid of touched(updates)) procs[pid] = (await observeOperation(op, 'readback', () => query(pid)) as KernelProc)
      if (!simulate) check(procs)
      return procs
    },
    /** The process once it no longer waits for an HTTP receipt or its processes (kernelPending). */
    async settled(pid, { signal = null, onStep = null, fromStep = null } = {}) {
      let seen: number | null | undefined = fromStep
      for (;;) {
        // Subscribe before reading so a receipt arriving during the query
        // wakes us. Syncing here can issue its own change notification and
        // starve the gateway that is about to deliver the receipt.
        let wake: () => void = () => {}
        const changed = new Promise(resolve => { wake = () => resolve(undefined) })
        const off = app.onChange(wake)
        signal?.addEventListener('abort', wake, { once: true })
        try {
          const proc = await query(pid)
          if (proc?.step !== seen) { seen = proc?.step; onStep?.((proc as KernelProc)) }
          if (!kernelPending(proc)) return proc
          if (signal?.aborted) throw interrupted()
          await changed
        } finally {
          off()
          signal?.removeEventListener('abort', wake)
        }
      }
    },
  }
}

export const KERNEL_ACTIVITY_FORMAT = 'chronolog-notebook-activity/v1'
export const kernelActivityTopic = (pid: string) => `os-nb-activity:${pid}`
export { coprocessBackupDelayMs }

export interface CreateKernelCoprocessorOptions {
  session: Pick<ReturnType<typeof createKernelSession>, 'stepOnce'>
  transport: KernelTransport
  pid: string
  peerId?: string
  by?: string
  account?: string // whom this device signs for, in place of the transport's
  signals?: import('./proc-coprocessor.ts').ActivitySignals | null
  maxQuanta?: number
  leaseMs?: number
  mode?: string
  relayHandOffMs?: number
  now?: () => number
  onStatus?: ((event: import('./proc-coprocessor.ts').CoprocessorEvent) => void) | null
  onError?: (error: unknown, operation: string) => void
}
/**
 * Deterministic cross-peer coprocessor for a shared notebook kernel, delegating
 * baton-lease coordination and automatic failover to upstream `createProcessCoprocessor`.
 */
export function createKernelCoprocessor({
  session,
  transport,
  pid,
  peerId = 'peer-' + globalThis.crypto.randomUUID().slice(0, 8),
  by = 'peer',
  account = transport?.account?.(),
  signals = null,
  maxQuanta = 32,
  leaseMs = 2500,
  mode = 'auto',
  relayHandOffMs = 120,
  now = () => Date.now(),
  onStatus = null,
  onError = (error, operation) => console.warn(operation, error),
}: CreateKernelCoprocessorOptions = ({} as CreateKernelCoprocessorOptions)) {
  if (!PID.test(pid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
  return createProcessCoprocessor({
    getProc: async id => (await transport.get(id) as KernelProc & { step: number } | null | undefined),
    stepProc: async (id, proc, signal) => (
      await session.stepOnce(id, { signal, [observedCheckpoint]: proc }) as { stepped: boolean, yielded: boolean, proc?: KernelProc & { step: number } | null }),
    pid,
    peerId,
    by,
    ...(account === undefined ? {} : { account }),
    signals,
    signalTopic: kernelActivityTopic(pid),
    signalFormat: KERNEL_ACTIVITY_FORMAT,
    maxQuanta,
    leaseMs,
    mode,
    relayHandOffMs,
    now,
    onStatus,
    onError,
    isStaleError: kernelMoved,
    isAbortedError: error => error?.code === 'kernel:interrupted',
  })
}
