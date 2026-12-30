// SPDX-License-Identifier: MIT
// Portable leaf: OS topic naming and settlement policy (zero `@chronolog/peer-session` root or reducer imports).
import { principalOf } from '@chronolog/peer-session/canonical'

/** a policy with signers (never `'none'`) */
export type OsSettlementPolicy = Exclude<import('@chronolog/peer-session').SettlementPolicy, 'none'>

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const SETTLEMENT_TIMING_OPTIONS = new Set(['quietMs', 'intervalMs', 'maxFutureSkewMs', 'equivocators', 'settles', 'closingEveryMs'])

export function osTopic(name: unknown): string {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error(`OS_NAME_INVALID:${name}`)
  return `os/${name}`
}

/**
 * Self-hosted or serverless settlement: the log's owner and admin devices vote on it (majority),
 * so no service is trusted. Nothing becomes final while too few of them are online, which only
 * delays transactions that opt into finality (registry claims). `osSettlement`
 * falls back to it only when the host offers no voter key.
 */
export const OWNER_SETTLEMENT: OsSettlementPolicy = Object.freeze({
  signers: Object.freeze({ roles: Object.freeze((['owner', 'admin'] as const)) }),
  quorum: 'majority',
})

/**
 * Settlement for a log (or a domain) that hosts an OS: pass the result as `createLog`'s `finality` or
 * as the `order` of a topic's settings.
 *
 * A host that votes (`info.voterId`, e.g. a Tendriller page service) is the notary by default: it
 * votes alone, only when the log changed, so finality never depends on the owner being online.
 * The log does not depend on it: its order is authored, and with no voter this returns
 * `OWNER_SETTLEMENT`. `overrides` adjusts when votes are given (tests vote soon).
 */
export function osSettlement(info?: { voterId?: string } | null, overrides: Omit<Partial<OsSettlementPolicy>, 'signers' | 'quorum'> = {}): OsSettlementPolicy {
  const voter = info?.voterId
  if (typeof voter !== 'string' || !voter) return Object.keys(overrides).length ? { ...OWNER_SETTLEMENT, ...overrides } : OWNER_SETTLEMENT
  for (const key of Object.keys(overrides)) {
    if (!SETTLEMENT_TIMING_OPTIONS.has(key)) throw new Error(`OPTION_UNKNOWN:${key} (notaryPolicy)`)
  }
  return ({ ...overrides, signers: { keys: [principalOf(voter)] }, quorum: 1 } as OsSettlementPolicy)
}
