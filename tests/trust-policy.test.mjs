// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { canonicalJson, createLogIdentity, signMLDSA65Sync, verifyMLDSA65Sync } from '@chronolog/peer-session'
import { DEFAULT_TRUST_POLICY, TRUST_POLICIES, normalizeTrustPolicy, evaluateArtifactTrust } from '../packages/wasm-os/src/trust-policy.mjs'

const artifact = { drvHash: 'a'.repeat(64), outputSha256: 'b'.repeat(64) }
const other = 'c'.repeat(64)
const keys = new Map(['first', 'second', 'publisher'].map(name => [name, createLogIdentity()]))
const bytes = body => Buffer.from(canonicalJson(body))
function sign(key, body) {
  return { ...body, signature: signMLDSA65Sync(keys.get(key).signingSeed, bytes(body)) }
}
function verify(key, { signature, ...body }) {
  return keys.has(key) && verifyMLDSA65Sync(keys.get(key).publicKey, bytes(body), signature)
}
const first = sign('first', { ...artifact, builderKey: 'first' })
const second = sign('second', { ...artifact, builderKey: 'second' })
const host = { verifyBuilder: proof => verify(proof.builderKey, proof) }
const cached = { ...artifact, attestations: [first, second] }
const check = evaluateArtifactTrust

test('workspace policies default to two builders and reject invalid configuration', () => {
  assert.equal(DEFAULT_TRUST_POLICY, 'reproducible-quorum')
  assert.deepEqual(normalizeTrustPolicy(), { mode: DEFAULT_TRUST_POLICY, k: 2 })
  assert.deepEqual(TRUST_POLICIES.map(p => normalizeTrustPolicy(p.mode).mode),
    ['local-only', 'reproducible-quorum', 'signed-channel', 'optimistic-audit'])
  for (const k of [null, 0, -1, 1.5, '2', Infinity]) {
    assert.throws(() => normalizeTrustPolicy({ mode: DEFAULT_TRUST_POLICY, k }), /QUORUM_INVALID/)
  }
  assert.throws(() => normalizeTrustPolicy('unknown'), /POLICY_INVALID/)
  assert.throws(() => normalizeTrustPolicy({ mode: 'signed-channel', channels: [{}] }), /CHANNEL_INVALID/)
  assert.equal(check({ ...cached, drvHash: 'bad' }, host).reason, 'invalid-digest')
})

test('local-only requires a matching local build, not a cache hit with matching bytes', () => {
  const local = { policy: 'local-only', origin: 'local', localBuild: artifact }
  assert.deepEqual(check(artifact, local), { accepted: true, auditRequired: false })
  assert.equal(check(cached, { ...local, origin: 'cache' }).accepted, false)
  assert.equal(check({ ...artifact, origin: 'local' }, { policy: 'local-only' }).accepted, false)
  for (const field of ['drvHash', 'outputSha256']) {
    assert.equal(check({ ...artifact, [field]: other }, local).accepted, false)
  }
})

test('quorum requires distinct authenticated builders on one derivation and output', () => {
  assert.deepEqual(check(cached, host), { accepted: true, auditRequired: false })
  const one = { ...artifact, attestations: [first] }
  assert.equal(check(one, host).accepted, false, 'one signer cannot satisfy quorum')
  assert.equal(check(one, { ...host, policy: { mode: DEFAULT_TRUST_POLICY, k: 1 } }).accepted, true)
  assert.equal(check({ ...cached, attestations: [first, first] }, host).accepted, false, 'duplicate builder counted twice')
  for (const field of ['drvHash', 'outputSha256']) {
    const mismatch = sign('second', { ...artifact, builderKey: 'second', [field]: other })
    assert.equal(check({ ...artifact, attestations: [first, mismatch] }, host).reason, 'mismatched-build')
  }
  const forged = { ...second, signature: first.signature, verified: true }
  assert.equal(check({ ...artifact, attestations: [first, forged] }, host).reason, 'unverified-builder')
  for (const verifyBuilder of [undefined, () => 1, async () => true]) {
    assert.equal(check(cached, { verifyBuilder }).accepted, false, 'builder must be explicitly verified')
  }
  assert.equal(check(cached, { ...host, revokedBuilders: ['first'] }).reason, 'revoked-builder')
  assert.equal(check(cached, { ...host, verifiedChallenges: [{ ...artifact, outputSha256: other }] }).quarantined, true)
})

test('signed-channel binds the settled release, subscribed log, topic, publisher and both hashes', () => {
  const channel = { logId: 'core', topic: 'packages', publisher: 'publisher' }
  const release = sign('publisher', { format: 'chronolog/registry', ...artifact, ...channel })
  const context = {
    policy: { mode: 'signed-channel', channels: [channel] }, release,
    verifyPublisher: entry => verify(entry.publisher, entry),
  }
  assert.deepEqual(check(artifact, context), { accepted: true, auditRequired: false })
  for (const field of ['publisher', 'topic', 'logId', 'format', 'drvHash', 'outputSha256']) {
    assert.equal(check(artifact, { ...context, release: { ...release, [field]: other } }).reason, 'untrusted-channel')
  }
  for (const fields of [{ revoked: true }, { verdict: 'revoked' }, { attestations: [{ kind: 'audit', verdict: 'revoked' }] }]) {
    assert.equal(check(artifact, { ...context, release: { ...release, ...fields } }).reason, 'revoked-release')
  }
  assert.equal(check(artifact, { ...context, release: { ...release, signature: first.signature } }).accepted, false)
  assert.equal(check(artifact, { ...context, verifyPublisher: () => 'true' }).accepted, false)
  assert.equal(check(artifact, { ...context, verifyPublisher: undefined }).accepted, false)
  assert.equal(check(artifact, { ...context, policy: 'signed-channel' }).accepted, false)
})

test('optimistic audit requires a sandbox and quarantines a challenged cache hit immediately', () => {
  const one = { ...artifact, attestations: [first] }
  const context = { ...host, policy: 'optimistic-audit', sandboxedAbi: 'wasi-proc-v3' }
  assert.equal(check(artifact, context).accepted, false)
  assert.equal(check(one, { ...context, sandboxedAbi: undefined }).accepted, false)
  assert.equal(check(one, { ...context, revokedBuilders: ['first'] }).accepted, false)
  const expected = { accepted: true, auditRequired: true, auditJob: { kind: 'rebuild', ...artifact, builderKeys: ['first'] } }
  assert.deepEqual(check(one, context), expected)
  assert.deepEqual(check(one, { ...context, verifiedChallenges: [{ ...artifact, drvHash: other }, { ...artifact, outputSha256: other }] }), expected)
  assert.deepEqual(check(one, { ...context, verifiedChallenges: [artifact] }), {
    accepted: false, quarantined: true, reason: 'verified-fault', auditRequired: false,
  }, 'verified fault must quarantine before reuse')
})
