// SPDX-License-Identifier: MIT
// Browser-safe: which registry releases to install. A release is a fact in a signed
// `chronolog/registry` log; a build attestation is a `chronolog-attestation/v1` statement, signed
// with ML-DSA-65 by a builder who rebuilt the release's recipe and got the same package, which the
// registry reducer verifies before recording it. verifyRelease decides from that settled state:
// it does no cryptography of its own and trusts nothing a cache or the caller asserts.

export const ATTESTATION_FORMAT = 'chronolog-attestation/v1'
const KEY = /^[0-9a-f]{3904}$/u

/** JSON with sorted object keys, as the reducer's `canonicalJson` writes it. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.keys(value).filter(k => value[k] !== undefined).sort()
    .map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

/** The signed bytes of an attestation payload (the reducer's `chronolog/attestation/v1:` domain). */
export function attestationMessage(payload) {
  return new TextEncoder().encode('chronolog/attestation/v1:' + canonicalJson(payload))
}

/** A build attestation: `builder` rebuilt the recipe `drvRef` and produced package `outputRef`. */
export function buildAttestationPayload(/** @type {{ outputRef?: any, drvRef?: any, runtime?: any, narHash?: any }} */ { outputRef, drvRef, runtime, narHash = null }) {
  return { format: ATTESTATION_FORMAT, kind: 'build', outputRef, drvRef, runtime, ...(narHash ? { narHash } : {}) }
}

/**
 * Whether a registry release must not be installed: revoked by its publisher, or audited as revoked
 * by anyone, which is how the registry's own `versions` query reports it. verifyRelease is stricter
 * about trust but counts only audits from trusted signers.
 */
export function releaseRevoked(entry) {
  return Boolean(entry?.revoked || entry?.attestations?.some(a => a.kind === 'audit' && a.verdict === 'revoked'))
}

/**
 * Accept `release` (a settled `resolve` result) only if its publisher is one of `publishers`, it is
 * not revoked or audited as revoked by a trusted builder, and at least `quorum` distinct
 * `builders` attested a rebuild of the same recipe (`drvRef`) producing the same package.
 * Returns `{ ok, reason, builders }`.
 */
export function verifyRelease(release, /** @type {{ publishers?: any[], builders?: any[], quorum?: number }} */ { publishers = [], builders = [], quorum = 0 } = {}) {
  const reject = reason => ({ ok: false, reason, builders: [] })
  if (!release || typeof release.pkgRef !== 'string') return reject('release-missing')
  if (!Number.isSafeInteger(quorum) || quorum < 0) throw new Error('RELEASE_QUORUM_INVALID')
  for (const key of [...publishers, ...builders]) if (!KEY.test(key)) throw new Error('RELEASE_KEY_INVALID')
  if (!publishers.includes(release.publisher)) return reject('untrusted-publisher')
  const attestations = Array.isArray(release.attestations) ? release.attestations : []
  const trusted = new Set(builders)
  if (release.revoked || attestations.some(a => a.kind === 'audit' && a.verdict === 'revoked' &&
    (trusted.has(a.signer) || publishers.includes(a.signer)))) return reject('revoked')
  const rebuilt = new Set(attestations.filter(a => a.kind === 'build' && trusted.has(a.signer) &&
    a.drvRef === (release.drvRef ?? null) && a.runtime === release.runtime).map(a => a.signer))
  if (quorum > 0 && release.drvRef == null) return reject('no-recipe')
  if (rebuilt.size < quorum) return { ok: false, reason: 'rebuild-quorum', builders: [...rebuilt] }
  return { ok: true, reason: null, builders: [...rebuilt] }
}
