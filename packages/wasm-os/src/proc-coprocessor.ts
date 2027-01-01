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
//   - A job that waits for this device's account (`waitsFor`) is stepped at once, whoever else said it steps:
//     a step's writes go out as its signer's, so theirs can't move what waits.
//   - A refused step is reported once. One its program makes fail always (`proc:wasi:…`) is not
//     submitted again until the process moves; another waits, twice as long each time
//     (step-refusals.ts).

import { waitsForAccount } from './waits-for.ts'
import { movedOn, overBudget, stepBasis, stepRefusals } from './step-refusals.ts'
import { sliceFuel, type Sliced } from './slice-fuel.ts'
import { soon } from './internal/soon.ts'

const PID_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/u
import type { ProcHttpRequest, ProcRecord, ProcView } from './shapes.ts'
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

export const PROC_ACTIVITY_FORMAT = 'chronolog-proc-activity/v1'
export const procActivityTopic = (pid: string | undefined) => `os-proc-activity:${pid}`

/** Deterministic small backup delay in [40, 200] ms derived from `(peerId, step)` to prevent takeover thundering herds. */
export function coprocessBackupDelayMs(peerId: string | null | undefined, step: number | null | undefined) {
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
 * another peer owns the pending HTTP fetch), waiting on stdin/input, waiting for a device of
 * another account to sign a step (`waiting-writer`), or terminated. `cooperative`: this device may
 * step it now. With `account` that includes a job that waits for it.
 */
export function processLiveStatus(proc: ProcView | null | undefined, { deviceKey = null, account = null }: { deviceKey?: string | null, account?: string | null } = {}): { state: string, step?: number | null, incarnation?: number | null, cooperative: boolean,
   waitingForOtherOwner: boolean, owner: string | null, httpRequest: ProcHttpRequest | null } {
  if (!proc || !record(proc)) return { state: 'missing', cooperative: false, waitingForOtherOwner: false, owner: null, httpRequest: null }
  const waitReason = String(proc.waitReason ?? '')
  const exchanges = Array.isArray(proc.exchanges) ? proc.exchanges : []
  const isHttp = proc.status === 'waiting' && (exchanges.length > 0 || Boolean(proc.frame?.request))
  const askingAccount = exchanges[0]?.account ?? (typeof proc.owner === 'string' && proc.owner ? proc.owner : null)
  const ownerKey = typeof proc.ownerKey === 'string' && proc.ownerKey
    ? proc.ownerKey
    : askingAccount
  const isMine = (who: string | null) => Boolean(who && ((typeof account === 'string' && account && who === account) || (typeof deviceKey === 'string' && deviceKey && who === deviceKey)))
  const hasCaller = Boolean((typeof account === 'string' && account) || (typeof deviceKey === 'string' && deviceKey))
  const waitingForOtherOwner = Boolean(isHttp && hasCaller && (askingAccount || ownerKey) && !isMine(askingAccount) && !isMine(ownerKey))
  const state = proc.status === 'yielded' ? 'yielded'
    : isHttp ? 'waiting-http'
    : proc.status === 'waiting' && (waitReason === 'stdin' || waitReason === 'input') ? 'waiting-input'
    : proc.status === 'waiting' && waitReason === 'writer' ? 'waiting-writer'
    : proc.status === 'exited' || proc.status === 'killed' ? proc.status
    : proc.status ?? 'unknown'
  const firstExchange = exchanges[0]
  return {
    state,
    step: proc.step ?? null,
    incarnation: proc.incarnation ?? null,
    cooperative: proc.status === 'yielded' || waitsForAccount(proc, account),
    waitingForOtherOwner,
    owner: ownerKey,
    httpRequest: isHttp ? (proc.frame?.request ?? (firstExchange ? { id: String(firstExchange.id), url: firstExchange.url, method: firstExchange.method } : null)) : null,
  }
}

/** What a coprocessor reads of a process. */
export type SteppedProc = Pick<ProcView, 'incarnation' | 'checkpointRoot' | 'waitsFor'> & { step: number, status?: string } & Omit<Sliced, 'incarnation'>
export type StepAnswer<P extends SteppedProc> = { stepped?: boolean, yielded?: boolean, proc?: P | null }
/** another peer's claim on the next step */
export type StepLease = { peerId: string, by: string, step: number, leaseUntil: number, incarnation: unknown, checkpointRoot: unknown }
/** What the coprocessor sends and hears leases over: a page's or a log's `signals`. */
export interface ActivitySignals {
  available?: boolean
  send: (topic: string, payload: unknown) => unknown
  subscribe: (options: { topics: readonly string[], signal: AbortSignal }) => AsyncIterable<{ payload?: unknown }>
}
/**
 * `refused`: the step was refused, for `reason` (`explainFailure` words it), and is submitted again
 * at `retryAtMs`, or with null only once the process moves.
 */
export type CoprocessorEvent = { event: 'peer-stepping' | 'settled' | 'budget' | 'stepped' | 'refused', pid: string, step: number | null | undefined, status?: string, stepsTaken?: number, by?: string, peerId?: string, reason?: string, retryAtMs?: number | null }
export interface CoprocessorTick<P extends SteppedProc = ProcRecord> {
  action: 'busy' | 'stopped' | 'settled' | 'budget' | 'deferred' | 'handoff' | 'stepped' | 'converged' | 'refused' | 'smaller' | 'interrupted'
  proc?: P | null
  by?: string // with `deferred`: who holds the lease
  step?: number
  waitMs?: number // with `refused`: `Infinity` when only a change of the process helps
  stepped?: boolean
  stepsTaken?: number
}
export interface CreateProcessCoprocessorOptions<P extends SteppedProc = ProcRecord> {
  getProc: (pid: string) => Promise<P | null | undefined> | P | null | undefined
  /** `quantumFuel` goes into the step's command; undefined: what the job itself says. Given only with `sized`. */
  stepProc: (pid: string, proc: P, signal: AbortSignal, quantumFuel?: number) => Promise<StepAnswer<P> | undefined> | StepAnswer<P> | undefined
  /** Optional handler invoked to terminate a process whose step fails over-budget even at the smallest slice. */
  killProc?: ((pid: string, proc: P) => Promise<unknown> | unknown) | null
  pid: string
  peerId?: string
  by?: string // the name other peers are shown
  account?: string // whom this device signs for (`deviceAccount`): what waits for them is stepped too
  signals?: ActivitySignals | null
  signalTopic?: string
  signalFormat?: string
  /** Whether the length of a step follows this device's clock (slice-fuel.ts). `stepProc` then passes `quantumFuel` on. */
  sized?: boolean
  maxQuanta?: number
  leaseMs?: number
  mode?: string // `auto` or `relay`
  relayHandOffMs?: number
  now?: () => number
  onStatus?: ((event: CoprocessorEvent) => void) | null
  onError?: (error: unknown, operation: string) => void
  isStaleError?: (error: CodedError | undefined) => boolean
  isAbortedError?: (error: CodedError | undefined) => boolean
}
export type CodedError = Error & { code?: string, reason?: string }
export interface ProcessCoprocessor<P extends SteppedProc = ProcRecord> {
  start: () => void
  stop: () => void
  tick: () => Promise<CoprocessorTick<P>>
  /** Stop the running step, of which nothing is left, and go on once `send` (a Ctrl-C's write) is through. */
  interrupt: (send: () => Promise<unknown>) => Promise<void>
  notifyRemote: (payload: unknown) => void
  stepsTaken: number
  activeLease: StepLease | null
}
/** Deterministic cross-peer coprocessor for any shared `chronolog/proc-tree` process. */
export function createProcessCoprocessor<P extends SteppedProc = ProcRecord>({
  getProc,
  stepProc,
  killProc = null,
  pid,
  peerId = 'peer-' + globalThis.crypto.randomUUID().slice(0, 8),
  by = 'peer',
  account,
  signals = null,
  signalTopic = procActivityTopic(pid),
  signalFormat = PROC_ACTIVITY_FORMAT,
  sized = false,
  maxQuanta = 32,
  leaseMs = 2500,
  mode = 'auto',
  relayHandOffMs = 120,
  now = () => Date.now(),
  onStatus = null,
  onError = (error, operation) => console.warn(operation, error),
  isStaleError = error => movedOn(error) || error?.code === 'proc:stale' || error?.code === 'kernel:stale' ||
    String(error?.message ?? '').includes('proc:continuation_fenced') ||
    String(error?.message ?? '').includes('proc:state_moved'),
  isAbortedError = error => error?.name === 'AbortError' || error?.code === 'kernel:interrupted' || error?.code === 'proc:interrupted',
}: CreateProcessCoprocessorOptions<P> = ({} as CreateProcessCoprocessorOptions<P>)): ProcessCoprocessor<P> {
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
  let burstSteps = 0
  let lastSteppedStep: number | null = null
  let remoteLease: StepLease | null = null
  let wakeCancel: (() => void) | null = null
  const refusals = stepRefusals({ now })
  const slices = sized ? sliceFuel() : null
  const abortController = new AbortController()
  let running: AbortController | null = null
  let interrupts = 0

  function clearWake() {
    wakeCancel?.()
    wakeCancel = null
  }

  function report(error: unknown, operation: string) {
    try { onError(error, operation) }
    catch (failure) { console.warn('Process error handler failed', failure, error) }
  }

  function status(event: CoprocessorEvent) {
    try { onStatus?.(event) }
    catch (error) { report(error, 'Reporting process activity') }
  }

  function broadcast(payload: { status: 'stepping' | 'idle' | 'handoff', step?: number, incarnation?: number, checkpointRoot?: string | null, leaseUntil?: number }) {
    if (!signals?.available || typeof signals.send !== 'function') return
    void Promise.resolve().then(() => signals.send(signalTopic, { format: signalFormat, pid, peerId, by, ...payload }))
      .catch(error => report(error, 'Sending process activity'))
  }

  function notifyRemote(payload: unknown) {
    if (stopped || !record(payload) || payload.format !== signalFormat || payload.pid !== pid) return
    if (typeof payload.peerId !== 'string' || !payload.peerId || payload.peerId === peerId) return
    if (payload.status === 'stepping' && Number.isSafeInteger(payload.step)) {
      const received = now()
      const leaseUntil = Number.isFinite(payload.leaseUntil) ? Math.min(Number(payload.leaseUntil), received + leaseMs) : received + leaseMs
      if (leaseUntil <= received) return
      remoteLease = {
        peerId: String(payload.peerId ?? ''),
        by: typeof payload.by === 'string' ? payload.by : 'someone',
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

  function schedule(delayMs: number) {
    if (stopped) return
    clearWake()
    const wake = () => { wakeCancel = null; backgroundTick() }
    if (delayMs <= 0) { wakeCancel = soon(wake); return }
    const timer = setTimeout(wake, delayMs)
    wakeCancel = () => { clearTimeout(timer) }
  }

  async function tick(): Promise<CoprocessorTick<P>> {
    if (stopped || stepping || interrupts > 0) return { action: 'busy' }
    clearWake()
    stepping = true
    try {
      return await advance()
    } finally {
      stepping = false
    }
  }

  async function advance(): Promise<CoprocessorTick<P>> {
    const proc = await getProc(pid)
    if (stopped) return { action: 'stopped' }
    const awaited = waitsForAccount(proc, account)
    if (!proc || (proc.status !== 'yielded' && !awaited)) {
      remoteLease = null
      burstSteps = 0
      status({ event: 'settled', pid, status: proc?.status ?? 'missing', step: proc?.step ?? null })
      return { action: 'settled', proc }
    }
    if (burstSteps >= maxQuanta) {
      status({ event: 'budget', pid, step: proc.step, stepsTaken })
      return { action: 'budget', proc }
    }
    const t = now()
    if (remoteLease && (remoteLease.leaseUntil <= t || remoteLease.step !== proc.step ||
        (remoteLease.incarnation != null && remoteLease.incarnation !== proc.incarnation) ||
        (remoteLease.checkpointRoot != null && remoteLease.checkpointRoot !== proc.checkpointRoot))) remoteLease = null
    if (awaited) remoteLease = null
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
    if (!awaited && mode === 'relay' && lastSteppedStep !== null && lastSteppedStep === proc.step - 1 && !remoteLease) {
      lastSteppedStep = null
      broadcast({ status: 'handoff', step: proc.step })
      schedule(relayHandOffMs)
      return { action: 'handoff', step: proc.step }
    }
    const claimedStep = proc.step
    broadcast({ status: 'stepping', step: claimedStep, incarnation: proc.incarnation, checkpointRoot: proc.checkpointRoot, leaseUntil: now() + leaseMs })
    const step = running = new AbortController(), sliced = { ...proc, pid }, started = performance.now()
    try {
      const res = await stepProc(pid, proc, step.signal, slices?.next(sliced))
      if (stopped) return { action: 'stopped' }
      if (res?.stepped) slices?.took(sliced, res.proc, performance.now() - started)
      if (res?.stepped) {
        stepsTaken += 1
        burstSteps += 1
        lastSteppedStep = claimedStep
        status({ event: 'stepped', pid, step: res.proc?.step ?? null, stepsTaken, by })
      }
      if (res?.stepped && (res.yielded || waitsForAccount(res.proc, account)) && !stopped) schedule(0)
      else broadcast({ status: 'idle', step: res?.proc?.step ?? claimedStep })
      return { action: 'stepped', stepped: Boolean(res?.stepped), proc: res?.proc ?? null, stepsTaken }
    } catch (error) {
      if (stopped) return { action: 'stopped' }
      broadcast({ status: 'idle', step: claimedStep })
      if (step.signal.aborted) {
        // What interrupted it may be over already, and its wake found this step still here
        if (interrupts === 0) schedule(0)
        return { action: 'interrupted', step: claimedStep }
      }
      if (slices?.less(sliced, error)) { schedule(0); return { action: 'smaller', step: claimedStep } }
      if (overBudget(error) && killProc !== null) {
        await Promise.resolve(killProc(pid, proc)).catch(failure => report(failure, 'Stopping over-budget process'))
      }
      const failure = (error as CodedError)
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
    } finally {
      running = null
    }
  }

  async function interrupt(send: () => Promise<unknown>) {
    interrupts++
    running?.abort()
    try { await send() }
    finally {
      interrupts--
      if (interrupts === 0) schedule(0)
    }
  }

  let started = false
  function start() {
    if (started || stopped) return
    started = true
    if (signals?.available && typeof signals.subscribe === 'function') {
      void (async () => {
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
    running?.abort()
    broadcast({ status: 'idle' })
  }

  return {
    start,
    stop,
    tick,
    interrupt,
    notifyRemote,
    get stepsTaken() { return stepsTaken },
    get activeLease() { return remoteLease },
  }
}
