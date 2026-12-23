// SPDX-License-Identifier: MIT
// Browser/Worker safe (zero `node:*` imports).
// Generalized deterministic cross-peer coprocessor & live-status inspector for ANY
// shared POSIX `chronolog/proc-tree` process (notebooks, Python/SQLite/JS REPLs,
// compilers, build tools, agents).
//
// Temporal semantics:
//   - Every `step(pid)` is a pure deterministic transition of `(pid, step, checkpointRoot)`
//     fenced by `expected`, so any peer with `compute` permission produces the bit-identical
//     next checkpoint and races resolve cleanly on stale-checkpoint refusal.
//   - To avoid wasted duplicate CPU across caring peers, a stepping peer broadcasts a short
//     ephemeral baton lease (`status: 'stepping', step, peerId, leaseUntil`) over `signals`.
//     Other peers shadow live progress without duplicating work and automatically take over
//     after `leaseUntil + coprocessBackupDelayMs(peerId, step)` if the stepper disconnects.
//   - In `mode: 'auto'` (default), the active stepper runs continuously at 0 ms overhead while
//     caring peers provide instant failover. In `mode: 'relay'`, after stepping step `k`, a
//     peer yields a brief `relayHandOffMs` baton so another peer can claim step `k+1`.
//   - A refused step is reported once. One its program makes fail always (`proc:wasi:…`) is not
//     submitted again until the process moves; another waits, twice as long each time
//     (step-refusals.mjs).

import { stepBasis, stepRefusals } from './step-refusals.mjs'

const PID_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/u
/** @import { ProcHttpRequest, ProcRecord, ProcView } from './shapes.mjs' */
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export const PROC_ACTIVITY_FORMAT = 'chronolog-proc-activity/v1'
export const procActivityTopic = (/** @type {string | undefined} */ pid) => `os-proc-activity:${pid}`

/** Deterministic small backup delay in [40, 200] ms derived from `(peerId, step)` to prevent takeover thundering herds.
 * @param {string | null | undefined} peerId @param {number | null | undefined} step */
export function coprocessBackupDelayMs(peerId, step) {
  let h = 2166136261 >>> 0
  const s = `${peerId ?? ''}:${step ?? 0}`
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return 40 + (h % 161)
}

/**
 * Inspect any `chronolog/proc-tree` process's distributed execution state without running Wasm:
 * whether it is cooperatively yielded (`yielded`), waiting on virtual HTTP (including whether
 * another peer owns the pending HTTP fetch), waiting on stdin/input, or terminated.
 * @param {ProcView | null | undefined} proc
 * @param {{ deviceKey?: string | null }} [options]
 * @returns {{ state: string, step?: number | null, incarnation?: number | null, cooperative: boolean,
 *   waitingForOtherOwner: boolean, owner: string | null, httpRequest: ProcHttpRequest | null }}
 */
export function processLiveStatus(proc, { deviceKey = null } = {}) {
  if (!proc || !record(proc)) return { state: 'missing', cooperative: false, waitingForOtherOwner: false, owner: null, httpRequest: null }
  const waitReason = String(proc.waitReason ?? '')
  const isHttp = proc.status === 'waiting' && (waitReason === 'http' || waitReason.startsWith('http:') || Boolean(proc.httpRequest || proc.frame?.request))
  const isPipe = proc.status === 'waiting' && waitReason === 'pipe'
  const ownerKey = typeof proc.ownerKey === 'string' && proc.ownerKey
    ? proc.ownerKey
    : (typeof proc.owner === 'string' && proc.owner ? proc.owner : null)
  const waitingForOtherOwner = Boolean(isHttp && typeof deviceKey === 'string' && deviceKey && ownerKey && ownerKey !== deviceKey)
  const state = proc.status === 'yielded' ? 'yielded'
    : isHttp ? 'waiting-http'
    : isPipe ? 'waiting-pipe'
    : proc.status === 'waiting' && (waitReason === 'stdin' || waitReason === 'input') ? 'waiting-input'
    : proc.status === 'exited' || proc.status === 'killed' ? proc.status
    : proc.status ?? 'unknown'
  return {
    state,
    step: proc.step ?? null,
    incarnation: proc.incarnation ?? null,
    cooperative: proc.status === 'yielded',
    waitingForOtherOwner,
    owner: ownerKey,
    httpRequest: isHttp ? (proc.httpRequest ?? proc.frame?.request ?? null) : null,
  }
}

/**
 * What a coprocessor reads of a process.
 * @typedef {Pick<ProcView, 'incarnation' | 'checkpointRoot'> & { step: number, status?: string }} SteppedProc
 */
/**
 * @template {SteppedProc} P
 * @typedef {{ stepped?: boolean, yielded?: boolean, proc?: P | null }} StepAnswer
 */
/** @typedef {{ peerId: string, by: string, step: number, leaseUntil: number, incarnation: unknown, checkpointRoot: unknown }} StepLease another peer's claim on the next step */
/**
 * What the coprocessor sends and hears leases over: a page's or a log's `signals`.
 * @typedef {object} ActivitySignals
 * @property {boolean} [available]
 * @property {(topic: string, payload: unknown) => unknown} send
 * @property {(options: { topics: readonly string[], signal: AbortSignal }) => AsyncIterable<{ payload?: unknown }>} subscribe
 */
/**
 * `refused`: the step was refused, for `reason` (`explainFailure` words it), and is submitted again
 * at `retryAtMs`, or with null only once the process moves.
 */
/** @typedef {{ event: 'peer-stepping' | 'settled' | 'budget' | 'stepped' | 'refused', pid: string, step: number | null | undefined, status?: string, stepsTaken?: number, by?: string, peerId?: string, reason?: string, retryAtMs?: number | null }} CoprocessorEvent */
/**
 * @template {SteppedProc} [P=ProcRecord]
 * @typedef {object} CoprocessorTick
 * @property {'busy' | 'stopped' | 'settled' | 'budget' | 'deferred' | 'handoff' | 'stepped' | 'converged' | 'refused'} action
 * @property {P | null} [proc]
 * @property {string} [by] with `deferred`: who holds the lease
 * @property {number} [step]
 * @property {number} [waitMs] with `refused`: `Infinity` when only a change of the process helps
 * @property {boolean} [stepped]
 * @property {number} [stepsTaken]
 */
/**
 * @template {SteppedProc} [P=ProcRecord]
 * @typedef {object} CreateProcessCoprocessorOptions
 * @property {(pid: string) => Promise<P | null | undefined> | P | null | undefined} getProc
 * @property {(pid: string, proc: P, signal: AbortSignal) => Promise<StepAnswer<P> | undefined> | StepAnswer<P> | undefined} stepProc
 * @property {string} pid
 * @property {string} [peerId]
 * @property {string} [by] the name other peers are shown
 * @property {ActivitySignals | null} [signals]
 * @property {string} [signalTopic]
 * @property {string} [signalFormat]
 * @property {number} [maxQuanta]
 * @property {number} [leaseMs]
 * @property {string} [mode] `auto` or `relay`
 * @property {number} [relayHandOffMs]
 * @property {() => number} [now]
 * @property {((event: CoprocessorEvent) => void) | null} [onStatus]
 * @property {(error: unknown, operation: string) => void} [onError]
 * @property {(error: CodedError | undefined) => boolean} [isStaleError]
 * @property {(error: CodedError | undefined) => boolean} [isAbortedError]
 */
/** @typedef {Error & { code?: string, reason?: string }} CodedError */
/**
 * @template {SteppedProc} [P=ProcRecord]
 * @typedef {object} ProcessCoprocessor
 * @property {() => void} start
 * @property {() => void} stop
 * @property {() => Promise<CoprocessorTick<P>>} tick
 * @property {(payload: unknown) => void} notifyRemote
 * @property {number} stepsTaken
 * @property {StepLease | null} activeLease
 */
/**
 * Deterministic cross-peer coprocessor for any shared `chronolog/proc-tree` process.
 * @template {SteppedProc} [P=ProcRecord]
 * @param {CreateProcessCoprocessorOptions<P>} options
 * @returns {ProcessCoprocessor<P>}
 */
export function createProcessCoprocessor({
  getProc,
  stepProc,
  pid,
  peerId = 'peer-' + globalThis.crypto.randomUUID().slice(0, 8),
  by = 'peer',
  signals = null,
  signalTopic = procActivityTopic(pid),
  signalFormat = PROC_ACTIVITY_FORMAT,
  maxQuanta = 32,
  leaseMs = 2500,
  mode = 'auto',
  relayHandOffMs = 120,
  now = () => Date.now(),
  onStatus = null,
  onError = (error, operation) => console.warn(operation, error),
  isStaleError = error => error?.code === 'proc:stale' || error?.code === 'kernel:stale' ||
    String(error?.message ?? '').includes('proc:continuation_fenced') ||
    String(error?.message ?? '').includes('proc:state_moved'),
  isAbortedError = error => error?.name === 'AbortError' || error?.code === 'kernel:interrupted' || error?.code === 'proc:interrupted',
} = /** @type {CreateProcessCoprocessorOptions<P>} */ ({})) {
  if (!PID_RE.test(pid ?? '')) {
    throw Object.assign(new Error('Invalid process id.'), { code: 'proc:invalid_pid' })
  }
  if (!Number.isSafeInteger(maxQuanta) || maxQuanta < 1 || !Number.isSafeInteger(leaseMs) || leaseMs < 1 ||
      !Number.isSafeInteger(relayHandOffMs) || relayHandOffMs < 0) {
    throw Object.assign(new Error('Invalid coprocessor limits.'), { code: 'proc:invalid_budget' })
  }
  let stopped = false
  let stepping = false
  let stepsTaken = 0
  /** @type {number | null} */
  let lastSteppedStep = null
  /** @type {StepLease | null} */
  let remoteLease = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let wakeTimer = null
  const refusals = stepRefusals({ now })
  const abortController = new AbortController()

  function clearWake() {
    if (wakeTimer !== null) { clearTimeout(wakeTimer); wakeTimer = null }
  }

  /** @param {unknown} error @param {string} operation */
  function report(error, operation) {
    try { onError(error, operation) }
    catch (failure) { console.warn('Process error handler failed', failure, error) }
  }

  /** @param {CoprocessorEvent} event */
  function status(event) {
    try { onStatus?.(event) }
    catch (error) { report(error, 'Reporting process activity') }
  }

  /** @param {{ status: 'stepping' | 'idle' | 'handoff', step?: number, incarnation?: number, checkpointRoot?: string | null, leaseUntil?: number }} payload */
  function broadcast(payload) {
    if (!signals?.available || typeof signals.send !== 'function') return
    void Promise.resolve().then(() => signals.send(signalTopic, { format: signalFormat, pid, peerId, by, ...payload }))
      .catch(error => report(error, 'Sending process activity'))
  }

  /** @param {unknown} payload a frame another peer sent */
  function notifyRemote(payload) {
    if (stopped || !record(payload) || payload.format !== signalFormat || payload.pid !== pid) return
    if (typeof payload.peerId !== 'string' || !payload.peerId || payload.peerId === peerId) return
    if (payload.status === 'stepping' && Number.isSafeInteger(payload.step)) {
      const received = now()
      const leaseUntil = Number.isFinite(payload.leaseUntil) ? Math.min(Number(payload.leaseUntil), received + leaseMs) : received + leaseMs
      if (leaseUntil <= received) return
      remoteLease = {
        peerId: String(payload.peerId ?? ''),
        by: String(payload.by ?? 'someone'),
        step: Number(payload.step),
        leaseUntil,
        incarnation: payload.incarnation,
        checkpointRoot: payload.checkpointRoot,
      }
      status({ event: 'peer-stepping', pid, step: remoteLease.step, by: remoteLease.by, peerId: remoteLease.peerId })
    } else if (payload.status === 'idle' || payload.status === 'handoff') {
      if (remoteLease && (remoteLease.peerId !== payload.peerId || Number(payload.step) < remoteLease.step)) return
      remoteLease = null
      if (!stopped) schedule(0)
    }
  }

  function backgroundTick() {
    void tick().catch(error => { if (!stopped) report(error, 'Advancing process') })
  }

  /** @param {number} delayMs */
  function schedule(delayMs) {
    if (stopped) return
    clearWake()
    wakeTimer = setTimeout(() => { wakeTimer = null; backgroundTick() }, Math.max(0, delayMs))
  }

  /** @returns {Promise<CoprocessorTick<P>>} */
  async function tick() {
    if (stopped || stepping) return { action: 'busy' }
    clearWake()
    stepping = true
    try {
      return await advance()
    } finally {
      stepping = false
    }
  }

  /** @returns {Promise<CoprocessorTick<P>>} */
  async function advance() {
    const proc = await getProc(pid)
    if (stopped) return { action: 'stopped' }
    if (!proc || proc.status !== 'yielded') {
      remoteLease = null
      status({ event: 'settled', pid, status: proc?.status ?? 'missing', step: proc?.step ?? null })
      return { action: 'settled', proc }
    }
    if (stepsTaken >= maxQuanta) {
      status({ event: 'budget', pid, step: proc.step, stepsTaken })
      return { action: 'budget', proc }
    }
    const t = now()
    if (remoteLease && (remoteLease.leaseUntil <= t || remoteLease.step !== proc.step ||
        (remoteLease.incarnation != null && remoteLease.incarnation !== proc.incarnation) ||
        (remoteLease.checkpointRoot != null && remoteLease.checkpointRoot !== proc.checkpointRoot))) remoteLease = null
    if (remoteLease) {
      const waitMs = (remoteLease.leaseUntil - t) + coprocessBackupDelayMs(peerId, proc.step)
      schedule(waitMs)
      return { action: 'deferred', by: remoteLease.by, step: proc.step, waitMs }
    }
    const basis = stepBasis(proc)
    const until = refusals.waits(pid, basis)
    if (until !== null) {
      if (until !== Infinity) schedule(until - t)
      return { action: 'refused', step: proc.step, waitMs: until - t }
    }
    if (mode === 'relay' && lastSteppedStep !== null && lastSteppedStep === proc.step - 1 && !remoteLease) {
      lastSteppedStep = null
      broadcast({ status: 'handoff', step: proc.step })
      schedule(relayHandOffMs)
      return { action: 'handoff', step: proc.step }
    }
    const claimedStep = proc.step
    broadcast({ status: 'stepping', step: claimedStep, incarnation: proc.incarnation, checkpointRoot: proc.checkpointRoot, leaseUntil: now() + leaseMs })
    try {
      const res = await stepProc(pid, proc, abortController.signal)
      if (stopped) return { action: 'stopped' }
      if (res?.stepped) {
        stepsTaken += 1
        lastSteppedStep = claimedStep
        status({ event: 'stepped', pid, step: res.proc?.step ?? null, stepsTaken, by })
      }
      if (res?.stepped && res.yielded && !stopped) schedule(0)
      else broadcast({ status: 'idle', step: res?.proc?.step ?? claimedStep })
      return { action: 'stepped', stepped: Boolean(res?.stepped), proc: res?.proc ?? null, stepsTaken }
    } catch (error) {
      if (stopped) return { action: 'stopped' }
      broadcast({ status: 'idle', step: claimedStep })
      const failure = /** @type {CodedError} */ (error)
      if (isAbortedError(failure)) return { action: 'stopped' }
      const moved = isStaleError(failure)
      const retryAt = refusals.note(pid, basis, failure, { moved })
      if (moved) {
        schedule(retryAt - now())
        return { action: 'converged', step: claimedStep }
      }
      if (retryAt !== Infinity) schedule(retryAt - now())
      status({ event: 'refused', pid, step: claimedStep, reason: String(failure?.reason ?? failure?.code ?? failure?.message ?? ''),
        retryAtMs: retryAt === Infinity ? null : retryAt })
      throw error
    }
  }

  let started = false
  function start() {
    if (started || stopped) return
    started = true
    if (signals?.available && typeof signals.subscribe === 'function') {
      (async () => {
        try {
          for await (const frame of signals.subscribe({ topics: [signalTopic], signal: abortController.signal })) {
            if (stopped) break
            notifyRemote(frame?.payload)
          }
        } catch (error) {
          if (!abortController.signal.aborted) report(error, 'Receiving process activity')
        }
      })()
    }
    backgroundTick()
  }

  function stop() {
    if (stopped) return
    stopped = true
    clearWake()
    abortController.abort()
    broadcast({ status: 'idle' })
  }

  return {
    start,
    stop,
    tick,
    notifyRemote,
    get stepsTaken() { return stepsTaken },
    get activeLease() { return remoteLease },
  }
}
