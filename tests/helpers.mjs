import assert from 'node:assert/strict'
import { createLog, createLogIdentity, LogApplicationSession, LogService, notaryPolicy } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { osBuiltins } from '../packages/vm/src/db.mjs'
import { bindOsTopic } from '../packages/wasm-os/src/os-browser.mjs'

/** The `derive` option of `LogApplicationSession.open`: how a replica treats derivation claims (`policy`, `attest`). */
/** @typedef {NonNullable<Parameters<typeof LogApplicationSession.open>[0]['derive']>} DeriveOptions */
/** A derivation policy: `{ mode: 'execute' }`, or trust/claims-only with `trustedSigners` and `threshold`. */
/** @typedef {NonNullable<DeriveOptions['policy']>} DerivePolicy */
/** An open log. @typedef {Awaited<ReturnType<typeof LogApplicationSession.open>>} OsApp */

/**
 * What a `wasi-proc-v3` run records as its `output` (`executeWasiProcV3(...).output`, which the
 * package types as plain JSON): its exit and streams, the drive writes as `commands`, its usage,
 * or `rejected` where the run was refused.
 * @typedef {{ exitCode?: number, stdout?: string, stderr?: string, stdoutRef?: string, stderrRef?: string, cwd?: string,
 *   rejected?: string, commands?: { command: string, arguments: any }[], writes?: Record<string, any[]>, usage?: any }} WasiRunOutput
 */

/** The drive and a database, bound as an OS binds them; `os/dev` names the drive policy's accounts. */
const TEST_TOPICS = ['vfs', 'db', 'os/dev']

/**
 * Let keys that never joined write to a domain as guests (`tx.guest`): a grant to `@anyone` (or
 * `@signed-in`) below the page, of a `guest` role that only writes (Chronolog's grants replace
 * `guest_writes`). Guests decide no derivations unless `decide`: a grant of a `decider` role, whose
 * only capability is `decide`, on the page, where replicas judge a claim (it gives no write there,
 * so a visitor stays a guest; grants replace `derivation_deciders`).
 */
export async function openGuestWrites(/** @type {OsApp} */ app, { who = 'anyone', domain = 'os', decide = false } = {}) {
  const roles = new Set(app.roles().map(r => r.name))
  if (!roles.has('guest')) await app.defineRole('guest', { label: 'Guest writer', caps: ['write'] })
  await app.grant({ subject: '@' + who, role: 'guest', target: 'domain:' + domain })
  if (!decide) return
  if (!roles.has('decider')) await app.defineRole('decider', { label: 'Decides derivations', caps: ['decide'] })
  await app.grant({ subject: '@' + who, role: 'decider' })
}

/** Settlement window of the test logs: long enough for a write to reach the signer on a loaded machine. */
export const TEST_SLACK_MS = 2_500

/**
 * Test logs settle on the in-process service's anchors with a short window, so a test that
 * waits for `finalized()` or reads final state does not wait Chronolog's default 10 minutes.
 * Production OS logs use osSettlement (the host's notary, or OWNER_SETTLEMENT without one) and a two-minute window.
 */
export const quickSettlement = (/** @type {Pick<LogService, 'info'>} */ host) => notaryPolicy(host.info().anchorKeyHex, { slackMs: TEST_SLACK_MS, intervalMs: 0 })

/**
 * A settlement whose only signer is a key nobody holds: no write ever becomes final. A log on it
 * shows which operations still complete, as every OS operation must, without waiting for finality.
 */
export const neverAnchors = () => notaryPolicy(createLogIdentity().publicKeyHex, { slackMs: 120_000, intervalMs: 10_000 })

/**
 * `promise`, or a failed `witness` assertion if it is still pending after `ms`: a wait for finality never ends.
 * @template T
 * @param {T | PromiseLike<T>} promise @param {string} witness
 * @returns {Promise<T>}
 */
export async function promptly(promise, witness, ms = 60_000) {
  let timer = /** @type {ReturnType<typeof setTimeout> | undefined} */ (undefined)
  try {
    return await Promise.race([promise, /** @type {Promise<never>} */ (new Promise((_, reject) => {
      timer = setTimeout(() => { try { assert.fail(witness) } catch (error) { reject(error) } }, ms)
    }))])
  } finally {
    clearTimeout(timer)
  }
}

export async function createOsTestSession(/** @type {{ host?: any, identity?: any, genesis?: any }} */ { host: existingHost, identity: existingIdentity, genesis: existingGenesis } = {}) {
  const host = existingHost ?? new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = existingIdentity ?? createLogIdentity()
  const genesis = existingGenesis ?? await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'alice',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: TEST_TOPICS }],
  })
  const app = await LogApplicationSession.open({
    genesis,
    identity,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    builtins: osBuiltins(),
  })
  // A device joining an existing page reads only once its checkpoint is installed
  await app.caughtUp()
  if (!existingGenesis) {
    for (const topic of ['vfs', 'db']) await bindOsTopic(app, topic, { accountsTopic: 'os/dev', sync: false })
    await app.sync()
  }
  return { host, identity, genesis, app }
}
