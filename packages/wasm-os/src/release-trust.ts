// SPDX-License-Identifier: MIT
// Browser-safe: which registry releases to install. A release is a fact in a signed
// `chronolog/registry` log; a build attestation is a `chronolog-attestation/v1` statement, signed
// with ML-DSA-65 by a builder who rebuilt the release's recipe and got the same package, which the
// registry reducer verifies before recording it. verifyRelease decides from that settled state:
// it does no cryptography of its own and trusts nothing a cache or the caller asserts.

import { canonicalJson } from './internal/util.ts'
import { principalOf } from './principal.ts'

export { canonicalJson }

export const ATTESTATION_FORMAT = 'chronolog-attestation/v1'
/** A trust list names a key or its id. */
const KEY_OR_ID = /^(?:[0-9a-f]{64}|[0-9a-f]{3904})$/u
const HEX_64 = /^[0-9a-f]{64}$/u
const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u

/** One attestation as the registry records it. */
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
  sp1VkHash?: string | null
  compileProofRef?: string | null
  propertyVerdict?: 'passed-bounded' | 'refuted' | 'inconclusive' | null
  envRoot?: string | null
}
/** Whom `verifyRelease` trusts. */
export type ReleaseTrust = {
  publishers?: string[]
  builders?: string[]
  quorum?: number
  requireSp1Vk?: boolean
  requireCompileProof?: boolean
  requirePassingPropertyCheck?: boolean
  allowedEnvRoots?: readonly string[]
}
export type ReleaseVerdict = { ok: boolean, reason: string | null, builders: string[] }

/** The signed bytes of an attestation payload (the reducer's `chronolog/attestation/v1:` domain). */
export function attestationMessage(payload: unknown) {
  return new TextEncoder().encode('chronolog/attestation/v1:' + canonicalJson(payload))
}

/** A build attestation: `builder` rebuilt the recipe `drvRef` and produced package `outputRef`. */
export function buildAttestationPayload({ outputRef, drvRef, runtime, narHash = null }: { outputRef: string, drvRef: string, runtime: string, narHash?: string | null }) {
  return { format: ATTESTATION_FORMAT, kind: 'build', outputRef, drvRef, runtime, ...(narHash ? { narHash } : {}) }
}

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
export function verifyRelease(release: RegistryEntry | null | undefined, {
  publishers = [],
  builders = [],
  quorum = 0,
  requireSp1Vk = false,
  requireCompileProof = false,
  requirePassingPropertyCheck = false,
  allowedEnvRoots,
}: ReleaseTrust = {}): ReleaseVerdict {
  const reject = (reason: string) => ({ ok: false, reason, builders: [] })
  if (!release || typeof release.pkgRef !== 'string') return reject('release-missing')
  if (!Number.isSafeInteger(quorum) || quorum < 0) throw new Error('RELEASE_QUORUM_INVALID')
  for (const key of [...publishers, ...builders]) if (!KEY_OR_ID.test(key)) throw new Error('RELEASE_KEY_INVALID')
  const publisherIds = new Set(publishers.map(principalOf))
  if (!publisherIds.has(release.publisher)) return reject('untrusted-publisher')
  const attestations = Array.isArray(release.attestations) ? release.attestations : []
  const trusted = new Set(builders.map(principalOf))
  const isValidSigner = (signer: unknown): signer is string => typeof signer === 'string' && KEY_OR_ID.test(signer)
  // An attestation carries the whole key (or principal id) that signed it
  const trusts = (a: RegistryAttestation) => Boolean(a && isValidSigner(a.signer) && trusted.has(principalOf(a.signer)))
  const isPublisher = (a: RegistryAttestation) => Boolean(a && isValidSigner(a.signer) && publisherIds.has(principalOf(a.signer)))
  if (release.revoked || attestations.some(a => a?.kind === 'audit' && a.verdict === 'revoked' &&
    (trusts(a) || isPublisher(a)))) return reject('revoked')
  if (release.propertyVerdict === 'refuted') return reject('property-refuted')
  if (requirePassingPropertyCheck && release.propertyVerdict !== 'passed-bounded') return reject('property-unverified')
  if (requireSp1Vk && !HEX_64.test(release.sp1VkHash ?? '')) return reject('missing-sp1-vk')
  if (requireCompileProof && !CAS_REF_RE.test(release.compileProofRef ?? '')) return reject('missing-compile-proof')
  if (allowedEnvRoots !== undefined && (typeof release.envRoot !== 'string' || !allowedEnvRoots.includes(release.envRoot))) {
    return reject('untrusted-env-root')
  }
  const rebuiltByPrincipal = new Map<string, string>()
  for (const a of attestations) {
    if (a?.kind === 'build' && trusts(a) && a.drvRef === (release.drvRef ?? null) && a.runtime === release.runtime) {
      const id = principalOf(a.signer)
      if (!rebuiltByPrincipal.has(id)) rebuiltByPrincipal.set(id, a.signer)
    }
  }
  const rebuilt = [...rebuiltByPrincipal.values()]
  if (quorum > 0 && release.drvRef == null) return reject('no-recipe')
  if (rebuilt.length < quorum) return { ok: false, reason: 'rebuild-quorum', builders: rebuilt }
  return { ok: true, reason: null, builders: rebuilt }
}
