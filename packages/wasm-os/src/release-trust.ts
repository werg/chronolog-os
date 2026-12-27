// SPDX-License-Identifier: MIT
// Browser-safe: which registry releases to install. A release is a fact in a signed
// `chronolog/registry` log. A builder who rebuilt the release's recipe and got the same package says
// so there with the command `attest`, and the registry keeps the id of whoever wrote it. verifyRelease
// decides from that settled state: it does no cryptography of its own and trusts nothing a cache or
// the caller asserts.

import { canonicalJson } from './internal/util.ts'
import { principalOf } from './principal.ts'

export { canonicalJson }

/** A trust list names a key or its id. */
const KEY_OR_ID = /^(?:[0-9a-f]{64}|[0-9a-f]{3904})$/u

/** What somebody said of a package, as the registry records it. `signer`: their id. */
export type RegistryAttestation = { kind: 'build' | 'audit' | (string & {}), signer: string, verdict?: string, drvRef?: string | null, runtime?: string }
/** A release as the `chronolog/registry` topic's `resolve` query returns it. */
export interface RegistryEntry {
  name: string
  version: string
  pkgRef: string
  publisher: string
  runtime: string
  drvRef?: string | null
  description?: string
  describeSchema?: unknown
  revoked?: boolean
  attestations?: RegistryAttestation[]
}
/** Whom `verifyRelease` trusts. */
export type ReleaseTrust = { publishers?: string[], builders?: string[], quorum?: number }
export type ReleaseVerdict = { ok: boolean, reason: string | null, builders: string[] }

/**
 * Whether a registry release must not be installed: revoked by its publisher, or audited as revoked
 * by anyone, which is how the registry's own `versions` query reports it. verifyRelease is stricter
 * about trust but counts only audits from trusted signers.
 */
export function releaseRevoked(entry: Pick<RegistryEntry, 'revoked' | 'attestations'> | null | undefined) {
  return Boolean(entry?.revoked || entry?.attestations?.some(a => a.kind === 'audit' && a.verdict === 'revoked'))
}

/**
 * Accept `release` (a settled `resolve` result) only if its publisher is one of `publishers`, it is
 * not revoked or audited as revoked by a trusted builder, and at least `quorum` distinct
 * `builders` attested a rebuild of the same recipe (`drvRef`) producing the same package.
 * Returns `{ ok, reason, builders }`.
 */
export function verifyRelease(release: RegistryEntry | null | undefined, { publishers = [], builders = [], quorum = 0 }: ReleaseTrust = {}): ReleaseVerdict {
  const reject = (reason: string) => ({ ok: false, reason, builders: [] })
  if (!release || typeof release.pkgRef !== 'string') return reject('release-missing')
  if (!Number.isSafeInteger(quorum) || quorum < 0) throw new Error('RELEASE_QUORUM_INVALID')
  for (const key of [...publishers, ...builders]) if (!KEY_OR_ID.test(key)) throw new Error('RELEASE_KEY_INVALID')
  const publisherIds = new Set(publishers.map(principalOf))
  if (!publisherIds.has(release.publisher)) return reject('untrusted-publisher')
  const attestations = Array.isArray(release.attestations) ? release.attestations : []
  const trusted = new Set(builders.map(principalOf))
  const trusts = (a: RegistryAttestation) => trusted.has(principalOf(a.signer))
  if (release.revoked || attestations.some(a => a.kind === 'audit' && a.verdict === 'revoked' &&
    (trusts(a) || publisherIds.has(principalOf(a.signer))))) return reject('revoked')
  const rebuilt = new Set(attestations.filter(a => a.kind === 'build' && trusts(a) &&
    a.drvRef === (release.drvRef ?? null) && a.runtime === release.runtime).map(a => a.signer))
  if (quorum > 0 && release.drvRef == null) return reject('no-recipe')
  if (rebuilt.size < quorum) return { ok: false, reason: 'rebuild-quorum', builders: [...rebuilt] }
  return { ok: true, reason: null, builders: [...rebuilt] }
}
