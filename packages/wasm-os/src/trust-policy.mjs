// SPDX-License-Identifier: MIT
export const DEFAULT_TRUST_POLICY = 'reproducible-quorum'
export const TRUST_POLICIES = Object.freeze([
  { mode: 'local-only', label: 'Local builds only' },
  { mode: 'reproducible-quorum', label: 'Reproducible builder quorum' },
  { mode: 'signed-channel', label: 'Trusted publisher on a subscribed channel' },
  { mode: 'optimistic-audit', label: 'Sandbox now, audit in background' },
].map(Object.freeze))

const identifier = value => typeof value === 'string' && value.length > 0 && value.trim() === value
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
const revoked = entry => entry?.revoked === true || entry?.verdict === 'revoked'

export function normalizeTrustPolicy(policy = DEFAULT_TRUST_POLICY) {
  const mode = typeof policy === 'string' ? policy : policy?.mode
  if (!TRUST_POLICIES.some(item => item.mode === mode)) throw new Error('TRUST_POLICY_INVALID')
  if (mode === 'reproducible-quorum') {
    const k = policy.k === undefined ? 2 : policy.k
    if (!Number.isSafeInteger(k) || k < 1) throw new Error('TRUST_QUORUM_INVALID')
    return { mode, k }
  }
  if (mode === 'signed-channel') {
    const channels = policy.channels === undefined ? [] : policy.channels
    if (!Array.isArray(channels)) throw new Error('TRUST_CHANNEL_INVALID')
    return { mode, channels: channels.map(channel => {
      const { logId, topic = 'packages', publisher } = channel ?? {}
      if (![logId, topic, publisher].every(identifier)) throw new Error('TRUST_CHANNEL_INVALID')
      return { logId, topic, publisher }
    }) }
  }
  return { mode }
}

/**
 * The caller supplies the requested drvHash and the digest of the bytes it actually read.
 * Only attestations are untrusted cache evidence. Context comes from the host, never the
 * cache: current settled release, revocations and verified $builders challenges, local
 * build and sandbox observations. Synchronous verifiers authenticate the signed binding
 * and canonical signer identity (including independent builder membership). A release
 * verifier must also check inclusion on the specified chronolog/registry log and topic.
 */
export function evaluateArtifactTrust({ drvHash, outputSha256, attestations = [] }, {
  policy, origin, localBuild, verifyBuilder, verifyPublisher, release,
  revokedBuilders = [], verifiedChallenges = [], sandboxedAbi,
} = {}) {
  const { mode, k, channels } = normalizeTrustPolicy(policy)
  const binding = Object.freeze({ drvHash, outputSha256 })
  const matches = proof => proof?.drvHash === drvHash && proof.outputSha256 === outputSha256
  const reject = (reason, quarantined = false) => ({ accepted: false, reason, quarantined, auditRequired: false })
  const accept = { accepted: true, auditRequired: false }
  if (!digest(drvHash) || !digest(outputSha256)) return reject('invalid-digest')
  if (mode === 'local-only') {
    return origin === 'local' && matches(localBuild) ? accept : reject('local-build-required')
  }
  if (!Array.isArray(verifiedChallenges) || !Array.isArray(revokedBuilders)) return reject('invalid-evidence')
  if (verifiedChallenges.some(fault => fault?.drvHash === drvHash &&
      (mode === 'reproducible-quorum' || fault.outputSha256 === undefined || matches(fault)))) {
    return reject('verified-fault', true)
  }
  if (mode === 'signed-channel') {
    if (!matches(release) || release.format !== 'chronolog/registry' ||
        !channels.some(c => c.logId === release.logId && c.topic === release.topic && c.publisher === release.publisher)) {
      return reject('untrusted-channel')
    }
    if (revoked(release) || release.attestations?.some(revoked)) return reject('revoked-release')
    return verifyPublisher?.(release, binding) === true ? accept : reject('unverified-publisher')
  }
  if (mode === 'optimistic-audit' && sandboxedAbi !== 'wasi-proc-v3') return reject('sandbox-required')
  if (!Array.isArray(attestations)) return reject('invalid-evidence')
  const signers = new Set()
  for (const proof of attestations) {
    if (!matches(proof)) return reject('mismatched-build')
    const key = proof.builderKey
    if (!identifier(key) || signers.has(key)) return reject('invalid-builder')
    if (revoked(proof) || revokedBuilders.includes(key)) return reject('revoked-builder')
    if (verifyBuilder?.(proof, binding) !== true) return reject('unverified-builder')
    signers.add(key)
  }
  if (signers.size < (k ?? 1)) return reject('insufficient-builders')
  if (mode === 'reproducible-quorum') return accept
  return {
    accepted: true, auditRequired: true,
    auditJob: { kind: 'rebuild', ...binding, builderKeys: [...signers].sort() },
  }
}
