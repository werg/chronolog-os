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
  pollMs = 150,
  onPublished = null,
  onError = null,
} = {}) {
  let timer = null
  let busy = false
  let ticks = 0
  let totalPublished = 0

  async function tick() {
    if (busy) return { published: 0 }
    busy = true
    try {
      ticks++
      const syncRes = typeof app.session?.syncWithHost === 'function'
        ? await app.session.syncWithHost()
        : (await app.sync(), null)
      const extra = typeof app.session?.publishAttestations === 'function' ? await app.session.publishAttestations() : 0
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
    }
  }

  function start() {
    if (timer !== null) return
    timer = setInterval(() => { void tick() }, pollMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  function stop() {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  return {
    tick,
    start,
    stop,
    stats: () => ({ ticks, totalPublished, active: timer !== null }),
  }
}
