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
import { observeOperation, submitOperation, queryOptionalTopic, refusalReason } from './operation.mjs'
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
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const outputTypes = new Set(['stream', 'display_data', 'execute_result', 'error'])

function refusal(code, message, extra = {}) {
  return Object.assign(new Error(message), { code: 'kernel:' + code, refused: true, ...extra })
}
/** Interrupt: the run is abandoned before it is signed; the kernel keeps its last checkpoint. */
export const interrupted = () => refusal('interrupted', 'Interrupted. The kernel keeps its state from before the cell.')

/** The request line a run delivers to the kernel's stdin. */
export function encodeKernelRequest(/** @type {{ id?: any, cell?: any, source?: any, stream?: boolean, reseed?: any }} */ { id, cell, source, stream = false, reseed = null }) {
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

function validOutput(item) {
  if (!record(item) || !outputTypes.has(item.output_type)) return false
  if (item.output_type === 'stream') return ['stdout', 'stderr'].includes(item.name) && typeof item.text === 'string'
  if (item.output_type === 'error')
    return typeof item.ename === 'string' && typeof item.evalue === 'string' &&
      Array.isArray(item.traceback) && item.traceback.every(line => typeof line === 'string')
  if (!record(item.data) || !record(item.metadata ?? {})) return false
  if (item.output_type === 'execute_result' && !Number.isSafeInteger(item.execution_count)) return false
  return Object.entries(item.data).every(([mime, value]) => /^[a-z]+\/[a-z0-9.+-]+$/u.test(mime) &&
    (mime === 'application/json' || typeof value === 'string'))
}

/** Every reply frame in a stretch of kernel stdout, in order. Other text is ignored. */
export function parseKernelFrames(text) {
  const frames = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line.startsWith(MARK)) continue
    let frame
    try { frame = JSON.parse(line.slice(MARK.length)) } catch { continue }
    if (record(frame) && typeof frame.type === 'string') frames.push(frame)
  }
  return frames
}

/** The kernel state a run names and a document records. */
export function kernelBasis(proc, pid = proc?.pid) {
  if (!record(proc) || typeof pid !== 'string') return null
  return {
    pid,
    incarnation: proc.incarnation ?? null,
    step: Number.isSafeInteger(proc.step) ? proc.step : null,
    checkpointRoot: typeof proc.checkpointRoot === 'string' ? proc.checkpointRoot : null,
  }
}

/** The basis of a process the caller has read as a record and names by a string pid. */
const basisOf = (proc, pid) => /** @type {NonNullable<ReturnType<typeof kernelBasis>>} */ (kernelBasis(proc, pid))

export const sameKernelState = (a, b) => !!a && !!b && a.pid === b.pid &&
  a.step === b.step && a.checkpointRoot === b.checkpointRoot && (a.incarnation ?? null) === (b.incarnation ?? null)

const waitingForInput = proc => proc?.status === 'waiting' && ['stdin', 'input'].includes(proc.waitReason)
/** A cell that fetches (`%pip install` from PyPI) waits for its owner's HTTP receipt mid-cell. */
export const waitingForHttp = proc => proc?.status === 'waiting' && String(proc.waitReason ?? '').startsWith('http:')
/** Whether the process's last step used its whole quantum: for a kernel, the cell's budget. */
const spentQuantum = proc => {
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
export const kernelPending = proc => waitingForHttp(proc) || (proc?.status === 'yielded' && !spentQuantum(proc)) ||
  (proc?.status === 'waiting' && proc.waitReason === 'pipe')
const HTTP_PENDING = Object.freeze({ pending: 'http' })
const YIELDED_PENDING = Object.freeze({ pending: 'yielded' })

/** Whether the kernel finished starting: it printed its ready frame and waits for a cell. */
export function kernelReady(proc) {
  if (!waitingForInput(proc)) return null
  const ready = parseKernelFrames(proc.stdout ?? proc.stdoutDelta).find(frame => frame.type === 'ready')
  return ready ? { implementation: String(ready.implementation ?? 'python'), python: String(ready.python ?? '') } : null
}

/**
 * Whether `proc` is a clean pre-booted kernel template eligible for O(1) CoW forking:
 * waiting for input at its initial `ready` frame, matching `descriptorRef`, and never having
 * executed or refused any user cell.
 */
/** @param {any} proc @param {string | null} [descriptorRef] */
export function isCleanKernelTemplate(proc, descriptorRef = null) {
  if (!record(proc) || !waitingForInput(proc)) return false
  if (typeof descriptorRef === 'string' && typeof proc.descriptorRef === 'string' && proc.descriptorRef !== descriptorRef) return false
  const frames = parseKernelFrames(proc.stdout ?? proc.stdoutDelta)
  if (frames.length === 0 || frames.at(-1)?.type !== 'ready') return false
  return !frames.some(frame => frame.type === 'execute_reply' || frame.type === 'refused')
}

/** The argv, env and cwd a kernel spawned by `kernelUpdates.spawn` with `env` starts with. */
export function kernelTemplateProfile(env = {}) {
  const { argv, env: bootEnv, cwd } = kernelUpdates.spawn({ pid: KERNEL_TEMPLATE_PID, descriptorRef: 'cas:sha256-', env })[0].input.arguments
  return { argv, env: bootEnv, cwd }
}

/**
 * Read the result of one run from the process state after its step. A run
 * that did not finish within its budget, ended the process or produced no
 * reply is refused; its operation must not be committed.
 */
export function kernelReply(proc, requestId, /** @type {{ cellFuel?: number, cell?: string }} */ { cellFuel = KERNEL_BUDGET.cellFuel, cell = '' } = {}) {
  const which = cell ? 'This cell' : 'The cell'
  if (!record(proc)) throw refusal('missing', 'The kernel process is gone.')
  if (proc.status === 'exited' || proc.status === 'killed')
    throw refusal('exited', `${which} ended the kernel process (exit code ${proc.exitCode ?? 'unknown'}). The kernel keeps its state from before the cell.`)
  if (!waitingForInput(proc))
    throw refusal('budget', `${which} did not finish within its budget of ${cellFuel.toLocaleString('en-US')} fuel. The kernel keeps its state from before the cell.`)
  const frame = parseKernelFrames(proc.stdoutDelta).findLast(item => item.id === requestId && item.type !== 'progress')
  if (!frame) throw refusal('no_reply', 'The kernel did not answer. Its stdout may be full; restart the kernel.')
  if (frame.type === 'refused') throw refusal('kernel_refused', String(frame.message ?? 'The kernel refused the request.'))
  if (frame.type !== 'execute_reply' || !['ok', 'error'].includes(frame.status) ||
      !Number.isSafeInteger(frame.execution_count) || !Array.isArray(frame.outputs) || !frame.outputs.every(validOutput))
    throw refusal('invalid_reply', 'The kernel sent an invalid reply.')
  return {
    status: frame.status,
    executionCount: frame.execution_count,
    outputs: frame.outputs,
    ...(frame.clipped ? { clipped: true } : {}),
    ...(frame.ename ? { ename: frame.ename, evalue: String(frame.evalue ?? '') } : {}),
  }
}

/**
 * What a notebook window shows of a kernel it has not run or loaded: each cell's latest reply, as
 * the kernel recorded it in its output. The output is part of the process state every replica
 * folds from the signed facts, so a visitor sees who ran what without the kernel's program, its
 * checkpoint or its memory. Returns `{ cells: { [cell]: { requestId, executionCount, status,
 * outputs } }, runs }`, `runs` being the replies in order.
 */
export function kernelOutputs(proc) {
  const cells = {}
  const runs = []
  for (const frame of parseKernelFrames(record(proc) ? proc.stdout : '')) {
    if (frame.type !== 'execute_reply' || !CELL.test(frame.cell ?? '') || !Array.isArray(frame.outputs) ||
        !Number.isSafeInteger(frame.execution_count) || !frame.outputs.every(validOutput)) continue
    const run = { cell: frame.cell, requestId: String(frame.id ?? ''), executionCount: frame.execution_count,
      status: frame.status === 'ok' ? 'ok' : 'error', outputs: frame.outputs }
    runs.push(run)
    cells[frame.cell] = run
  }
  return { cells, runs }
}

/**
 * What a running cell has reported so far: pip's requests (`fetch`, then `fetched` with the
 * response's status and bytes, or `failed`), and incremental `stream` stdout/stderr chunks,
 * from the kernel's own progress frames in the process output. A cell that waits for its owner's
 * HTTP receipt has written the request it waits on.
 */
export function kernelProgress(proc, requestId) {
  if (!record(proc)) return []
  const out = []
  for (const frame of parseKernelFrames(proc.stdout ?? proc.stdoutDelta)) {
    if (frame.type !== 'progress' || frame.id !== requestId) continue
    if (['fetch', 'fetched', 'failed'].includes(frame.event) && typeof frame.url === 'string') {
      const { event, url, status, bytes, error } = frame
      out.push({
        event, url,
        ...(Number.isSafeInteger(status) && { status }),
        ...(Number.isSafeInteger(bytes) && bytes >= 0 && { bytes }),
        ...(typeof error === 'string' && { error }),
      })
    } else if (frame.event === 'stream' && (frame.name === 'stdout' || frame.name === 'stderr') && typeof frame.text === 'string' && frame.text.length > 0) {
      out.push({ event: 'stream', name: frame.name, text: frame.text })
    }
  }
  return out
}

/** Coalesce incremental stream progress events into nbformat-like `{ name, text }` chunks. */
function coalesceStreams(events) {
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
export function summarizeProgress(events) {
  const fetched = events.filter(event => event.event === 'fetched')
  const fetchEvents = events.filter(event => event.event !== 'stream')
  const streams = coalesceStreams(events)
  const name = url => decodeURIComponent(String(url).split(/[?#]/u)[0].split('/').filter(Boolean).at(-1) ?? url)
  return {
    requests: fetchEvents.filter(event => event.event === 'fetch').length,
    wheels: fetched.filter(event => /\.whl$/u.test(name(event.url))).map(event => ({ file: name(event.url), bytes: event.bytes ?? 0 })),
    bytes: fetched.reduce((sum, event) => sum + (event.bytes ?? 0), 0),
    waiting: fetchEvents.at(-1)?.event === 'fetch' ? name(fetchEvents.at(-1).url) : null,
    failed: fetchEvents.filter(event => event.event === 'failed').map(event => ({ file: name(event.url), error: event.error ?? '' })),
    ...(streams.length > 0 && { streams }),
  }
}

/**
 * @typedef {object} KernelLiveStatus
 * @property {string} state
 * @property {string | null} pid
 * @property {any} step
 * @property {any} checkpointRoot
 * @property {any} incarnation
 * @property {any} ownerKey
 * @property {boolean} canContinue
 * @property {boolean} waitingForOtherOwner
 * @property {any} waiting
 * @property {any[]} [streams] what the running cell wrote so far, per stream (only while it runs)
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
export function kernelLiveStatus(proc, /** @type {{ deviceKey?: any, pid?: any }} */ { deviceKey = null, pid = proc?.pid } = {}) {
  if (!record(proc)) {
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
      waiting = decodeURIComponent(String(lastFetch.url).split(/[?#]/u)[0].split('/').filter(Boolean).at(-1) ?? lastFetch.url)
    }
  }
  let liveStreams = []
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
      activeCell = typeof tail.at(-1)?.cell === 'string' ? tail.at(-1).cell : null
      liveStreams = coalesceStreams(tail)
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
export function kernelPointAt(proc, atMs, pid = proc?.pid) {
  if (!record(proc) || !Array.isArray(proc.stepHistory) || !Number.isFinite(atMs)) return null
  let point = null
  for (const entry of proc.stepHistory) {
    if (!record(entry) || !Number.isSafeInteger(entry.step) || !Number.isFinite(entry.timeMs) || entry.timeMs > atMs) continue
    if (!CHECKPOINT.test(entry.checkpointRoot ?? '')) continue
    // A step's output is the process output so far: it ended between cells when the last thing
    // the kernel wrote is a reply (or its ready frame), not a request it waits on.
    const last = parseKernelFrames(entry.stdout).at(-1)
    const between = last?.type === 'ready' || last?.type === 'execute_reply' || last?.type === 'refused'
    if (between && (!point || entry.step > point.step)) {
      point = { pid, incarnation: proc.incarnation ?? null, step: entry.step, checkpointRoot: entry.checkpointRoot, timeMs: entry.timeMs }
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
export function decideKernelRun(/** @type {{ named?: any, head?: any, window?: any, intent?: string }} */ { named = null, head = null, window, intent = 'run' }) {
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
export function kernelPid(window, suffix) {
  const base = String(window).replace(/[^A-Za-z0-9._-]/gu, '').slice(0, 40) || 'nb'
  const pid = `nb-${base}-${String(suffix).replace(/[^A-Za-z0-9]/gu, '').slice(0, 12)}`
  if (!PID.test(pid)) throw refusal('invalid_pid', 'Invalid kernel process id.')
  return pid
}

const kernelPermissions = { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' }
const procUpdate = (topic, command, args) => ({ topic, command, input: { command, arguments: args } })

/** The `procs` updates for the three kernel operations. */
export const kernelUpdates = {
  spawn(/** @type {{ topic?: string, pid?: any, descriptorRef?: any, cellFuel?: any, quantumFuel?: any, env?: Record<string, any>, cwd?: string, permissions?: Record<string, any> }} */ { topic = 'procs', pid, descriptorRef, cellFuel = KERNEL_BUDGET.cellFuel, quantumFuel = cellFuel, env = {}, cwd = '/mnt',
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
  execute(/** @type {{ topic?: string, pid?: any, line?: any }} */ { topic = 'procs', pid, line }) {
    return [procUpdate(topic, 'deliver', { pid, kind: 'stdin', data: line, step: true })]
  },
  step(/** @type {{ topic?: string, pid?: any }} */ { topic = 'procs', pid }) {
    return [procUpdate(topic, 'step', { pid })]
  },
  fork(/** @type {{ topic?: string, from?: any, childPid?: any }} */ { topic = 'procs', from, childPid }) {
    if (!PID.test(childPid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
    const args = { pid: from.pid, childPid }
    if (Number.isSafeInteger(from.step)) args.fromStep = from.step
    if (CHECKPOINT.test(from.checkpointRoot ?? '')) args.fromCheckpointRoot = from.checkpointRoot
    return [procUpdate(topic, 'fork', args)]
  },
  /** Atomic single-fact O(1) fork + optional permissions + initial cell delivery & step. */
  forkAndExecute(/** @type {{ topic?: string, from?: any, childPid?: any, permissions?: any, line?: any }} */ { topic = 'procs', from, childPid, permissions = null, line }) {
    const updates = kernelUpdates.fork({ topic, from, childPid })
    if (record(permissions)) updates.push(procUpdate(topic, 'setPermissions', { pid: childPid, permissions }))
    updates.push(procUpdate(topic, 'deliver', { pid: childPid, kind: 'stdin', data: line, step: true }))
    return updates
  },
  // End a kernel for good: SIGKILL makes the process `killed`, and it runs no more cells.
  end(/** @type {{ topic?: string, pid?: any }} */ { topic = 'procs', pid }) {
    if (!PID.test(pid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
    return [procUpdate(topic, 'signal', { pid, signal: 'SIGKILL' })]
  },
}

/**
 * @typedef {object} KernelRun What `execute` answers (the fields a path does not produce are absent).
 * @property {string} decision `spawn`, `run` or `fork`
 * @property {boolean} requeued
 * @property {any} kernel the kernel to name for the next cell
 * @property {any} reply the cell's reply (nbformat outputs); null when the run yielded after its first quantum
 * @property {boolean} [yielded] true when the run stopped after its first quantum (`yieldAfterFirst`)
 * @property {any} [requestId] the request to hand to `continueRun` when the run yielded
 * @property {number} [steps] the quanta a multi-quantum run took
 * @property {any} [fetches] the requests the cell made, and what they brought
 */
/**
 * @typedef {object} CreateKernelSessionOptions
 * @property {any} [transport]
 * @property {any} [window]
 * @property {any} [descriptorRef]
 * @property {string} [topic]
 * @property {any} [cellFuel]
 * @property {any} [quantumFuel]
 * @property {Record<string, any>} [env]
 * @property {any} [permissions]
 * @property {any} [templatePid]
 * @property {any} [useTemplate]
 * @property {boolean} [autoSeedTemplate]
 * @property {any} [newId]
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
  const isCleanKernelTpl = proc => isCleanTemplateProcess(proc, {
    descriptorRef,
    readyCheck: p => isCleanKernelTemplate(p, descriptorRef),
    profile: kernelTemplateProfile(env),
  })

  /** @param {string} pid @param {any[]} updates @param {AbortSignal | null} [signal] */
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
   * @returns {Promise<{ pid: string, window?: any, count: number, forkedFromTemplate?: boolean, templatePid?: string, reseed?: string, [key: string]: any }>}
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
          if (error?.reason !== 'proc:template_admin_required') throw error
        }
      }
      if (isCleanKernelTpl(tpl)) {
        const ready = kernelReady(tpl)
        const forked = await fork({ ...kernelBasis(tpl, activeTplPid), ...ready, count: 0 }, true, signal)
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

  /** @param {any} from @param {boolean} [fromTemplate] @param {AbortSignal | null} [signal] */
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
      const reason = error?.reason ?? error?.code
      if (fromTemplate && error?.code === 'kernel:refused' && ['proc:fork_denied', 'proc:compute_denied', 'proc:not_found', 'proc:unknown_pid', 'proc:unknown_checkpoint'].includes(reason)) return null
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
  async function end(pid) {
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
  async function stepOnce(pid, /** @type {{ signal?: any, [observedCheckpoint]?: any }} */ { signal = null, [observedCheckpoint]: observed } = {}) {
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
  async function continueRun(/** @type {{ pid: any, requestId?: any, [observedCheckpoint]?: any, cell?: string, maxQuanta?: number, signal?: any, onProgress?: any }} */ { pid, requestId, [observedCheckpoint]: observed, cell = '', maxQuanta = 16, signal = null, onProgress = null }) {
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
        if (error?.code === 'kernel:stale') {
          proc = await transport.get(pid)
          continue
        }
        throw error
      }
    }
    if (kernelPending(proc)) {
      if (typeof transport.settled !== 'function') throw refusal('http', 'This cell waits for an HTTP response or for its processes, and this notebook cannot wait for them.')
      proc = await transport.settled(pid, { signal, fromStep: proc?.step ?? null })
    }
    let reply = null
    if (waitingForInput(proc) && requestId) {
      try {
        reply = kernelReply(proc, requestId, { cellFuel: cellFuel * maxQuanta, cell })
      } catch (error) {
        if (error?.code === 'kernel:no_reply') {
          const all = parseKernelFrames(proc.stdout).findLast(item => item.id === requestId && item.type === 'execute_reply')
          if (all && ['ok', 'error'].includes(all.status) && Number.isSafeInteger(all.execution_count) && Array.isArray(all.outputs) && all.outputs.every(validOutput)) {
            reply = {
              status: all.status,
              executionCount: all.execution_count,
              outputs: all.outputs,
              ...(all.clipped ? { clipped: true } : {}),
              ...(all.ename ? { ename: all.ename, evalue: String(all.evalue ?? '') } : {}),
            }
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
  async function execute(/** @type {{ named?: any, cell?: any, source?: any, intent?: string, requestId?: any, signal?: any, onProgress?: any, maxQuanta?: number, yieldAfterFirst?: boolean, stream?: any }} */ { named = null, cell, source, intent = 'run', requestId = newId(), signal = null, onProgress = null, maxQuanta = 1, yieldAfterFirst = false, stream = maxQuanta > 1 } = {}) {
    if (!Number.isSafeInteger(maxQuanta) || maxQuanta < 1) throw refusal('invalid_budget', 'maxQuanta must be a positive integer.')
    const line = encodeKernelRequest({ id: requestId, cell, source, stream: Boolean(stream) })
    const head = named?.pid ? await transport.get(named.pid) : null
    const live = head && head.status !== 'exited' && head.status !== 'killed' ? kernelBasis(head, named.pid) : null
    const choice = decideKernelRun({ named, head: live, window, intent })
    if (choice.decision === 'stale') throw refusal('stale', choice.reason, { head: live })
    let basis = choice.basis
    let kernel = named
    let previewed
    let procs = null
    const checkProjected = pid => projected => {
      const proc = projected?.[pid]
      if (maxQuanta > 1 && proc?.status === 'yielded') previewed = YIELDED_PENDING
      else previewed = kernelPending(proc) ? HTTP_PENDING : kernelReply(proc, requestId, { cellFuel, cell })
    }
    const isTemplateForkRefusal = error => {
      if (typeof error?.templateForkRefused === 'boolean') return error.templateForkRefused
      const reason = error?.reason ?? error?.code
      return error?.code === 'kernel:refused' &&
        ['proc:fork_denied', 'proc:not_found', 'proc:unknown_pid', 'proc:unknown_checkpoint'].includes(reason)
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
            if (error?.reason !== 'proc:template_admin_required') throw error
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
            if (!isTemplateForkRefusal(error)) throw error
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
        kernel = basis = { ...kernelBasis(proc, pid), window, ...ready, count: 0 }
      }
    } else if (choice.decision === 'fork') {
      // Forking an existing waiting kernel (notebook fork / rewind) also combines fork + first cell
      // into one atomic fact whenever the source state is already waiting for input.
      if (head && waitingForInput(head)) {
        if (signal?.aborted) throw interrupted()
        const childPid = pidFor()
        procs = await transport.apply(
          kernelUpdates.forkAndExecute({ topic, from: choice.from, childPid, line }),
          { signal, check: checkProjected(childPid) },
        )
        basis = { pid: childPid, incarnation: choice.from.incarnation ?? null, step: choice.from.step ?? null, checkpointRoot: choice.from.checkpointRoot ?? null }
        kernel = {
          ...basis, window,
          implementation: choice.from.implementation, python: choice.from.python,
          count: choice.from.count ?? 0,
          forkedFrom: { pid: choice.from.pid, step: choice.from.step },
        }
      } else {
        kernel = basis = await fork(choice.from, false, signal)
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
    let events = []
    const heard = proc => {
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
    let reply
    try { reply = kernelReply(after, requestId, { cellFuel, cell }) } catch (error) {
      if (!previewed || previewed === HTTP_PENDING || previewed === YIELDED_PENDING) throw error
      reply = previewed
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
export function procTreeKernelTransport(app, /** @type {{ topic?: string, domain?: string, attest?: boolean, simulate?: any, drive?: string }} */ { topic = 'procs', domain = 'os', attest = true, simulate = null, drive = 'vfs' } = {}) {
  const query = pid => app.query(topic, { query: 'get', arguments: { pid } })
  return {
    get: query,
    async apply(updates, /** @type {{ check?: any, expected?: any, signal?: any }} */ { check, expected = null, signal = null }) {
      if (expected && !sameKernelState(kernelBasis(await query(expected.pid), expected.pid), expected))
        throw refusal('stale', 'The kernel moved on before this run was sent.')
      /** @type {{ operationId?: string, authorTimeMs?: number } | undefined} */
      let identity
      if (simulate) {
        const preview = await simulate({ updates, ...(signal && { signal }) })
        const outcomes = preview?.outcomes
        const deniedAt = Array.isArray(outcomes) ? outcomes.findIndex(item => item?.outcome !== 'accepted') : -1
        if (!Array.isArray(outcomes) || outcomes.length !== updates.length || deniedAt >= 0) {
          const reason = refusalReason(preview)
          throw refusal('refused', String(reason ?? 'The kernel operation was refused.'), { reason })
        }
        check(preview.states?.[topic]?.procs ?? {})
        // A submit with an explicit id bypasses implicit simulation matching.
        // Keep the preview identity even when applyFrom changes the update list.
        if (typeof preview.operationId === 'string') {
          identity = { operationId: preview.operationId }
          if (Number.isSafeInteger(preview.authorTimeMs)) identity.authorTimeMs = submitAuthorTime(app, domain, preview.authorTimeMs)
        }
        const tree = preview.states?.[topic]
        if (tree?.driveOutput?.commands?.length) {
          const target = tree.drive ?? drive
          updates = [...updates, { topic: target, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }]
        }
      }
      if (signal?.aborted) throw interrupted()
      const op = await submitOperation(app, { domain, attest, updates, ...identity, ...(signal && { signal }) })
      const done = await observeOperation(op)
      if (done.outcome !== 'accepted') {
        const reason = refusalReason(done)
        throw refusal('refused', String(reason ?? 'The kernel operation was refused.'), { reason })
      }
      if (app.sync) await observeOperation(op, 'sync', () => app.sync())
      const pids = new Set(updates.filter(update => update.topic === topic).map(update => update.input.arguments.childPid ?? update.input.arguments.pid))
      const procs = {}
      for (const pid of pids) procs[pid] = await observeOperation(op, 'readback', () => query(pid))
      if (!simulate) check(procs)
      return procs
    },
    /** The process once it no longer waits for an HTTP receipt or its processes (kernelPending). */
    async settled(pid, /** @type {{ signal?: any, onStep?: any, fromStep?: any }} */ { signal = null, onStep = null, fromStep = null } = {}) {
      let seen = fromStep
      for (;;) {
        // Subscribe before reading so a receipt arriving during the query
        // wakes us. Syncing here can issue its own change notification and
        // starve the gateway that is about to deliver the receipt.
        let wake
        const changed = new Promise(resolve => { wake = resolve })
        const off = app.onChange(wake)
        signal?.addEventListener('abort', wake, { once: true })
        try {
          const proc = await query(pid)
          if (proc?.step !== seen) { seen = proc?.step; onStep?.(proc) }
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
export const kernelActivityTopic = pid => `os-nb-activity:${pid}`
export { coprocessBackupDelayMs }

/**
 * @typedef {object} CreateKernelCoprocessorOptions
 * @property {any} [session]
 * @property {any} [transport]
 * @property {any} [pid]
 * @property {any} [peerId]
 * @property {string} [by]
 * @property {any} [signals]
 * @property {number} [maxQuanta]
 * @property {number} [leaseMs]
 * @property {string} [mode]
 * @property {number} [relayHandOffMs]
 * @property {any} [now]
 * @property {any} [onStatus]
 * @property {any} [onError]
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
} = {}) {
  if (!PID.test(pid ?? '')) throw refusal('invalid_pid', 'Invalid kernel process id.')
  return createProcessCoprocessor({
    getProc: id => transport.get(id),
    stepProc: (id, proc, signal) => session.stepOnce(id, { signal, [observedCheckpoint]: proc }),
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
    isStaleError: error => error?.code === 'kernel:stale',
    isAbortedError: error => error?.code === 'kernel:interrupted',
  })
}

/**
 * Pre-boot the shared CPython notebook kernel template (`tpl-python-kernel-<hash>`) from an
 * owner/admin session so the very first visitor who runs a Notebook cell gets an instant O(1)
 * CoW fork instead of a cold CPython boot.
 * Idempotent: returns `{ pid, reused: true }` immediately when a clean `ready` template exists.
 * @returns {Promise<import('./proc-templates.mjs').WarmTemplate>}
 */
export async function ensureWarmNotebookKernel(app, /** @type {{ domain?: string, wmTopic?: string, osTopic?: string, descriptorRef?: any, permissions?: any }} */ {
  domain = 'os',
  wmTopic = 'wm',
  osTopic = 'os/desktop',
  descriptorRef = null,
  permissions = null,
} = {}) {
  let resolved = typeof descriptorRef === 'string' ? descriptorRef : null
  if (resolved === null && wmTopic) {
    const wm = await queryOptionalTopic(app, wmTopic, null)
    resolved = wm?.apps?.['python-kernel']?.descriptorRef ?? null
  }
  if (typeof resolved !== 'string') {
    const pyJob = app.session?.authority?.latest?.()?.registers?.bindings?.get(osTopic)?.config?.jobs?.python3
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
  const isClean = proc => isCleanTemplateProcess(proc, { descriptorRef: resolved, profile: kernelTemplateProfile(),
    readyCheck: p => isCleanKernelTemplate(p, resolved) }) && proc.lastInput == null && !proc.inbox?.length
  const request = { query: 'get', arguments: { pid: tplPid, history: 'refs' } }
  const apply = async updates => {
    const op = await submitOperation(app, { domain, operationId: `kernel.prewarm.${globalThis.crypto.randomUUID()}`, attest: true, updates })
    const done = await observeOperation(op)
    if (done.outcome !== 'accepted') throw new Error(String(done.rejectionCode ?? 'prewarm refused'))
    if (app.caughtUp) await observeOperation(op, 'caughtUp', () => app.caughtUp())
    return observeOperation(op, 'readback', () => app.query(topic, request))
  }
  const existing = await queryOptionalTopic(app, topic, request)
  if (isClean(existing)) {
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
