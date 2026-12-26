import assert from 'node:assert/strict'
import { createLog, createLogIdentity, LogApplicationSession, LogService, notaryPolicy } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { osBuiltins } from '../packages/wasm-os/src/sql.ts'
import { bindOsTopic } from '../packages/wasm-os/src/os-browser.ts'

/** The `derive` option of `LogApplicationSession.open`: how a replica treats derivation claims (`policy`, `attest`). */
export type DeriveOptions = NonNullable<Parameters<typeof LogApplicationSession.open>[0]['derive']>
/** A derivation policy: `{ mode: 'execute' }`, or trust/claims-only with `trustedSigners` and `threshold`. */
export type DerivePolicy = NonNullable<DeriveOptions['policy']>
/** An open log. */
export type OsApp = Awaited<ReturnType<typeof LogApplicationSession.open>>

/**
 * What a `wasi-proc-v3` run records as its `output` (`executeWasiProcV3(...).output`, which the
 * package types as plain JSON): its exit and streams, the drive writes as `commands`, its usage,
 * or `rejected` where the run was refused.
 */
export type WasiRunOutput = { exitCode?: number, stdout?: string, stderr?: string, stdoutRef?: string, stderrRef?: string, cwd?: string,
   rejected?: string, commands?: { command: string, arguments: Record<string, unknown> }[], writes?: Record<string, unknown[]>, usage?: Record<string, number> }

/** The drive and a database, bound as an OS binds them; `os/dev` names the drive policy's accounts. */
const TEST_TOPICS = ['vfs', 'db', 'os/dev']

/**
 * Let keys that never joined write to a domain as guests (`tx.guest`): a grant to `@anyone` (or
 * `@signed-in`) below the page, of a `guest` role that only writes (Chronolog's grants replace
 * `guest_writes`). Guests decide no derivations unless `decide`: a grant of a `decider` role, whose
 * only capability is `decide`, on the page, where replicas judge a claim (it gives no write there,
 * so a visitor stays a guest; grants replace `derivation_deciders`).
 */
export async function openGuestWrites(app: OsApp, { who = 'anyone', domain = 'os', decide = false } = {}) {
  const roles = new Set(app.roles().map(r => r.name))
  if (!roles.has('guest')) await app.defineRole('guest', { label: 'Guest writer', caps: ['write'] })
  await app.grant({ subject: '@' + who, role: 'guest', target: 'domain:' + domain })
  if (!decide) return
  if (!roles.has('decider')) await app.defineRole('decider', { label: 'Decides derivations', caps: ['decide'] })
  await app.grant({ subject: '@' + who, role: 'decider' })
}

/** How long the voter of a test log waits after the last entry: long enough for a write to reach it on a loaded machine. */
export const TEST_QUIET_MS = 2_500

/**
 * Test logs settle on the in-process service's votes, given soon, so a test that waits for
 * `finalized()` or reads final state does not wait. Production OS logs use osSettlement (the
 * host's notary, or OWNER_SETTLEMENT without one).
 */
export const quickSettlement = (host: Pick<LogService, 'info'>) => notaryPolicy(host.info().voterId, { quietMs: TEST_QUIET_MS, intervalMs: TEST_QUIET_MS })

/**
 * A settlement whose only signer is a key nobody holds: no write ever becomes final. A log on it
 * shows which operations still complete, as every OS operation must, without waiting for finality.
 */
export const neverAnchors = () => notaryPolicy(createLogIdentity().id)

/** `promise`, or a failed `witness` assertion if it is still pending after `ms`: a wait for finality never ends. */
export async function promptly<T>(promise: T | PromiseLike<T>, witness: string, ms = 60_000): Promise<T> {
  let timer = (undefined as ReturnType<typeof setTimeout> | undefined)
  try {
    return await Promise.race([promise, (new Promise((_, reject) => {
      timer = setTimeout(() => { try { assert.fail(witness) } catch (error) { reject(error) } }, ms)
    }) as Promise<never>)])
  } finally {
    clearTimeout(timer)
  }
}

export async function createOsTestSession({
  host: existingHost,
  identity: existingIdentity,
  genesis: existingGenesis,
}: {
  host?: LogService
  identity?: ReturnType<typeof createLogIdentity>
  genesis?: Awaited<ReturnType<typeof createLog>>
} = {}) {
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
