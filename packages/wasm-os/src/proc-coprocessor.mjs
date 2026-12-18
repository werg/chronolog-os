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

const PID_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/u
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export const PROC_ACTIVITY_FORMAT = 'chronolog-proc-activity/v1'
export const procActivityTopic = pid => `os-proc-activity:${pid}`

/** Deterministic small backup delay in [40, 200] ms derived from `(peerId, step)` to prevent takeover thundering herds. */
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
 */
export function processLiveStatus(proc, { deviceKey = null } = {}) {
  if (!record(proc)) return { state: 'missing', cooperative: false, waitingForOtherOwner: false, owner: null, httpRequest: null }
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
 * Deterministic cross-peer coprocessor for any shared `chronolog/proc-tree` process.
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
} = {}) {
  if (!PID_RE.test(pid ?? '')) {
    throw Object.assign(new Error('Invalid process id.'), { code: 'proc:invalid_pid' })
  }
  let stopped = false
  let stepping = false
  let stepsTaken = 0
  let lastSteppedStep = -1
  let remoteLease = null // { peerId, by, step, leaseUntil }
  let wakeTimer = null
  const abortController = new AbortController()

  function clearWake() {
    if (wakeTimer !== null) { clearTimeout(wakeTimer); wakeTimer = null }
  }

  function broadcast(payload) {
    if (!signals?.available || typeof signals.send !== 'function') return
    void Promise.resolve().then(() => signals.send({
      topic: signalTopic,
      payload: { format: signalFormat, pid, peerId, by, ...payload },
    })).catch(error => onError(error, 'Sending process activity'))
  }

  function notifyRemote(payload) {
    if (!record(payload) || payload.format !== signalFormat || payload.pid !== pid) return
    if (payload.peerId === peerId) return
    if (payload.status === 'stepping' && Number.isSafeInteger(payload.step)) {
      remoteLease = {
        peerId: String(payload.peerId ?? ''),
        by: String(payload.by ?? 'someone'),
        step: payload.step,
        leaseUntil: Number.isFinite(payload.leaseUntil) ? payload.leaseUntil : now() + leaseMs,
      }
      onStatus?.({ event: 'peer-stepping', pid, step: payload.step, by: remoteLease.by, peerId: remoteLease.peerId })
    } else if (payload.status === 'idle' || payload.status === 'handoff') {
      if (remoteLease && (!payload.peerId || remoteLease.peerId === payload.peerId)) remoteLease = null
      if (!stopped) schedule(0)
    }
  }

  function backgroundTick() {
    void tick().catch(error => { if (!stopped) onError(error, 'Advancing process') })
  }

  function schedule(delayMs) {
    if (stopped) return
    clearWake()
    wakeTimer = setTimeout(() => { wakeTimer = null; backgroundTick() }, Math.max(0, delayMs))
  }

  async function tick() {
    if (stopped || stepping) return { action: 'busy' }
    stepping = true
    try {
      return await advance()
    } finally {
      stepping = false
    }
  }

  async function advance() {
    const proc = await getProc(pid)
    if (stopped) return { action: 'stopped' }
    if (!proc || proc.status !== 'yielded') {
      remoteLease = null
      onStatus?.({ event: 'settled', pid, status: proc?.status ?? 'missing', step: proc?.step ?? null })
      return { action: 'settled', proc }
    }
    if (stepsTaken >= maxQuanta) {
      onStatus?.({ event: 'budget', pid, step: proc.step, stepsTaken })
      return { action: 'budget', proc }
    }
    const t = now()
    if (remoteLease && remoteLease.step === proc.step && t < remoteLease.leaseUntil) {
      const waitMs = (remoteLease.leaseUntil - t) + coprocessBackupDelayMs(peerId, proc.step)
      schedule(waitMs)
      return { action: 'deferred', by: remoteLease.by, step: proc.step, waitMs }
    }
    if (mode === 'relay' && lastSteppedStep === proc.step - 1 && !remoteLease) {
      lastSteppedStep = -1
      broadcast({ status: 'handoff', step: proc.step })
      schedule(relayHandOffMs)
      return { action: 'handoff', step: proc.step }
    }
    const claimedStep = proc.step
    broadcast({ status: 'stepping', step: claimedStep, leaseUntil: now() + leaseMs })
    try {
      const res = await stepProc(pid, proc, abortController.signal)
      if (res?.stepped) {
        stepsTaken += 1
        lastSteppedStep = claimedStep
        onStatus?.({ event: 'stepped', pid, step: res.proc?.step ?? null, stepsTaken, by })
      }
      if (res?.yielded && !stopped) schedule(0)
      else broadcast({ status: 'idle', step: res?.proc?.step ?? claimedStep })
      return { action: 'stepped', stepped: Boolean(res?.stepped), proc: res?.proc ?? null, stepsTaken }
    } catch (error) {
      if (isStaleError(error)) {
        if (!stopped) schedule(0)
        return { action: 'converged', step: claimedStep }
      }
      if (isAbortedError(error)) return { action: 'stopped' }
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
          if (!abortController.signal.aborted) onError(error, 'Receiving process activity')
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
