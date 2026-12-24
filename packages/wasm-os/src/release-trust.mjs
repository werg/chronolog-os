// SPDX-License-Identifier: MIT
// Browser-safe: which registry releases to install. A release is a fact in a signed
// `chronolog/registry` log; a build attestation is a `chronolog-attestation/v1` statement, signed
// with ML-DSA-65 by a builder who rebuilt the release's recipe and got the same package, which the
// registry reducer verifies before recording it. verifyRelease decides from that settled state:
// it does no cryptography of its own and trusts nothing a cache or the caller asserts.

import { principalOf } from './principal.mjs'

export const ATTESTATION_FORMAT = 'chronolog-attestation/v1'
/** A trust list names a key or its id. */
const KEY_OR_ID = /^(?:[0-9a-f]{64}|[0-9a-f]{3904})$/u

/**
 * One attestation as the registry records it.
 * @typedef {{ kind: 'build' | 'audit' | (string & {}), signer: string, verdict?: string, drvRef?: string | null, runtime?: string }} RegistryAttestation
 */
/**
 * A release as the `chronolog/registry` topic's `resolve` query returns it.
 * @typedef {object} RegistryEntry
 * @property {string} name
 * @property {string} version
 * @property {string} pkgRef
 * @property {string} publisher
 * @property {string} runtime
 * @property {string | null} [drvRef]
 * @property {string} [description]
 * @property {unknown} [describeSchema]
 * @property {boolean} [revoked]
 * @property {RegistryAttestation[]} [attestations]
 */
/** Whom `verifyRelease` trusts. @typedef {{ publishers?: string[], builders?: string[], quorum?: number }} ReleaseTrust */
/** @typedef {{ ok: boolean, reason: string | null, builders: string[] }} ReleaseVerdict */

/**
 * JSON with sorted object keys, as the reducer's `canonicalJson` writes it.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const fields = /** @type {Record<string, unknown>} */ (value)
  return `{${Object.keys(fields).filter(k => fields[k] !== undefined).sort()
    .map(k => `${JSON.stringify(k)}:${canonicalJson(fields[k])}`).join(',')}}`
}

/** The signed bytes of an attestation payload (the reducer's `chronolog/attestation/v1:` domain). */
/** @param {unknown} payload */
export function attestationMessage(payload) {
  return new TextEncoder().encode('chronolog/attestation/v1:' + canonicalJson(payload))
}

/**
 * A build attestation: `builder` rebuilt the recipe `drvRef` and produced package `outputRef`.
 * @param {{ outputRef: string, drvRef: string, runtime: string, narHash?: string | null }} build
 */
export function buildAttestationPayload({ outputRef, drvRef, runtime, narHash = null }) {
  return { format: ATTESTATION_FORMAT, kind: 'build', outputRef, drvRef, runtime, ...(narHash ? { narHash } : {}) }
}

/**
 * Whether a registry release must not be installed: revoked by its publisher, or audited as revoked
 * by anyone, which is how the registry's own `versions` query reports it. verifyRelease is stricter
 * about trust but counts only audits from trusted signers.
 * @param {Pick<RegistryEntry, 'revoked' | 'attestations'> | null | undefined} entry
 */
export function releaseRevoked(entry) {
  return Boolean(entry?.revoked || entry?.attestations?.some(a => a.kind === 'audit' && a.verdict === 'revoked'))
}

/**
 * Accept `release` (a settled `resolve` result) only if its publisher is one of `publishers`, it is
 * not revoked or audited as revoked by a trusted builder, and at least `quorum` distinct
 * `builders` attested a rebuild of the same recipe (`drvRef`) producing the same package.
 * Returns `{ ok, reason, builders }`.
 * @param {RegistryEntry | null | undefined} release
 * @param {ReleaseTrust} [trust]
 * @returns {ReleaseVerdict}
 */
export function verifyRelease(release, { publishers = [], builders = [], quorum = 0 } = {}) {
  const reject = (/** @type {string} */ reason) => ({ ok: false, reason, builders: [] })
  if (!release || typeof release.pkgRef !== 'string') return reject('release-missing')
  if (!Number.isSafeInteger(quorum) || quorum < 0) throw new Error('RELEASE_QUORUM_INVALID')
  for (const key of [...publishers, ...builders]) if (!KEY_OR_ID.test(key)) throw new Error('RELEASE_KEY_INVALID')
  const publisherIds = new Set(publishers.map(principalOf))
  if (!publisherIds.has(release.publisher)) return reject('untrusted-publisher')
  const attestations = Array.isArray(release.attestations) ? release.attestations : []
  const trusted = new Set(builders.map(principalOf))
  // An attestation carries the whole key that signed it
  const trusts = (/** @type {RegistryAttestation} */ a) => trusted.has(principalOf(a.signer))
  if (release.revoked || attestations.some(a => a.kind === 'audit' && a.verdict === 'revoked' &&
    (trusts(a) || publisherIds.has(principalOf(a.signer))))) return reject('revoked')
  const rebuilt = new Set(attestations.filter(a => a.kind === 'build' && trusts(a) &&
    a.drvRef === (release.drvRef ?? null) && a.runtime === release.runtime).map(a => a.signer))
  if (quorum > 0 && release.drvRef == null) return reject('no-recipe')
  if (rebuilt.size < quorum) return { ok: false, reason: 'rebuild-quorum', builders: [...rebuilt] }
  return { ok: true, reason: null, builders: [...rebuilt] }
}
