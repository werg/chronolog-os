// SPDX-License-Identifier: MIT
// Browser/Worker safe. A notebook kernel is an ordinary process in the
// `procs` topic running chronolog_kernel.py on CPython. Running a cell is one
// operation: deliver one request line to the kernel's stdin and step until the
// kernel waits for the next line (or, for a cell that fetches, for its owner's
// HTTP receipt: the delivery's step then finishes the cell). The operation names the kernel state it ran
// against, so concurrent runs are applied in accepted order and a stale run is
// refused, never silently reordered. A fork is the process tree's O(1) fork of
// that state; a rewind forks the retained state a document names.

import { submitAuthorTime } from './author-time.mjs'
import { observeOperation, queryOptionalTopic, refusalReason, writeAndWatch } from './operation.mjs'
import { processTreeTopic, PYTHON_EXECUTABLE, PYTHON_FUEL, pythonEnv } from './jobs.mjs'
import {
  deterministicForkSeed,
  isCleanTemplateProcess,
  normalizeTemplatePermissions,
  reconciledTemplate,
  sameTemplatePermissions,
  templatePidFor,
} from './proc-templates.mjs'
import { coprocessBackupDelayMs, createProcessCoprocessor, processLiveStatus } from './proc-coprocessor.mjs'

/** @import { OsApp, ProcView, CasRef } from './shapes.mjs' */
/** @import { NotebookOutput } from './notebook-outputs.mjs' */
/** @typedef {ProcView & { sharedTemplate?: boolean }} KernelProc a kernel's process, as the tree answers it */
/** @typedef {Record<string, KernelProc>} KernelProcs */
/** @typedef {{ pid: string, incarnation: number | null, step: number | null, checkpointRoot: CasRef | null }} KernelState the state a run names */
/**
 * The kernel a document records with its outputs.
 * @typedef {KernelState & { window?: string, implementation?: string, python?: string, count?: number,
 *   forkedFrom?: { pid: string, step: number | null | undefined }, forkedFromTemplate?: boolean, templatePid?: string, reseed?: string }} KernelName
 */
/**
 * One protocol line of the kernel's stdout. Only `type` is checked by the parser.
 * @typedef {object} KernelFrame
 * @property {string} type `ready`, `execute_reply`, `refused` or `progress`
 * @property {string} [id] the request
 * @property {string} [cell]
 * @property {unknown} [status] a reply's `ok` or `error`; a fetch's HTTP status
 * @property {number} [execution_count]
 * @property {unknown} [outputs]
 * @property {boolean} [clipped]
 * @property {string} [ename]
 * @property {string} [evalue]
 * @property {string} [message]
 * @property {string} [implementation]
 * @property {string} [python]
 * @property {string} [event] a progress frame's `fetch`, `fetched`, `failed` or `stream`
 * @property {unknown} [url]
 * @property {number} [bytes]
 * @property {unknown} [error]
 * @property {unknown} [name]
 * @property {unknown} [text]
 */
/** @typedef {{ status: 'ok' | 'error', executionCount: number, outputs: NotebookOutput[], clipped?: true, ename?: string, evalue?: string }} KernelReply */
/**
 * @typedef {{ event: 'fetch' | 'fetched' | 'failed', url: string, status?: number, bytes?: number, error?: string, name?: undefined, text?: undefined } |
 *   { event: 'stream', name: 'stdout' | 'stderr', text: string, url?: undefined, status?: undefined, bytes?: undefined, error?: undefined }} KernelEvent
 */
/** @typedef {{ name: 'stdout' | 'stderr', text: string }} KernelStream */
/**
 * @typedef {object} KernelFetches
 * @property {number} requests
 * @property {{ file: string, bytes: number }[]} wheels
 * @property {number} bytes
 * @property {string | null} waiting the file still being fetched
 * @property {{ file: string, error: string }[]} failed
 * @property {KernelStream[]} [streams]
 */
/** @typedef {{ event: 'quantum', pid: string, step: number | null, steps: number, maxQuanta: number, streams?: KernelStream[] }} KernelQuantum */
/** @typedef {(progress: KernelFetches | KernelQuantum) => void} OnKernelProgress */
/** @typedef {{ topic: string, command: string, input: { command: string, arguments: Record<string, unknown> } }} KernelUpdate */
/**
 * What applies updates to the process tree.
 * @typedef {object} KernelTransport
 * @property {(pid: string) => Promise<KernelProc | null | undefined>} get
 * @property {(updates: KernelUpdate[], options: { check: (procs: KernelProcs) => void, expected?: KernelState | null, signal?: AbortSignal | null }) =>
 *   Promise<KernelProcs | null | undefined>} apply
 * @property {(pid: string, options?: { signal?: AbortSignal | null, onStep?: ((proc: KernelProc) => void) | null, fromStep?: number | null }) =>
 *   Promise<KernelProc | null | undefined>} [settled]
 */
/** @typedef {Error & { code?: string, reason?: string, refused?: boolean, templateForkRefused?: boolean }} KernelError */

export const KERNEL_PROTOCOL = 'chronolog-kernel/1'
export const KERNEL_MODULE = 'chronolog_kernel'
export const KERNEL_ARGS = Object.freeze([PYTHON_EXECUTABLE, '-u', '-m', KERNEL_MODULE])
// Template PIDs start with `tpl-`: only those can be booted, and marked, as shared templates.
export const KERNEL_TEMPLATE_PID = 'tpl-python-kernel'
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
const record = (/** @type {unknown} */ value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const outputTypes = new Set(['stream', 'display_data', 'execute_result', 'error'])

/** @param {string} code @param {string} [message] @param {Record<string, unknown>} [extra] */
function refusal(code, message, extra = {}) {
  return Object.assign(new Error(message), { code: 'kernel:' + code, refused: true, ...extra })
}
/** Whether someone else moved the kernel on before this step. @param {KernelError | null | undefined} error */
const kernelMoved = error => error?.code === 'kernel:stale' || error?.reason === 'proc:continuation_fenced'
/** Interrupt: the run is abandoned before it is signed; the kernel keeps its last checkpoint. */
export const interrupted = () => refusal('interrupted', 'Interrupted. The kernel keeps its state from before the cell.')

/** The request line a run delivers to the kernel's stdin. */
export function encodeKernelRequest(/** @type {{ id: string, cell: string, source: string, stream?: boolean, reseed?: string | null }} */ { id, cell, source, stream = false, reseed = null }) {
  if (typeof id !== 'string' || !id || id.length > 128) throw refusal('invalid_request', 'A kernel request needs an id.')
  if (typeof cell !== 'string' || !cell || cell.length > 64) throw refusal('invalid_request', 'A kernel request names one cell.')
  if (typeof source !== 'string') throw refusal('invalid_request', 'A cell source is text.')
  if (new TextEncoder().encode(source).length > KERNEL_LIMITS.source)
    throw refusal('source_limit', `A cell can hold at most ${KERNEL_LIMITS.source / 1024} KiB of source.`)
  return JSON.stringify({
    id, op: 'execute', cell, source,
    ...(stream ? { stream: true } : {}),
    ...(typeof reseed === 'string' && reseed.length > 0 && reseed.length <= 128 ? { reseed } : {}),
  }) + '\n'
}

/** @param {unknown} value @returns {value is NotebookOutput} */
function validOutput(value) {
  const item = /** @type {NotebookOutput} */ (value) // every field read is checked
  if (!record(item) || !outputTypes.has(item.output_type)) return false
  if (item.output_type === 'stream') return ['stdout', 'stderr'].includes(/** @type {string} */ (item.name)) && typeof item.text === 'string'
  if (item.output_type === 'error')
    return typeof item.ename === 'string' && typeof item.evalue === 'string' &&
      Array.isArray(item.traceback) && item.traceback.every(line => typeof line === 'string')
  if (!record(item.data) || !record(item.metadata ?? {})) return false
  if (item.output_type === 'execute_result' && !Number.isSafeInteger(item.execution_count)) return false
  return Object.entries(/** @type {Record<string, unknown>} */ (item.data)).every(([mime, value]) => /^[a-z]+\/[a-z0-9.+-]+$/u.test(mime) &&
    (mime === 'application/json' || typeof value === 'string'))
}

/** Every reply frame in a stretch of kernel stdout, in order. Other text is ignored. */
export function parseKernelFrames(/** @type {unknown} */ text) {
  /** @type {KernelFrame[]} */
  const frames = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line.startsWith(MARK)) continue
    let frame
    try { frame = JSON.parse(line.slice(MARK.length)) } catch { continue }
    if (record(frame) && typeof frame.type === 'string') frames.push(frame)
  }
  return frames
}

/**
 * What a write printed, from `end`, which its record holds, and `text`, all that its last long step
 * printed: what an earlier step printed before it stays, and what a later one printed after it.
 */
function joinCut(/** @type {string} */ end, /** @type {string} */ text) {
  let same = 0
  while (same < end.length && same < text.length && end[end.length - 1 - same] === text[text.length - 1 - same]) same++
  return same > 0 ? end.slice(0, end.length - same) + text : text + '\n' + end
}

/** The kernel state a run names and a document records. */
export function kernelBasis(/** @type {KernelProc | null | undefined} */ proc, /** @type {string | undefined} */ pid = proc?.pid) {
  if (!proc || !record(proc) || typeof pid !== 'string') return null
  return {
    pid,
    incarnation: proc.incarnation ?? null,
    step: Number.isSafeInteger(proc.step) ? /** @type {number} */ (proc.step) : null,
    checkpointRoot: typeof proc.checkpointRoot === 'string' ? proc.checkpointRoot : null,
  }
}

/** The basis of a process the caller has read as a record and names by a string pid. */
const basisOf = (/** @type {KernelProc | null | undefined} */ proc, /** @type {string} */ pid) => /** @type {KernelState} */ (kernelBasis(proc, pid))

export const sameKernelState = (/** @type {Partial<KernelState> | null | undefined} */ a, /** @type {Partial<KernelState> | null | undefined} */ b) => !!a && !!b && a.pid === b.pid &&
  a.step === b.step && a.checkpointRoot === b.checkpointRoot && (a.incarnation ?? null) === (b.incarnation ?? null)

const waitingForInput = (/** @type {KernelProc | null | undefined} */ proc) => proc?.status === 'waiting' && ['stdin', 'input'].includes(/** @type {string} */ (proc.waitReason))
/** A cell that fetches (`%pip install` from PyPI) waits for its owner's HTTP receipt mid-cell. */
export const waitingForHttp = (/** @type {KernelProc | null | undefined} */ proc) => proc?.status === 'waiting' && String(proc.waitReason ?? '').startsWith('http:')
/** Whether the process's last step used its whole quantum: for a kernel, the cell's budget. */
const spentQuantum = (/** @type {KernelProc | null | undefined} */ proc) => {
  try {
    return proc?.halt?.quantumFuel != null && proc.fuelUsed != null && BigInt(proc.fuelUsed) >= BigInt(proc.halt.quantumFuel)
  } catch {
    return false
  }
}
/**
 * Whether a committed cell is still on its way: waiting for its owner's HTTP receipt, or for its
 * child processes through pipes between processes, or left ready to step (`yielded`) because a
 * fact's chain of pipe wakes ran out. The device's process scheduler steps such processes; the
 * reply is in the step that finishes the cell. A kernel that yielded because its own step used the
 * cell's whole budget is not on its way: that cell is refused (kernelReply, `kernel:budget`).
 */
export const kernelPending = (/** @type {KernelProc | null | undefined} */ proc) => waitingForHttp(proc) || (proc?.status === 'yielded' && !spentQuantum(proc)) ||
  (proc?.status === 'waiting' && proc.waitReason === 'pipe')
const HTTP_PENDING = Object.freeze({ pending: 'http' })
const YIELDED_PENDING = Object.freeze({ pending: 'yielded' })

/** Whether the kernel finished starting: it printed its ready frame and waits for a cell. */
export function kernelReady(/** @type {KernelProc | null | undefined} */ proc) {
  if (!proc || !waitingForInput(proc)) return null
  const ready = parseKernelFrames(proc.stdout ?? proc.stdoutDelta).find(frame => frame.type === 'ready')
  return ready ? { implementation: String(ready.implementation ?? 'python'), python: String(ready.python ?? '') } : null
}

/**
 * Whether `proc` is a clean pre-booted kernel template eligible for O(1) CoW forking:
 * waiting for input at its initial `ready` frame, matching `descriptorRef`, and never having
 * executed or refused any user cell.
 */
/** @param {KernelProc | null | undefined} proc @param {string | null} [descriptorRef] */
export function isCleanKernelTemplate(proc, descriptorRef = null) {
  if (!proc || !record(proc) || !waitingForInput(proc)) return false
  if (typeof descriptorRef === 'string' && typeof proc.descriptorRef === 'string' && proc.descriptorRef !== descriptorRef) return false
  const frames = parseKernelFrames(proc.stdout ?? proc.stdoutDelta)
  if (frames.length === 0 || frames.at(-1)?.type !== 'ready') return false
  return !frames.some(frame => frame.type === 'execute_reply' || frame.type === 'refused')
}

/** The argv, env and cwd a kernel spawned by `kernelUpdates.spawn` with `env` starts with. */
export function kernelTemplateProfile(/** @type {Record<string, string>} */ env = {}) {
  const { argv, env: bootEnv, cwd } = /** @type {{ argv: string[], env: Record<string, string>, cwd: string }} */ (
    kernelUpdates.spawn({ pid: KERNEL_TEMPLATE_PID, descriptorRef: 'cas:sha256-', env })[0].input.arguments)
  return { argv, env: bootEnv, cwd }
}

/**
 * Read the result of one run from the process state after its step. A run
 * that did not finish within its budget, ended the process or produced no
 * reply is refused; its operation must not be committed.
 */
export function kernelReply(/** @type {KernelProc | null | undefined} */ proc, /** @type {string} */ requestId, /** @type {{ cellFuel?: number, cell?: string }} */ { cellFuel = KERNEL_BUDGET.cellFuel, cell = '' } = {}) {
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

/**
 * @param {KernelFrame} frame
 * @returns {frame is KernelFrame & { status: 'ok' | 'error', execution_count: number, outputs: NotebookOutput[] }}
 */
const completeReply = frame => ['ok', 'error'].includes(/** @type {string} */ (frame.status)) &&
  Number.isSafeInteger(frame.execution_count) && Array.isArray(frame.outputs) && frame.outputs.every(validOutput)

/** @param {KernelFrame & { status: 'ok' | 'error', execution_count: number, outputs: NotebookOutput[] }} frame @returns {KernelReply} */
const replyOf = frame => ({
  status: frame.status,
  executionCount: frame.execution_count,
  outputs: frame.outputs,
  ...(frame.clipped ? { clipped: /** @type {const} */ (true) } : {}),
  ...(frame.ename ? { ename: frame.ename, evalue: String(frame.evalue ?? '') } : {}),
})

/**
 * What a notebook window shows of a kernel it has not run or loaded: each cell's latest reply, as
 * the kernel recorded it in its output. The output is part of the process state every replica
 * folds from the signed facts, so a visitor sees who ran what without the kernel's program, its
 * checkpoint or its memory. Returns `{ cells: { [cell]: { requestId, executionCount, status,
 * outputs } }, runs }`, `runs` being the replies in order.
 */
export function kernelOutputs(/** @type {KernelProc | null | undefined} */ proc) {
  /** @typedef {{ cell: string, requestId: string, executionCount: number, status: 'ok' | 'error', outputs: NotebookOutput[] }} CellRun */
  /** @type {Record<string, CellRun>} */
  const cells = {}
  /** @type {CellRun[]} */
  const runs = []
  for (const frame of parseKernelFrames(record(proc) ? proc?.stdout : '')) {
    if (frame.type !== 'execute_reply' || !CELL.test(frame.cell ?? '') || !Array.isArray(frame.outputs) ||
        !Number.isSafeInteger(frame.execution_count) || !frame.outputs.every(validOutput)) continue
    const cell = /** @type {string} */ (frame.cell) // CELL matched it
    const run = { cell, requestId: String(frame.id ?? ''), executionCount: /** @type {number} */ (frame.execution_count),
      status: /** @type {'ok' | 'error'} */ (frame.status === 'ok' ? 'ok' : 'error'), outputs: frame.outputs }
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
export function kernelProgress(/** @type {KernelProc | null | undefined} */ proc, /** @type {string} */ requestId) {
  if (!proc || !record(proc)) return []
  /** @type {KernelEvent[]} */
  const out = []
  for (const frame of parseKernelFrames(proc.stdout ?? proc.stdoutDelta)) {
    if (frame.type !== 'progress' || frame.id !== requestId) continue
    if (['fetch', 'fetched', 'failed'].includes(/** @type {string} */ (frame.event)) && typeof frame.url === 'string') {
      const { event, url, status, bytes, error } = frame
      out.push({
        event: /** @type {'fetch' | 'fetched' | 'failed'} */ (event), url,
        ...(Number.isSafeInteger(status) && { status: /** @type {number} */ (status) }),
        ...(Number.isSafeInteger(bytes) && /** @type {number} */ (bytes) >= 0 && { bytes }),
        ...(typeof error === 'string' && { error }),
      })
    } else if (frame.event === 'stream' && (frame.name === 'stdout' || frame.name === 'stderr') && typeof frame.text === 'string' && frame.text.length > 0) {
      out.push({ event: 'stream', name: frame.name, text: frame.text })
    }
  }
  return out
}

/** Coalesce incremental stream progress events into nbformat-like `{ name, text }` chunks. */
function coalesceStreams(/** @type {readonly KernelEvent[]} */ events) {
  /** @type {KernelStream[]} */
  const streams = []
  for (const event of events) {
    if (event.event !== 'stream') continue
    const last = streams.at(-1)
    if (last && last.name === event.name) last.text += event.text
    else streams.push({ name: event.name, text: event.text })
  }
  return streams
}

/** A summary of a cell's fetches and live stream output, in order. */
/** @returns {KernelFetches} */
export function summarizeProgress(/** @type {readonly KernelEvent[]} */ events) {
  const fetched = events.filter(event => event.event === 'fetched')
  const fetchEvents = events.filter(event => event.event !== 'stream')
  const streams = coalesceStreams(events)
  const name = (/** @type {unknown} */ url) => decodeURIComponent(String(url).split(/[?#]/u)[0].split('/').filter(Boolean).at(-1) ?? /** @type {string} */ (url))
  return {
    requests: fetchEvents.filter(event => event.event === 'fetch').length,
    wheels: fetched.filter(event => /\.whl$/u.test(name(event.url))).map(event => ({ file: name(event.url), bytes: event.bytes ?? 0 })),
    bytes: fetched.reduce((sum, event) => sum + (event.bytes ?? 0), 0),
    waiting: fetchEvents.at(-1)?.event === 'fetch' ? name(fetchEvents.at(-1)?.url) : null,
    failed: fetchEvents.filter(event => event.event === 'failed').map(event => ({ file: name(event.url), error: event.error ?? '' })),
    ...(streams.length > 0 && { streams }),
  }
}

/**
 * @typedef {object} KernelLiveStatus
 * @property {string} state
 * @property {string | null} pid
 * @property {number | null} step
 * @property {CasRef | null} checkpointRoot
 * @property {number | null} incarnation
 * @property {string | null} ownerKey
 * @property {boolean} canContinue
 * @property {boolean} waitingForOtherOwner
 * @property {string | null} waiting the file another owner's device is fetching
 * @property {KernelStream[]} [streams] what the running cell wrote so far, per stream (only while it runs)
 * @property {string} [activeCell] the cell that wrote them
 */
/**
 * Zero-execution live status of a shared kernel process, folded purely from `proc`.
 * Tells peers whether the kernel is idle, paused mid-computation (`canContinue: true`, any peer
 * with `compute` permission can step it forward), waiting on child pipes, or waiting on another
 * owner's browser for an HTTP receipt (`waitingForOtherOwner: true`, so an offline-owner peer can
 * fork onto a kernel they own).
 * @returns {KernelLiveStatus}
 */
export function kernelLiveStatus(/** @type {KernelProc | null | undefined} */ proc, /** @type {{ deviceKey?: string | null, pid?: string }} */ { deviceKey = null, pid = proc?.pid } = {}) {
  if (!proc || !record(proc)) {
    return { state: 'missing', pid: typeof pid === 'string' ? pid : null, step: null, checkpointRoot: null,
      incarnation: null, ownerKey: null, canContinue: false, waitingForOtherOwner: false, waiting: null }
  }
  const basis = kernelBasis(proc, typeof pid === 'string' ? pid : proc.pid)
  const live = processLiveStatus(proc, { deviceKey })
  const ownerKey = live.owner
  const isEnded = live.state === 'exited' || live.state === 'killed'
  const isHttp = live.state === 'waiting-http'
  const isPipe = live.state === 'waiting-pipe'
  const isYielded = live.cooperative
  const state = isEnded ? 'ended' : isHttp ? 'waiting_http' : isPipe ? 'waiting_pipe' : isYielded ? 'yielded' : 'idle'
  const waitingForOtherOwner = live.waitingForOtherOwner
  let waiting = null
  const frames = parseKernelFrames(proc.stdout ?? proc.stdoutDelta)
  if (isHttp) {
    const lastFetch = frames
      .findLast(frame => frame.type === 'progress' && frame.event === 'fetch' && typeof frame.url === 'string')
    if (lastFetch) {
      waiting = decodeURIComponent(String(lastFetch.url).split(/[?#]/u)[0].split('/').filter(Boolean).at(-1) ?? /** @type {string} */ (lastFetch.url))
    }
  }
  /** @type {KernelStream[]} */
  let liveStreams = []
  /** @type {string | null} */
  let activeCell = null
  if (isYielded || isHttp || isPipe) {
    let lastTerminal = -1
    for (let i = frames.length - 1; i >= 0; i--) {
      if (frames[i].type === 'ready' || frames[i].type === 'execute_reply' || frames[i].type === 'refused') {
        lastTerminal = i
        break
      }
    }
    const tail = frames.slice(lastTerminal + 1).filter(f => f.type === 'progress' && f.event === 'stream' &&
      (f.name === 'stdout' || f.name === 'stderr') && typeof f.text === 'string' && f.text.length > 0)
    if (tail.length > 0) {
      const cell = tail.at(-1)?.cell
      activeCell = typeof cell === 'string' ? cell : null
      liveStreams = coalesceStreams(/** @type {KernelEvent[]} */ (tail)) // filtered to stream events above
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

/**
 * The kernel as it was at `atMs`: the last retained step at or before that time that ended
 * between cells (the last frame it wrote is a reply or the ready frame), as a state a fork can name. Null
 * when the process kept no such step that early. Returns `{ pid, incarnation, step,
 * checkpointRoot, timeMs }`.
 */
export function kernelPointAt(/** @type {KernelProc | null | undefined} */ proc, /** @type {number} */ atMs, /** @type {string} */ pid = /** @type {string} */ (proc?.pid)) {
  if (!proc || !record(proc) || !Array.isArray(proc.stepHistory) || !Number.isFinite(atMs)) return null
  /** @type {KernelState & { step: number, timeMs: number } | null} */
  let point = null
  for (const entry of proc.stepHistory) {
    if (!record(entry) || !Number.isSafeInteger(entry.step) || !Number.isFinite(entry.timeMs) || /** @type {number} */ (entry.timeMs) > atMs) continue
    if (!CHECKPOINT.test(entry.checkpointRoot ?? '')) continue
    // A step's output is the process output so far: it ended between cells when the last thing
    // the kernel wrote is a reply (or its ready frame), not a request it waits on.
    const last = parseKernelFrames(entry.stdout).at(-1)
    const between = last?.type === 'ready' || last?.type === 'execute_reply' || last?.type === 'refused'
    if (between && (!point || entry.step > point.step)) {
      point = { pid, incarnation: proc.incarnation ?? null, step: entry.step, checkpointRoot: /** @type {CasRef} */ (entry.checkpointRoot),
        timeMs: /** @type {number} */ (entry.timeMs) }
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
/**
 * @typedef {object} KernelDecision
 * @property {'spawn' | 'fork' | 'run' | 'stale'} decision
 * @property {KernelState} [basis] with `run` and `stale`: the current state
 * @property {KernelName} [from] with `fork`
 * @property {string} [reason]
 * @property {boolean} [requeued]
 */
/**
 * @param {{ named?: KernelName | null, head?: KernelState | null, window?: string, intent?: string }} run
 * @returns {KernelDecision}
 */
export function decideKernelRun({ named = null, head = null, window, intent = 'run' }) {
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
export function kernelPid(/** @type {string} */ window, /** @type {string} */ suffix) {
  const base = String(window).replace(/[^A-Za-z0-9._-]/gu, '').slice(0, 40) || 'nb'
  const pid = `nb-${base}-${String(suffix).replace(/[^A-Za-z0-9]/gu, '').slice(0, 12)}`
  if (!PID.test(pid)) throw refusal('invalid_pid', 'Invalid kernel process id.')
  return pid
}

const kernelPermissions = { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' }
const procUpdate = (/** @type {string} */ topic, /** @type {string} */ command, /** @type {Record<string, unknown>} */ args) =>
  /** @type {KernelUpdate} */ ({ topic, command, input: { command, arguments: args } })

/** The `procs` updates for the three kernel operations. */
export const kernelUpdates = {
  spawn(/** @type {{ topic?: string, pid: string, descriptorRef?: CasRef | null, cellFuel?: number, quantumFuel?: number, env?: Record<string, string>, cwd?: string, permissions?: object }} */ { topic = 'procs', pid, descriptorRef, cellFuel = KERNEL_BUDGET.cellFuel, quantumFuel = cellFuel, env = {}, cwd = '/mnt',
    permissions = { ...kernelPermissions } }) {
    if (!PID.test(pid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
    if (typeof descriptorRef !== 'string' || !descriptorRef.startsWith('cas:sha256-'))
      throw refusal('no_program', 'This Desktop has no CPython kernel program.')
    return [procUpdate(topic, 'spawn', {
      pid, descriptorRef, lifecycle: 'resident', entry: '_start', wasi: true,
      args: [...KERNEL_ARGS], argv: [...KERNEL_ARGS], env: { ...pythonEnv(), PYTHONUNBUFFERED: '1', ...env }, cwd,
      // A raw terminal: an empty read waits for the next request instead of ending input, and
      // requests are neither echoed nor edited.
      tty: { cols: 80, rows: 24, raw: true },
      halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: cellFuel, quantumFuel },
      permissions, runFirstQuantum: true,
    })]
  },
  execute(/** @type {{ topic?: string, pid: string, line: string }} */ { topic = 'procs', pid, line }) {
    return [procUpdate(topic, 'deliver', { pid, kind: 'stdin', data: line, step: true })]
  },
  step(/** @type {{ topic?: string, pid: string }} */ { topic = 'procs', pid }) {
    return [procUpdate(topic, 'step', { pid })]
  },
  fork(/** @type {{ topic?: string, from: KernelState, childPid: string }} */ { topic = 'procs', from, childPid }) {
    if (!PID.test(childPid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
    /** @type {Record<string, unknown>} */
    const args = { pid: from.pid, childPid }
    if (Number.isSafeInteger(from.step)) args.fromStep = from.step
    if (CHECKPOINT.test(from.checkpointRoot ?? '')) args.fromCheckpointRoot = from.checkpointRoot
    return [procUpdate(topic, 'fork', args)]
  },
  /** Atomic single-fact O(1) fork + optional permissions + initial cell delivery & step. */
  forkAndExecute(/** @type {{ topic?: string, from: KernelState, childPid: string, permissions?: object | null, line: string }} */ { topic = 'procs', from, childPid, permissions = null, line }) {
    const updates = kernelUpdates.fork({ topic, from, childPid })
    if (record(permissions)) updates.push(procUpdate(topic, 'setPermissions', { pid: childPid, permissions }))
    updates.push(procUpdate(topic, 'deliver', { pid: childPid, kind: 'stdin', data: line, step: true }))
    return updates
  },
  // End a kernel for good: SIGKILL makes the process `killed`, and it runs no more cells.
  end(/** @type {{ topic?: string, pid: string }} */ { topic = 'procs', pid }) {
    if (!PID.test(pid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
    return [procUpdate(topic, 'signal', { pid, signal: 'SIGKILL' })]
  },
}

/**
 * @typedef {object} KernelRun What `execute` answers (the fields a path does not produce are absent).
 * @property {string} decision `spawn`, `run` or `fork`
 * @property {boolean} requeued
 * @property {KernelName} kernel the kernel to name for the next cell
 * @property {KernelReply | null} reply the cell's reply (nbformat outputs); null when the run yielded after its first quantum
 * @property {boolean} [yielded] true when the run stopped after its first quantum (`yieldAfterFirst`)
 * @property {string} [requestId] the request to hand to `continueRun` when the run yielded
 * @property {number} [steps] the quanta a multi-quantum run took
 * @property {KernelFetches} [fetches] the requests the cell made, and what they brought
 */
/**
 * @typedef {object} CreateKernelSessionOptions
 * @property {KernelTransport} transport
 * @property {string} window
 * @property {CasRef | null} [descriptorRef]
 * @property {string} [topic]
 * @property {number} [cellFuel]
 * @property {number} [quantumFuel]
 * @property {Record<string, string>} [env]
 * @property {object} [permissions]
 * @property {string | null} [templatePid]
 * @property {boolean | 'auto' | 'always' | 'never' | null} [useTemplate]
 * @property {boolean} [autoSeedTemplate]
 * @property {() => string} [newId]
 */
/**
 * A notebook window's kernel. `transport` applies updates to the process tree:
 *   get(pid) -> proc | null
 *   apply(updates, { check(procs) }) -> procs after the operation
 * `check` sees the projected processes before anything is committed; when it
 * throws, the transport commits nothing. Nor does it once `signal` aborts. The Desktop's transport simulates
 * first, then submits the planned operation with its read assumptions.
 */
export function createKernelSession(/** @type {CreateKernelSessionOptions} */ { transport, window, descriptorRef, topic = 'procs', cellFuel = KERNEL_BUDGET.cellFuel,
  quantumFuel = cellFuel, env = {}, permissions, templatePid = null, useTemplate = null, autoSeedTemplate = false, newId = () => globalThis.crypto.randomUUID() }) {
  const pidFor = () => kernelPid(window, newId())
  const resolveTemplatePid = () => {
    if (useTemplate === 'never' || useTemplate === false) return null
    if (typeof templatePid === 'string' && templatePid) return templatePid
    if ((useTemplate === 'auto' || useTemplate === 'always' || useTemplate === true) &&
        typeof descriptorRef === 'string' && descriptorRef.startsWith('cas:sha256-')) {
      return templatePidFor({
        program: 'python-kernel',
        descriptorRef,
        argv: KERNEL_ARGS,
        env: { ...pythonEnv(), PYTHONUNBUFFERED: '1', ...env },
        cwd: '/mnt',
        tty: { cols: 80, rows: 24, raw: true },
      })
    }
    return null
  }
  const isCleanKernelTpl = (/** @type {KernelProc | null | undefined} */ proc) => isCleanTemplateProcess(proc, {
    descriptorRef,
    readyCheck: (/** @type {KernelProc} */ p) => isCleanKernelTemplate(p, descriptorRef),
    profile: kernelTemplateProfile(env),
  })

  /** @param {string} pid @param {KernelUpdate[]} updates @param {AbortSignal | null} [signal] */
  async function start(pid, updates, signal = null) {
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

  /**
   * Ensure a clean pre-booted `ready` template kernel exists at `pid` so new notebooks can O(1)
   * CoW-fork from its checkpoint instead of booting CPython from `_start`.
   */
  async function warmTemplate(pid = resolveTemplatePid() || KERNEL_TEMPLATE_PID, /** @type {AbortSignal | null} */ signal = null) {
    if (!PID.test(pid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
    const existing = await transport.get(pid)
    if (isCleanKernelTpl(existing)) {
      const ready = kernelReady(existing)
      return { ...kernelBasis(existing, pid), ...ready, count: 0, reused: true }
    }
    if (existing) {
      throw refusal('template_dirty', 'The template process already exists and is not a clean ready kernel for this program.')
    }
    const tplPermissions = normalizeTemplatePermissions({ ...permissions, deliver: 'admins', signal: 'admins' })
    const proc = await start(pid, kernelUpdates.spawn({ topic, pid, descriptorRef, cellFuel, quantumFuel, env, ...(tplPermissions && { permissions: tplPermissions }) }), signal)
    const ready = kernelReady(proc)
    if (!ready) throw refusal('start', 'The kernel did not start. ' + String(proc?.stderr ?? '').trim().split('\n').at(-1))
    return { ...kernelBasis(proc, pid), ...ready, count: 0, reused: false }
  }

  /**
   * Start a kernel (forked off the shared template when there is a clean one, else cold) and name it.
   * @param {AbortSignal | null} [signal]
   * @returns {Promise<KernelName & { count: number }>}
   */
  async function spawn(signal = null) {
    if (signal?.aborted) throw interrupted()
    const activeTplPid = resolveTemplatePid()
    if (typeof activeTplPid === 'string' && activeTplPid) {
      let tpl = await transport.get(activeTplPid)
      if (!tpl && autoSeedTemplate) {
        try {
          await warmTemplate(activeTplPid, signal)
          tpl = await transport.get(activeTplPid)
        } catch (error) {
          // Only an administrator boots a shared template: anyone else starts a kernel cold.
          if (/** @type {KernelError | null} */ (error)?.reason !== 'proc:template_admin_required') throw error
        }
      }
      if (isCleanKernelTpl(tpl)) {
        const ready = kernelReady(tpl)
        const forked = await fork({ ...basisOf(tpl, activeTplPid), ...ready, count: 0 }, true, signal)
        if (forked) return {
          ...forked,
          forkedFromTemplate: true,
          templatePid: activeTplPid,
          reseed: deterministicForkSeed(forked.pid, forked.checkpointRoot ?? ''),
        }
      }
    }
    const pid = pidFor()
    const proc = await start(pid, kernelUpdates.spawn({ topic, pid, descriptorRef, cellFuel, quantumFuel, env, ...(permissions && { permissions }) }), signal)
    const ready = kernelReady(proc)
    if (!ready) throw refusal('start', 'The kernel did not start. ' + String(proc?.stderr ?? '').trim().split('\n').at(-1))
    return { ...basisOf(proc, pid), window, ...ready, count: 0 }
  }

  /**
   * @param {KernelName} from
   * @param {boolean} [fromTemplate]
   * @param {AbortSignal | null} [signal]
   * @returns {Promise<KernelName & { count: number } | null>} null only when a template refused the fork
   */
  async function fork(from, fromTemplate = false, signal = null) {
    if (signal?.aborted) throw interrupted()
    const childPid = pidFor()
    const updates = kernelUpdates.fork({ topic, from, childPid })
    // A fork inherits its parent's permissions. Personalize the new kernel
    // in the same fact, leaving the shared ready checkpoint untouched.
    if (fromTemplate) updates.push(procUpdate(topic, 'setPermissions', {
      pid: childPid, permissions: { ...kernelPermissions, ...permissions },
    }))
    let procs
    try {
      procs = await transport.apply(updates, { check: () => {}, signal })
    } catch (error) {
      // Only a definitive refusal of this atomic fork permits another launch.
      // Reads and steps below may fail after the child has already committed.
      const failure = /** @type {KernelError | null | undefined} */ (error)
      const reason = failure?.reason ?? failure?.code
      if (fromTemplate && failure?.code === 'kernel:refused' && ['proc:fork_denied', 'proc:compute_denied', 'proc:not_found', 'proc:unknown_pid', 'proc:unknown_checkpoint'].includes(/** @type {string} */ (reason))) return null
      throw error
    }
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
  async function end(/** @type {string} */ pid) {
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
  async function stepOnce(/** @type {string} */ pid, /** @type {{ signal?: AbortSignal | null, [observedCheckpoint]?: KernelProc | null }} */ { signal = null, [observedCheckpoint]: observed } = {}) {
    if (!PID.test(pid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
    if (signal?.aborted) throw interrupted()
    const current = observed ?? await transport.get(pid)
    if (!current) throw refusal('missing', 'The kernel process is gone.')
    if (current.status !== 'yielded') {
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
  async function continueRun(/** @type {{ pid: string, requestId?: string, [observedCheckpoint]?: KernelProc | null, cell?: string, maxQuanta?: number, signal?: AbortSignal | null, onProgress?: OnKernelProgress | null }} */ { pid, requestId, [observedCheckpoint]: observed, cell = '', maxQuanta = 16, signal = null, onProgress = null }) {
    if (!PID.test(pid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
    if (!Number.isSafeInteger(maxQuanta) || maxQuanta < 1) throw refusal('invalid_budget', 'maxQuanta must be a positive integer.')
    let proc = observed ?? await transport.get(pid)
    if (!proc) throw refusal('missing', 'The kernel process is gone.')
    let steps = 0
    while (proc?.status === 'yielded' && steps < maxQuanta) {
      if (signal && signal.aborted) throw interrupted()
      if (kernelPending(proc)) {
        if (typeof transport.settled !== 'function') throw refusal('http', 'This cell waits for an HTTP response or for its processes, and this notebook cannot wait for them.')
        proc = await transport.settled(pid, { signal, fromStep: proc?.step ?? null })
        break
      }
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
        if (kernelMoved(/** @type {KernelError} */ (error))) {
          const next = await transport.get(pid)
          // Refused as stale, yet this device still sees the state it stepped: a later run looks again.
          if (sameKernelState(kernelBasis(next, pid), kernelBasis(proc, pid))) throw error
          proc = next
          continue
        }
        throw error
      }
    }
    if (kernelPending(proc)) {
      if (typeof transport.settled !== 'function') throw refusal('http', 'This cell waits for an HTTP response or for its processes, and this notebook cannot wait for them.')
      proc = await transport.settled(pid, { signal, fromStep: proc?.step ?? null })
    }
    /** @type {KernelReply | null} */
    let reply = null
    if (waitingForInput(proc) && requestId) {
      try {
        reply = kernelReply(proc, requestId, { cellFuel: cellFuel * maxQuanta, cell })
      } catch (error) {
        if (/** @type {KernelError | null} */ (error)?.code === 'kernel:no_reply') {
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
   * @returns {Promise<KernelRun>}
   */
  async function execute(/** @type {{ named?: KernelName | null, cell: string, source: string, intent?: string, requestId?: string, signal?: AbortSignal | null, onProgress?: OnKernelProgress | null, maxQuanta?: number, yieldAfterFirst?: boolean, stream?: boolean }} */ { named = null, cell, source, intent = 'run', requestId = newId(), signal = null, onProgress = null, maxQuanta = 1, yieldAfterFirst = false, stream = maxQuanta > 1 } = /** @type {{ cell: string, source: string }} */ ({})) {
    if (!Number.isSafeInteger(maxQuanta) || maxQuanta < 1) throw refusal('invalid_budget', 'maxQuanta must be a positive integer.')
    const line = encodeKernelRequest({ id: requestId, cell, source, stream: Boolean(stream) })
    const head = named?.pid ? await transport.get(named.pid) : null
    const live = head && head.status !== 'exited' && head.status !== 'killed' ? kernelBasis(head, named?.pid) : null
    const choice = decideKernelRun({ named, head: live, window, intent })
    if (choice.decision === 'stale') throw refusal('stale', choice.reason, { head: live })
    let basis = /** @type {KernelState} */ (choice.basis) // every other decision sets it below
    let kernel = /** @type {KernelName} */ (named) // as does this
    /** @type {KernelReply | typeof HTTP_PENDING | typeof YIELDED_PENDING | null | undefined} */
    let previewed
    /** @type {KernelProcs | null | undefined} */
    let procs = null
    const checkProjected = (/** @type {string} */ pid) => (/** @type {KernelProcs | null | undefined} */ projected) => {
      const proc = projected?.[pid]
      if (maxQuanta > 1 && proc?.status === 'yielded') previewed = YIELDED_PENDING
      else {
        try {
          previewed = kernelPending(proc) ? HTTP_PENDING : kernelReply(proc, requestId, { cellFuel, cell })
        } catch (error) {
          // A preview stores no blob: a long reply is read once the run is written.
          if (/** @type {KernelError} */ (error).code !== 'kernel:long_reply') throw error
          previewed = null
        }
      }
    }
    const isTemplateForkRefusal = (/** @type {KernelError | null | undefined} */ error) => {
      if (typeof error?.templateForkRefused === 'boolean') return error.templateForkRefused
      const reason = error?.reason ?? error?.code
      return error?.code === 'kernel:refused' &&
        ['proc:fork_denied', 'proc:not_found', 'proc:unknown_pid', 'proc:unknown_checkpoint'].includes(/** @type {string} */ (reason))
    }

    if (choice.decision === 'spawn') {
      // Fast path: when a clean pre-booted template exists, fork + personalize permissions +
      // deliver & execute the first cell in ONE atomic fact (eliminating 1 full RTT + intermediate
      // checkpoint). Falls back cleanly to cold spawn if the template fork itself is refused.
      const activeTplPid = resolveTemplatePid()
      if (typeof activeTplPid === 'string' && activeTplPid) {
        let tpl = await transport.get(activeTplPid)
        if (!tpl && autoSeedTemplate) {
          try {
            await warmTemplate(activeTplPid, signal)
            tpl = await transport.get(activeTplPid)
          } catch (error) {
            if (/** @type {KernelError | null} */ (error)?.reason !== 'proc:template_admin_required') throw error
          }
        }
        if (isCleanKernelTpl(tpl)) {
          if (signal?.aborted) throw interrupted()
          const ready = kernelReady(tpl)
          const tplBasis = basisOf(tpl, activeTplPid)
          const childPid = pidFor()
          const reseed = deterministicForkSeed(childPid, tplBasis.checkpointRoot ?? '')
          const wireLine = encodeKernelRequest({ id: requestId, cell, source, stream: Boolean(stream), reseed })
          try {
            procs = await transport.apply(
              kernelUpdates.forkAndExecute({
                topic,
                from: tplBasis,
                childPid,
                permissions: { ...kernelPermissions, ...permissions },
                line: wireLine,
              }),
              { signal, check: checkProjected(childPid) },
            )
            basis = { pid: childPid, incarnation: tplBasis.incarnation, step: tplBasis.step, checkpointRoot: tplBasis.checkpointRoot }
            kernel = {
              ...basis, window, ...ready, count: 0,
              forkedFrom: { pid: activeTplPid, step: tplBasis.step },
              forkedFromTemplate: true,
              templatePid: activeTplPid,
            }
          } catch (error) {
            if (!isTemplateForkRefusal(/** @type {KernelError} */ (error))) throw error
            previewed = undefined
            procs = null
          }
        }
      }
      if (!procs) {
        // Cold spawn (skipping template re-check since we already attempted it above)
        if (signal?.aborted) throw interrupted()
        const pid = pidFor()
        const proc = await start(pid, kernelUpdates.spawn({ topic, pid, descriptorRef, cellFuel, quantumFuel, env, ...(permissions && { permissions }) }), signal)
        const ready = kernelReady(proc)
        if (!ready) throw refusal('start', 'The kernel did not start. ' + String(proc?.stderr ?? '').trim().split('\n').at(-1))
        kernel = basis = /** @type {KernelName} */ ({ ...basisOf(proc, pid), window, ...ready, count: 0 })
      }
    } else if (choice.decision === 'fork') {
      const from = /** @type {KernelName} */ (choice.from)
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
        kernel = basis = /** @type {KernelName} */ (await fork(from, false, signal)) // null only for a template
      }
    }
    if (!procs) {
      const reseed = typeof kernel?.reseed === 'string' ? kernel.reseed : null
      const wireLine = reseed ? encodeKernelRequest({ id: requestId, cell, source, stream: Boolean(stream), reseed }) : line
      if (reseed && kernel) {
        const { reseed: _consumed, ...rest } = kernel
        kernel = rest
      }
      procs = await transport.apply(kernelUpdates.execute({ topic, pid: basis.pid, line: wireLine }), {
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
    /** @type {KernelEvent[]} */
    let events = []
    const heard = (/** @type {KernelProc | null | undefined} */ proc) => {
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
    /** @type {KernelReply} */
    let reply
    try { reply = kernelReply(after, requestId, { cellFuel, cell }) } catch (error) {
      if (!previewed || previewed === HTTP_PENDING || previewed === YIELDED_PENDING) throw error
      reply = /** @type {KernelReply} */ (previewed) // not one of the pending marks
    }
    return {
      decision: choice.decision, requeued: !!choice.requeued,
      kernel: { ...kernel, ...kernelBasis(after, basis.pid), window, count: reply.executionCount },
      reply,
      ...(events.length > 0 && { fetches: summarizeProgress(events) }),
    }
  }

  return { execute, spawn, fork, end, stepOnce, continueRun, warmTemplate }
}

/**
 * A transport over a Chronolog application session (Node or browser):
 * `simulate(submission)` previews the operation when available, so a cell
 * that exceeds its budget is refused before anything is signed. Without it
 * the run commits first; a refused cell then leaves the kernel past the state
 * the document names, and the next run is stale until the user restores it.
 */
/**
 * @param {OsApp & { subscribe?: import('./shapes.mjs').LogBranch['subscribe'] }} app a session, or a fork's branch
 * @param {object} [options]
 * @param {string} [options.topic]
 * @param {string} [options.domain]
 * @param {boolean} [options.attest]
 * @param {((input: { updates: KernelUpdate[], signal?: AbortSignal }) => unknown) | null} [options.simulate]
 * @param {string} [options.drive]
 * @returns {KernelTransport}
 */
export function procTreeKernelTransport(app, { topic = 'procs', domain = 'os', attest = true, simulate = null, drive = 'vfs' } = {}) {
  /** @type {{ ref: string, text: string } | null} */
  let printed = null
  /**
   * `proc` with all its last write printed, where its record holds only the end (`stdoutDeltaRef`),
   * and then without that reference. The same `proc` where the blob is not at hand.
   * @param {KernelProc | null | undefined} proc @param {{ localOnly?: boolean }} [options]
   */
  async function whole(proc, { localOnly = false } = {}) {
    const ref = proc?.stdoutDeltaRef
    if (!proc || typeof ref !== 'string' || !app.content) return proc
    if (printed?.ref !== ref) {
      const hash = ref.slice('cas:sha256-'.length)
      const target = app.content.visibilityFor?.(domain) === 'private' ? /** @type {string} the types leave this form out */ (/** @type {unknown} */ ({ visibility: 'private', hash })) : hash
      // Unreachable is as good as absent here: the process is still read, and `kernelReply` says what is missing.
      const bytes = await app.content.get(target, { maxBytes: 4 * 1024 * 1024, ...(localOnly && { localOnly }) })
        .catch((/** @type {unknown} */ error) => console.warn('Reading what the kernel printed', error))
      if (!bytes) return proc
      printed = { ref, text: new TextDecoder().decode(bytes) }
    }
    const { stdoutDeltaRef: _ref, stdoutDeltaBytes: _bytes, ...rest } = proc
    const stdoutDelta = joinCut(proc.stdoutDelta ?? '', printed.text)
    // Of a stdout cut to less than this, this is more.
    return { ...rest, stdoutDelta, ...(proc.stdoutBytes !== undefined && (proc.stdout ?? '').length < stdoutDelta.length && { stdout: stdoutDelta }) }
  }
  const query = async (/** @type {string} */ pid) => whole(/** @type {KernelProc | null | undefined} */ (await app.query(topic, { query: 'get', arguments: { pid } })))
  /** The processes `updates` address or make. @param {KernelUpdate[]} updates */
  const touched = updates => /** @type {Set<string>} */ (new Set(updates.filter(update => update.topic === topic)
    .map(update => update.input.arguments.childPid ?? update.input.arguments.pid)))
  return {
    get: query,
    async apply(updates, { check, expected = null, signal = null }) {
      if (expected && !sameKernelState(kernelBasis(await query(expected.pid), expected.pid), expected))
        throw refusal('stale', 'The kernel moved on before this run was sent.')
      /** @type {{ operationId?: string, authorTimeMs?: number } | undefined} */
      let identity
      if (simulate) {
        const preview = /** @type {{ outcomes?: { outcome?: string, reason?: string | null }[], operationId?: string, authorTimeMs?: number,
          states?: Record<string, import('./shapes.mjs').ProcTreeState | undefined> }} */ (await simulate({ updates, ...(signal && { signal }) }))
        const outcomes = preview?.outcomes
        const deniedAt = Array.isArray(outcomes) ? outcomes.findIndex(item => item?.outcome !== 'accepted') : -1
        if (!Array.isArray(outcomes) || outcomes.length !== updates.length || deniedAt >= 0) {
          const reason = refusalReason(preview)
          throw refusal('refused', String(reason ?? 'The kernel operation was refused.'), { reason })
        }
        /** @type {KernelProcs} */
        const projected = { ...preview.states?.[topic]?.procs }
        for (const pid of touched(updates)) {
          const proc = await whole(projected[pid], { localOnly: true })
          if (proc) projected[pid] = proc
        }
        check(projected)
        // A submit with an explicit id bypasses implicit simulation matching.
        // Keep the preview identity even when applyFrom changes the update list.
        if (typeof preview.operationId === 'string') {
          identity = { operationId: preview.operationId }
          if (Number.isSafeInteger(preview.authorTimeMs)) identity.authorTimeMs = submitAuthorTime(app, domain, /** @type {number} */ (preview.authorTimeMs))
        }
        const tree = preview.states?.[topic]
        if (tree?.driveOutput?.commands?.length) {
          const target = tree.drive ?? drive
          updates = [...updates, { topic: target, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }]
        }
      }
      if (signal?.aborted) throw interrupted()
      const { op, accepted, reason } = await writeAndWatch(app).write({ domain, attest, updates, ...identity, ...(signal && { signal }) })
      if (!accepted) throw refusal('refused', String(reason ?? 'The kernel operation was refused.'), { reason })
      /** @type {KernelProcs} */
      const procs = {}
      for (const pid of touched(updates)) procs[pid] = /** @type {KernelProc} */ (await observeOperation(op, 'readback', () => query(pid)))
      if (!simulate) check(procs)
      return procs
    },
    /** The process once it no longer waits for an HTTP receipt or its processes (kernelPending). */
    async settled(pid, { signal = null, onStep = null, fromStep = null } = {}) {
      /** @type {number | null | undefined} */
      let seen = fromStep
      for (;;) {
        // Subscribe before reading so a receipt arriving during the query
        // wakes us. Syncing here can issue its own change notification and
        // starve the gateway that is about to deliver the receipt.
        /** @type {() => void} */
        let wake = () => {}
        const changed = new Promise(resolve => { wake = () => resolve(undefined) })
        const off = writeAndWatch(app).watch(wake)
        signal?.addEventListener('abort', wake, { once: true })
        try {
          const proc = await query(pid)
          if (proc?.step !== seen) { seen = proc?.step; onStep?.(/** @type {KernelProc} */ (proc)) }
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
export const kernelActivityTopic = (/** @type {string} */ pid) => `os-nb-activity:${pid}`
export { coprocessBackupDelayMs }

/**
 * @typedef {object} CreateKernelCoprocessorOptions
 * @property {Pick<ReturnType<typeof createKernelSession>, 'stepOnce'>} session
 * @property {KernelTransport} transport
 * @property {string} pid
 * @property {string} [peerId]
 * @property {string} [by]
 * @property {import('./proc-coprocessor.mjs').ActivitySignals | null} [signals]
 * @property {number} [maxQuanta]
 * @property {number} [leaseMs]
 * @property {string} [mode]
 * @property {number} [relayHandOffMs]
 * @property {() => number} [now]
 * @property {((event: import('./proc-coprocessor.mjs').CoprocessorEvent) => void) | null} [onStatus]
 * @property {(error: unknown, operation: string) => void} [onError]
 */
/**
 * Deterministic cross-peer coprocessor for a shared notebook kernel, delegating
 * baton-lease coordination and automatic failover to upstream `createProcessCoprocessor`.
 */
export function createKernelCoprocessor(/** @type {CreateKernelCoprocessorOptions} */ {
  session,
  transport,
  pid,
  peerId = 'peer-' + globalThis.crypto.randomUUID().slice(0, 8),
  by = 'peer',
  signals = null,
  maxQuanta = 32,
  leaseMs = 2500,
  mode = 'auto',
  relayHandOffMs = 120,
  now = () => Date.now(),
  onStatus = null,
  onError = (error, operation) => console.warn(operation, error),
} = /** @type {CreateKernelCoprocessorOptions} */ ({})) {
  if (!PID.test(pid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
  return createProcessCoprocessor({
    getProc: async id => /** @type {KernelProc & { step: number } | null | undefined} */ (await transport.get(id)),
    stepProc: async (id, proc, signal) => /** @type {{ stepped: boolean, yielded: boolean, proc?: KernelProc & { step: number } | null }} */ (
      await session.stepOnce(id, { signal, [observedCheckpoint]: proc })),
    pid,
    peerId,
    by,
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

/**
 * Pre-boot the shared CPython notebook kernel template (`tpl-python-kernel-<hash>`) from an
 * owner/admin session so the very first visitor who runs a Notebook cell gets an instant O(1)
 * CoW fork instead of a cold CPython boot.
 * Idempotent: returns `{ pid, reused: true }` immediately when a clean `ready` template exists.
 * On a fork, `parent` is the session it was made from, whose bindings name the OS's Python job.
 * @returns {Promise<import('./proc-templates.mjs').WarmTemplate>}
 */
export async function ensureWarmNotebookKernel(/** @type {OsApp} */ app, /** @type {{ domain?: string, wmTopic?: string, osTopic?: string, descriptorRef?: CasRef | null, permissions?: object | null, parent?: Pick<OsApp, 'session'> | null }} */ {
  parent = null,
  domain = 'os',
  wmTopic = 'wm',
  osTopic = 'os/desktop',
  descriptorRef = null,
  permissions = null,
} = {}) {
  let resolved = typeof descriptorRef === 'string' ? descriptorRef : null
  if (resolved === null && wmTopic) {
    const wm = /** @type {{ apps?: Record<string, { descriptorRef?: CasRef } | undefined> } | null | undefined} */ (await queryOptionalTopic(app, wmTopic, null))
    resolved = wm?.apps?.['python-kernel']?.descriptorRef ?? null
  }
  if (typeof resolved !== 'string') {
    const config = /** @type {{ jobs?: import('./shapes.mjs').JobMap } | undefined} */ ((parent ?? app).session?.authority?.latest?.()?.registers?.bindings?.get(osTopic)?.config)
    const pyJob = config?.jobs?.python3
    resolved = typeof pyJob === 'string' ? pyJob : pyJob?.descriptor ?? null
  }
  if (typeof resolved !== 'string' || !resolved.startsWith('cas:sha256-')) {
    return { pid: null, skipped: 'no_kernel_program' }
  }
  const tplPid = `tpl-python-kernel-${resolved.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)}`
  const topic = processTreeTopic(tplPid)
  const tplPerms = normalizeTemplatePermissions(permissions)
  // Only a kernel an administrator booted as a template with the kernel's own argv, env and cwd is
  // reused or has its permissions reconciled; any other process at this PID is never approved.
  const isClean = (/** @type {KernelProc | null | undefined} */ proc) => isCleanTemplateProcess(proc, { descriptorRef: resolved, profile: kernelTemplateProfile(),
    readyCheck: (/** @type {KernelProc} */ p) => isCleanKernelTemplate(p, resolved) }) && proc?.lastInput == null && !proc?.inbox?.length
  const request = { query: 'get', arguments: { pid: tplPid, history: 'refs' } }
  const apply = async (/** @type {KernelUpdate[]} */ updates) => {
    const { op, accepted, rejectionCode } = await writeAndWatch(app).write(
      { domain, operationId: `kernel.prewarm.${globalThis.crypto.randomUUID()}`, attest: true, updates }, { after: 'caughtUp' })
    if (!accepted) throw new Error(String(rejectionCode ?? 'prewarm refused'))
    return /** @type {KernelProc | null | undefined} */ (await observeOperation(op, 'readback', () => app.query(topic, request)))
  }
  const existing = /** @type {KernelProc | null | undefined} */ (await queryOptionalTopic(app, topic, request))
  if (existing && isClean(existing)) {
    const needsPerms = (permissions != null || existing.permissions != null) && !sameTemplatePermissions(existing.permissions, tplPerms)
    if (needsPerms) {
      const updated = await apply([procUpdate(topic, 'setPermissions', { pid: tplPid, permissions: tplPerms })])
      const result = { pid: tplPid, step: updated?.step ?? null }
      if (!reconciledTemplate(updated, isClean, tplPerms)) return { ...result, reused: false, skipped: 'stale' }
      return { ...result, reused: true, permissionsUpdated: true }
    }
    return { pid: tplPid, step: existing.step ?? null, reused: true }
  }
  if (existing && existing.status !== 'exited' && existing.status !== 'killed') {
    return { pid: tplPid, step: existing.step ?? null, reused: false, skipped: 'dirty' }
  }
  let proc = await apply(kernelUpdates.spawn({ topic, pid: tplPid, descriptorRef: resolved, permissions: tplPerms }))
  for (let q = 1; !isClean(proc) && q < KERNEL_LIMITS.startQuanta; q++) {
    if (!proc || proc.status === 'exited' || proc.status === 'killed' || proc.status === 'waiting') break
    proc = await apply(kernelUpdates.step({ topic, pid: tplPid }))
  }
  return { pid: tplPid, step: proc?.step ?? null, reused: false, ready: isClean(proc) }
}
