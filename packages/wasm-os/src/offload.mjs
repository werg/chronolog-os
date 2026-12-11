//! Unlock 5 — Zero-Trust Compute Offloading (`createComputeExecutor`).
//!
//! Lightweight clients (phones, thin browser tabs, agents) run with `policy: { mode: 'claims-only' }`
//! and submit commands using `attest: 'deferred', wait: false` (~2 ms, 0 bytes of Wasm fetched).
//! One or more fast executor peers (`mode: 'execute'`, `attest: 'deferred'` or `true`, optionally
//! accelerated with `createAutoJetRegistry()`) pull newly sequenced intents, execute each command
//! ONCE in settled global order, and publish signed execution claims + CAS outputs via
//! `publishAttestations()`. Clients converge with zero local Wasm execution, and any independent
//! verifier spot-checking claims catches a dishonest executor with cryptographic `derivationEvidence`.

/**
 * Create a compute-offloading executor loop for an `execute`-mode `LogApplicationSession`.
 */
export function createComputeExecutor(app, {
  pollMs = typeof app.onChange === 'function' ? null : 150,
  onPublished = null,
  onError = null,
} = {}) {
  let timer = null
  let unsubscribe = null
  let active = false
  let busy = false
  let dirty = false
  let ticks = 0
  let totalPublished = 0

  let publishingAttestations = false

  async function tick() {
    if (busy) {
      if (!publishingAttestations) dirty = true
      return { published: 0 }
    }
    busy = true
    dirty = false
    try {
      ticks++
      const syncRes = typeof app.session?.syncWithHost === 'function'
        ? await app.session.syncWithHost()
        : (await app.sync(), null)
      let extra = 0
      if (typeof app.session?.publishAttestations === 'function') {
        publishingAttestations = true
        try {
          extra = await app.session.publishAttestations()
        } finally {
          publishingAttestations = false
        }
      }
      if (extra > 0) {
        if (typeof app.session?.syncWithHost === 'function') await app.session.syncWithHost()
        else await app.sync()
      }
      const published = Number(syncRes?.pushedCount ?? 0) + Number(extra ?? 0)
      if (published > 0) {
        totalPublished += published
        if (onPublished) onPublished({ published, totalPublished })
      }
      return { published, totalPublished }
    } catch (err) {
      if (onError) onError(err)
      else throw err
      return { published: 0, error: err }
    } finally {
      busy = false
      if (active && dirty) {
        dirty = false
        queueMicrotask(() => { if (active) void tick().catch(() => {}) })
      }
    }
  }

  function start() {
    if (active) return
    active = true
    unsubscribe = app.onChange?.(() => { if (active) void tick().catch(() => {}) }) ?? null
    if (pollMs !== null) {
      timer = setInterval(() => { void tick().catch(() => {}) }, pollMs)
      if (typeof timer.unref === 'function') timer.unref()
    }
    void tick().catch(() => {})
  }

  function stop() {
    active = false
    unsubscribe?.()
    unsubscribe = null
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  return {
    tick,
    start,
    stop,
    stats: () => ({ ticks, totalPublished, active }),
  }
}

/**
 * Queue adapter for short-lived public compute workers. The host resolves every
 * log to a provisioned signer and service. Queue messages supply only a log ID.
 * A burst while work is in flight schedules one more sync behind existing jobs.
 * The queue owner acknowledges only after wake() resolves and can retry failures.
 */
export function createComputePool({
  targets, concurrency = 4, auditMode = false, jetRegistry, checkpointTrust = 'none',
  openWorker = async options => (await import('@chronolog/peer-session')).createComputeExecutor(options),
}) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || !Array.isArray(targets) || !targets.length ||
      !['none', 'admins'].includes(checkpointTrust) || typeof auditMode !== 'boolean') throw new Error('COMPUTE_POOL_INVALID')
  const trusted = new Map()
  for (const target of targets) {
    const { logId, domains } = target.genesis
    if (!logId || trusted.has(logId)) throw new Error('COMPUTE_DUPLICATE_LOG')
    if (!domains.length || domains.some(d => d.label !== 'public')) throw new Error('COMPUTE_PRIVATE_DOMAIN_UNSUPPORTED')
    trusted.set(logId, target)
  }
  const waiting = new Map()
  const active = new Set()
  let closing
  async function run(logId) {
    const worker = await openWorker({
      targets: [trusted.get(logId)], syncIntervalMs: 0, auditMode, checkpointTrust, jetRegistry,
    })
    try {
      const [status] = await worker.sync()
      if (status?.logId !== logId) throw new Error('COMPUTE_WRONG_LOG')
      return status
    } finally { await worker.close() }
  }
  function pump() {
    for (const [logId, work] of waiting) {
      if (active.size >= concurrency) break
      if (active.has(logId)) continue
      waiting.delete(logId)
      active.add(logId)
      void run(logId).then(work.resolve, work.reject).finally(() => {
        active.delete(logId)
        pump()
      })
    }
    if (!active.size && !waiting.size) closing?.resolve()
  }
  function wake(logId) {
    if (closing) return Promise.reject(new Error('COMPUTE_CLOSED'))
    if (!trusted.has(logId)) return Promise.reject(new Error('COMPUTE_UNKNOWN_LOG'))
    if (waiting.has(logId)) return waiting.get(logId).promise
    const work = Promise.withResolvers()
    waiting.set(logId, work)
    pump()
    return work.promise
  }
  return {
    wake,
    stats: () => ({ active: active.size, queued: waiting.size, closed: Boolean(closing) }),
    close() {
      closing ??= Promise.withResolvers()
      pump()
      return closing.promise
    },
  }
}
