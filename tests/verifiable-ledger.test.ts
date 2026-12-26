// SPDX-License-Identifier: MIT
// End-to-end and adversarial tests for the First-Class OS <-> `chronolog-ledger`
// Interoperability Bridge (`chronolog-ledger-compute/v1`).

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  casRef,
  ContentAddressedStore,
  MemoryBytesStore,
  putBlobDag,
} from '@chronolog/peer-session/kernel'
import { generateSigningKeyPair } from '@chronolog/peer-session/signing'
import { HTTP_RECEIPT_FORMAT, httpRequestDigest, type HttpReceipt } from '../packages/wasm-os/src/http.ts'
import { sha256Hex } from '../packages/wasm-os/src/internal/util.ts'
import { principalOf } from '../packages/wasm-os/src/principal.ts'
import {
  buildStateMerkleTree,
  type StateReadWitness,
} from '../packages/wasm-os/src/verifiable-circuits.ts'
import {
  buildTraceMerkleTree,
  QUANTUM_DISPUTE_FORMAT,
  resolveLeafDispute,
  submitBisectionChoice,
  submitMidpointCommitment,
  type QuantumStepCommitment,
} from '../packages/wasm-os/src/verifiable-dispute.ts'
import { createVerifiableEnv } from '../packages/wasm-os/src/verifiable-env.ts'
import {
  attachHttpOriginProof,
  computeHttpOriginSignerId,
  createRedactedTranscript,
  exportHttpOriginPublicKeySpki,
  signHttpOriginProof,
  type HttpOriginTrustPolicy,
  type VerifiableHttpReceipt,
} from '../packages/wasm-os/src/verifiable-http.ts'
import {
  buildLedgerTeeBinding,
  computeLedgerEnvelopeDigest,
  createLedgerOsBridge,
  LEDGER_BRIDGE_POLICY_FORMAT,
  LEDGER_COMPUTE_ENVELOPE_FORMAT,
  type LedgerComputeEnvelope,
} from '../packages/wasm-os/src/verifiable-ledger.ts'
import {
  challengeTeeAttestation,
  computeTeeKeyId,
  exportTeePublicKeySpki,
  signTeeAttestation,
  TeeQuarantineRegistry,
  type TeeTrustPolicy,
} from '../packages/wasm-os/src/verifiable-tee.ts'

const base64Wasm = new Uint8Array(readFileSync(new URL('fixtures/zk/base64.wasm', import.meta.url)))

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

async function makeMlDsaSigner() {
  const pair = await generateSigningKeyPair()
  const publicKeyHex = bytesToHex(pair.publicKey)
  return {
    publicKeyHex,
    principalId: principalOf(publicKeyHex),
    privateKey: pair.privateKey,
  }
}

async function makeZkTlsFxOracle(nowMs: number): Promise<{
  readonly oracleReceipt: VerifiableHttpReceipt
  readonly httpPolicy: HttpOriginTrustPolicy
}> {
  const notaryPair = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )
  const notarySpki = await exportHttpOriginPublicKeySpki(notaryPair.publicKey)
  const notaryId = await computeHttpOriginSignerId(notarySpki)

  const url = 'https://fx.treasury.example/v1/quote?pair=EURUSD'
  const rawRequest =
    'GET /v1/quote?pair=EURUSD HTTP/1.1\r\n' +
    'Host: fx.treasury.example\r\n' +
    'Authorization: Bearer super-secret-fx-api-key-9911\r\n' +
    'Accept: application/json\r\n\r\n'
  const secretToken = 'Bearer super-secret-fx-api-key-9911'
  const secretStart = rawRequest.indexOf(secretToken)
  assert.ok(secretStart > 0)
  const redactedRequest = await createRedactedTranscript(rawRequest, [
    { start: secretStart, end: secretStart + secretToken.length, label: 'auth-bearer' },
  ])

  const responseBody = JSON.stringify({ pair: 'EURUSD', rateBps: 11000, asOfMs: nowMs })
  const responseSha256 = await sha256Hex(responseBody)
  const requestDigest = await httpRequestDigest({ method: 'GET', url })
  const serverCertSha256 = '42'.repeat(32)

  const originProof = await signHttpOriginProof(
    {
      provider: 'tlsnotary',
      serverName: 'fx.treasury.example',
      serverCertSha256,
      requestDigest,
      method: 'GET',
      url,
      status: 200,
      responseSha256,
      fetchedAtMs: nowMs,
      redactedRequest,
    },
    [
      {
        algorithm: 'ecdsa-p256-sha256',
        privateKey: notaryPair.privateKey,
        publicKey: notaryPair.publicKey,
      },
    ],
  )

  const httpReceipt: HttpReceipt = {
    format: HTTP_RECEIPT_FORMAT,
    id: 'fx-quote-001',
    requestDigest,
    origin: 'https://fx.treasury.example',
    approval: 'origin',
    via: 'direct',
    fetchedAtMs: nowMs,
    status: 200,
    sha256: responseSha256,
    base64: Buffer.from(responseBody, 'utf8').toString('base64'),
  }

  const oracleReceipt = attachHttpOriginProof(httpReceipt, originProof)
  const httpPolicy: HttpOriginTrustPolicy = {
    allowedProviders: ['tlsnotary'],
    trustedNotaries: [notaryId],
    allowedServerNames: ['fx.treasury.example'],
    pinnedCertSha256: { 'fx.treasury.example': serverCertSha256 },
    requireRedactedAuth: true,
    nowMs,
    maxAgeMs: 60_000,
  }

  return { oracleReceipt, httpPolicy }
}

async function buildPreStateReadWitnesses(
  preBalances: Readonly<Record<string, Readonly<Record<string, string>>>>,
  observedAccounts: readonly string[],
): Promise<{ readonly preStateRoot: string; readonly witnesses: readonly StateReadWitness[] }> {
  const tree = await buildStateMerkleTree(preBalances)
  const witnesses: StateReadWitness[] = []
  for (const account of observedAccounts) {
    const proof = tree.prove(account)
    assert.ok(proof !== null, `expected Merkle proof for ${account}`)
    witnesses.push({ key: account, value: preBalances[account], proof })
  }
  return { preStateRoot: tree.root, witnesses }
}

function makeQuantumCommitment(stepIndex: number, tag: string, fuelUsed: number): QuantumStepCommitment {
  const hex = (ch: string) => ch.repeat(64)
  return {
    stepIndex,
    ramRoot: `cas:sha256-${hex(tag[0] ?? 'a')}`,
    checkpointRoot: `cas:sha256-${hex(tag[1] ?? 'b')}`,
    inputDigest: hex(tag[2] ?? 'c'),
    outputDigest: hex(tag[3] ?? 'd'),
    fuelUsed,
  }
}

test('end-to-end executeForLedger + verifyLedgerEnvelope: verifiable-env, direct Wasm, Merkle read-set, multi-asset transition, zkTLS oracle, 2-of-2 ML-DSA-65 quorum, and ZK upgrade', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const nowMs = 1_760_000_000_000

  const envArtifact = await createVerifiableEnv(cas, {
    name: 'treasury-settlement-env',
    packages: [{ name: 'base64', version: '1.0.0', wasmBytes: base64Wasm }],
  })

  const [auditorA, auditorB] = await Promise.all([makeMlDsaSigner(), makeMlDsaSigner()])
  const { oracleReceipt, httpPolicy } = await makeZkTlsFxOracle(nowMs)

  const preBalances = {
    'client:acme': { EUR: '0', USD: '50000' },
    'desk:fx': { EUR: '100000', USD: '200000' },
    'reserve:cold': { EUR: '900000', USD: '900000' },
    'treasury:fees': { EUR: '0', USD: '1000' },
  } as const

  const { preStateRoot, witnesses: stateReadWitnesses } = await buildPreStateReadWitnesses(
    preBalances,
    ['client:acme', 'desk:fx', 'treasury:fees'],
  )

  const saltHex = 'ab'.repeat(32)
  const bridge = createLedgerOsBridge({
    cas,
    ledgerTopic: 'ledger/treasury',
    envRoot: envArtifact.envRoot,
    policy: {
      minAssurance: 'build-quorum',
      allowedEnvRoots: [envArtifact.envRoot],
      expectPreStateRoot: preStateRoot,
      quorumPolicy: {
        trustedPrincipals: [auditorA.principalId, auditorB.principalId],
        threshold: 2,
      },
      httpPolicy,
    },
  })

  assert.equal(bridge.policy.format, LEDGER_BRIDGE_POLICY_FORMAT)
  assert.equal(bridge.policy.minAssurance, 'build-quorum')

  // Real deterministic Wasm computation + multi-asset double-entry FX settlement (USD -> EUR + fee).
  const settlementMemo = 'fx-swap:client:acme:11000USD->10000EUR'
  const result = await bridge.executeForLedger({
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: settlementMemo,
    profile: 'verifiable-sp1',
    saltHex,
    preBalances,
    postings: receipt => {
      assert.equal(receipt.output.exitCode, 0)
      assert.equal(
        receipt.output.stdout.trim(),
        Buffer.from(settlementMemo, 'utf8').toString('base64'),
      )
      return [
        { account: 'client:acme', asset: 'USD', delta: -11_050n },
        { account: 'desk:fx', asset: 'USD', delta: 11_000n },
        { account: 'treasury:fees', asset: 'USD', delta: 50n },
        { account: 'desk:fx', asset: 'EUR', delta: -10_000n },
        { account: 'client:acme', asset: 'EUR', delta: 10_000n },
      ]
    },
    stateReadWitnesses,
    oracleReceipts: [oracleReceipt],
    signers: [auditorA, auditorB],
  })

  assert.equal(result.envelope.format, LEDGER_COMPUTE_ENVELOPE_FORMAT)
  assert.match(result.envelopeRef, /^cas:sha256-[0-9a-f]{64}$/u)
  assert.equal(result.envelope.transitionWitness.preStateRoot, preStateRoot)
  assert.notEqual(result.envelope.transitionWitness.postStateRoot, preStateRoot)
  assert.equal(result.atomicTopicUpdate.topic, 'ledger/treasury')
  assert.equal(result.atomicTopicUpdate.command, 'applyVerifiableCompute')
  assert.deepEqual(result.atomicTopicUpdate.input, {
    envelopeRef: result.envelopeRef,
    envelopeDigest: result.envelope.envelopeDigest,
    envRoot: envArtifact.envRoot,
    preStateRoot: result.envelope.transitionWitness.preStateRoot,
    postStateRoot: result.envelope.transitionWitness.postStateRoot,
    postings: result.envelope.transitionWitness.postings,
    resultDigest: result.envelope.executionReceipt.statement.outputDigest,
  })

  // Verify via CAS ref (proving round-trip serialization + persistence).
  const byRefVerdict = await bridge.verifyLedgerEnvelope(result.envelopeRef)
  assert.equal(byRefVerdict.ok, true, `unexpected failure: ${byRefVerdict.reasons.join('; ')}`)
  assert.equal(byRefVerdict.assuranceTier, 'build-quorum')
  assert.equal(byRefVerdict.envelopeDigest, result.envelope.envelopeDigest)
  assert.equal(byRefVerdict.preStateRoot, preStateRoot)
  assert.equal(byRefVerdict.postStateRoot, result.envelope.transitionWitness.postStateRoot)
  assert.equal(byRefVerdict.postings.length, 5)
  assert.deepEqual(byRefVerdict.reasons, [])

  // Verify directly with the in-memory envelope object as well.
  const directVerdict = await bridge.verifyLedgerEnvelope(result.envelope)
  assert.equal(directVerdict.ok, true)
  assert.equal(directVerdict.assuranceTier, 'build-quorum')

  // Upgrading to `'zk-proven'` via a CAS-stored ZK receipt verified by `verifyZkReceipt`.
  const zkPayload = new TextEncoder().encode(
    JSON.stringify({
      prover: 'sp1',
      envelopeDigest: result.envelope.envelopeDigest,
      transcriptDigest: result.envelope.executionReceipt.statement.transcriptDigest,
    }),
  )
  const storedZk = await putBlobDag(cas, zkPayload, 'public')
  const zkReceiptRef = casRef(storedZk.hash)

  const zkEnvelope: LedgerComputeEnvelope = {
    ...result.envelope,
    evidence: {
      ...result.envelope.evidence,
      zkReceiptRef,
    },
  }

  let verifierCalls = 0
  const zkVerdict = await bridge.verifyLedgerEnvelope(zkEnvelope, {
    minAssurance: 'zk-proven',
    verifyZkReceipt: async (ref, env) => {
      verifierCalls += 1
      return ref === zkReceiptRef && env.envelopeDigest === result.envelope.envelopeDigest
    },
  })
  assert.equal(verifierCalls, 1)
  assert.equal(zkVerdict.ok, true, `unexpected ZK failure: ${zkVerdict.reasons.join('; ')}`)
  assert.equal(zkVerdict.assuranceTier, 'zk-proven')
  assert.deepEqual(zkVerdict.reasons, [])
})

test('strict refusals: unbalanced postings, tampered postStateRoot, tampered executionReceipt output, tampered stateReadWitnesses, insufficient assurance, and quarantined TEE overturn', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const nowMs = 1_760_000_500_000

  const envArtifact = await createVerifiableEnv(cas, {
    name: 'strict-refusal-env',
    packages: [{ name: 'base64', wasmBytes: base64Wasm }],
  })

  const [auditorA, auditorB, challenger] = await Promise.all([
    makeMlDsaSigner(),
    makeMlDsaSigner(),
    makeMlDsaSigner(),
  ])

  const preBalances = {
    'acct:alice': { USD: '10000' },
    'acct:bob': { USD: '2500' },
    'acct:cold': { USD: '50000' },
  } as const
  const { preStateRoot, witnesses: stateReadWitnesses } = await buildPreStateReadWitnesses(
    preBalances,
    ['acct:alice', 'acct:bob'],
  )

  const bridge = createLedgerOsBridge({
    cas,
    ledgerTopic: 'ledger',
    envRoot: envArtifact.envRoot,
    policy: {
      minAssurance: 'build-quorum',
      allowedEnvRoots: [envArtifact.envRoot],
      expectPreStateRoot: preStateRoot,
      quorumPolicy: {
        trustedPrincipals: [auditorA.principalId, auditorB.principalId],
        threshold: 2,
      },
    },
  })

  // 1. Unbalanced postings MUST fail fast at `executeForLedger` with `LEDGER_UNBALANCED`.
  await assert.rejects(
    () =>
      bridge.executeForLedger({
        wasmBytes: base64Wasm,
        args: ['base64'],
        stdin: 'unbalanced',
        preBalances,
        postings: [
          { account: 'acct:alice', asset: 'USD', delta: -1000n },
          { account: 'acct:bob', asset: 'USD', delta: 1001n },
        ],
        stateReadWitnesses,
        signers: [auditorA, auditorB],
      }),
    /LEDGER_UNBALANCED/u,
  )

  // Produce a valid baseline envelope for tamper/refusal tests.
  const valid = await bridge.executeForLedger({
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: 'honest-settlement',
    preBalances,
    postings: [
      { account: 'acct:alice', asset: 'USD', delta: -1000n },
      { account: 'acct:bob', asset: 'USD', delta: 1000n },
    ],
    stateReadWitnesses,
    signers: [auditorA, auditorB],
  })
  assert.equal((await bridge.verifyLedgerEnvelope(valid.envelope)).ok, true)

  // 2. Tampered `postStateRoot` fails `verifyLedgerEnvelope` (even if `envelopeDigest` is recomputed!).
  const tamperedPostRootCore: LedgerComputeEnvelope = {
    ...valid.envelope,
    transitionWitness: {
      ...valid.envelope.transitionWitness,
      postStateRoot: 'ff'.repeat(32),
    },
  }
  const tamperedPostStaleDigest = await bridge.verifyLedgerEnvelope(tamperedPostRootCore)
  assert.equal(tamperedPostStaleDigest.ok, false)
  assert.ok(tamperedPostStaleDigest.reasons.includes('ENVELOPE_DIGEST_MISMATCH'))
  assert.ok(tamperedPostStaleDigest.reasons.some(r => r.startsWith('LEDGER_TRANSITION_INVALID:')))

  const tamperedPostRehashed: LedgerComputeEnvelope = {
    ...tamperedPostRootCore,
    envelopeDigest: await computeLedgerEnvelopeDigest(tamperedPostRootCore),
  }
  const tamperedPostRehashedVerdict = await bridge.verifyLedgerEnvelope(tamperedPostRehashed)
  assert.equal(tamperedPostRehashedVerdict.ok, false)
  assert.ok(tamperedPostRehashedVerdict.reasons.some(r => r.startsWith('LEDGER_TRANSITION_INVALID:')))

  // 3. Tampered `executionReceipt` output fails `verifyLedgerEnvelope`.
  const tamperedOutputCore: LedgerComputeEnvelope = {
    ...valid.envelope,
    executionReceipt: {
      ...valid.envelope.executionReceipt,
      output: {
        ...valid.envelope.executionReceipt.output,
        stdout: 'Zm9yZ2Vk\n',
      },
      transcript: {
        ...valid.envelope.executionReceipt.transcript,
        output: {
          ...valid.envelope.executionReceipt.transcript.output,
          stdout: 'Zm9yZ2Vk\n',
        },
      },
    },
  }
  const tamperedOutputVerdict = await bridge.verifyLedgerEnvelope({
    ...tamperedOutputCore,
    envelopeDigest: await computeLedgerEnvelopeDigest(tamperedOutputCore),
  })
  assert.equal(tamperedOutputVerdict.ok, false)
  assert.ok(tamperedOutputVerdict.reasons.some(r => r.startsWith('TRANSCRIPT_INVALID:')))

  // 4. Tampered `stateReadWitnesses` fails both at executeForLedger and at verifyLedgerEnvelope.
  const firstWitness = stateReadWitnesses[0]
  assert.ok(firstWitness !== undefined)
  const forgedWitness: StateReadWitness = {
    ...firstWitness,
    value: { USD: '999999' },
  }
  await assert.rejects(
    () =>
      bridge.executeForLedger({
        wasmBytes: base64Wasm,
        args: ['base64'],
        stdin: 'bad-read',
        preBalances,
        postings: [
          { account: 'acct:alice', asset: 'USD', delta: -100n },
          { account: 'acct:bob', asset: 'USD', delta: 100n },
        ],
        stateReadWitnesses: [forgedWitness],
      }),
    /LEDGER_READ_WITNESS_INVALID/u,
  )

  const tamperedReadCore: LedgerComputeEnvelope = {
    ...valid.envelope,
    stateReadWitnesses: [forgedWitness, ...valid.envelope.stateReadWitnesses.slice(1)],
  }
  const tamperedReadVerdict = await bridge.verifyLedgerEnvelope({
    ...tamperedReadCore,
    envelopeDigest: await computeLedgerEnvelopeDigest(tamperedReadCore),
  })
  assert.equal(tamperedReadVerdict.ok, false)
  assert.ok(tamperedReadVerdict.reasons.includes('STATE_READ_WITNESS_INVALID:acct:alice'))

  // 5. Insufficient assurance: requiring `'zk-proven'` with only `'build-quorum'` evidence MUST fail.
  const insufficientVerdict = await bridge.verifyLedgerEnvelope(valid.envelope, {
    minAssurance: 'zk-proven',
  })
  assert.equal(insufficientVerdict.ok, false)
  assert.equal(insufficientVerdict.assuranceTier, 'build-quorum')
  assert.ok(
    insufficientVerdict.reasons.includes(
      'ASSURANCE_TIER_INSUFFICIENT:achieved=build-quorum,required=zk-proven',
    ),
  )

  // 6. Real TEE quote passes `'tee-attested'`, then deterministic overturn via `TeeQuarantineRegistry`
  //    immediately quarantines the enclave measurement/key and causes `verifyLedgerEnvelope` to FAIL.
  const teeKeyPair = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )
  const teeSpki = await exportTeePublicKeySpki(teeKeyPair.publicKey)
  const teeKeyId = await computeTeeKeyId(teeSpki)
  const measurement = '7e'.repeat(32)

  const teeBinding = buildLedgerTeeBinding(valid.envelope)
  const teeQuote = await signTeeAttestation(
    {
      platform: 'intel-tdx',
      measurement,
      tcbStatus: 'UpToDate',
      debugDisabled: true,
      issuedAtMs: nowMs - 5_000,
      expiresAtMs: nowMs + 60_000,
      binding: teeBinding,
    },
    {
      algorithm: 'ecdsa-p256-sha256',
      privateKey: teeKeyPair.privateKey,
      publicKey: teeKeyPair.publicKey,
    },
  )

  const quarantineRegistry = new TeeQuarantineRegistry()
  const teePolicy: TeeTrustPolicy = {
    allowedPlatforms: ['intel-tdx'],
    allowedMeasurements: [measurement],
    trustedKeyIds: [teeKeyId],
    nowMs,
    quarantineRegistry,
  }

  const teeEnvelope: LedgerComputeEnvelope = {
    ...valid.envelope,
    evidence: {
      ...valid.envelope.evidence,
      teeAttestation: teeQuote,
    },
  }

  // Before overturn: TEE-attested envelope succeeds at `'tee-attested'`.
  const preOverturnVerdict = await bridge.verifyLedgerEnvelope(teeEnvelope, {
    minAssurance: 'tee-attested',
    teePolicy,
  })
  assert.equal(preOverturnVerdict.ok, true, `unexpected TEE failure: ${preOverturnVerdict.reasons.join('; ')}`)
  assert.equal(preOverturnVerdict.assuranceTier, 'tee-attested')

  // Deterministic fraud-proof overturn against a dishonest quote from the same compromised enclave.
  const dishonestQuote = await signTeeAttestation(
    {
      platform: 'intel-tdx',
      measurement,
      tcbStatus: 'UpToDate',
      debugDisabled: true,
      issuedAtMs: nowMs - 2_000,
      expiresAtMs: nowMs + 60_000,
      binding: {
        ...teeBinding,
        outputRoot: 'ee'.repeat(32),
      },
    },
    {
      algorithm: 'ecdsa-p256-sha256',
      privateKey: teeKeyPair.privateKey,
      publicKey: teeKeyPair.publicKey,
    },
  )

  const overturn = await challengeTeeAttestation({
    envelope: dishonestQuote,
    authoritativeOutputRoot: teeBinding.outputRoot,
    authoritativeReadsRoot: teeBinding.readsRoot,
    evidenceKind: 'canonical-execution',
    evidenceRef: valid.envelopeRef,
    challengerPublicKeyHex: challenger.publicKeyHex,
    challengerPrivateKey: challenger.privateKey,
    nowMs,
  })
  const quarantineResult = await quarantineRegistry.recordOverturn(overturn, {
    expectedEnvelope: dishonestQuote,
  })
  assert.equal(quarantineResult.ok, true)
  assert.equal(quarantineRegistry.isMeasurementQuarantined(measurement), true)

  // After overturn: verifying the TEE envelope MUST fail due to quarantine.
  const postOverturnVerdict = await bridge.verifyLedgerEnvelope(teeEnvelope, {
    minAssurance: 'tee-attested',
    teePolicy,
  })
  assert.equal(postOverturnVerdict.ok, false)
  assert.ok(
    postOverturnVerdict.reasons.includes('TEE_ATTESTATION_INVALID:TEE_MEASUREMENT_QUARANTINED'),
  )

  // 7. Disallowed envRoot, failing ZK receipt verifier, and missing httpPolicy on oracleReceipts all fail strictly.
  const disallowedEnvVerdict = await bridge.verifyLedgerEnvelope(valid.envelope, {
    allowedEnvRoots: ['cas:sha256-' + '99'.repeat(32)],
  })
  assert.equal(disallowedEnvVerdict.ok, false)
  assert.ok(disallowedEnvVerdict.reasons.includes('ENV_ROOT_NOT_ALLOWED'))

  const badZkEnvelope: LedgerComputeEnvelope = {
    ...valid.envelope,
    evidence: {
      ...valid.envelope.evidence,
      zkReceiptRef: 'cas:sha256-' + '12'.repeat(32),
    },
  }
  const badZkVerdict = await bridge.verifyLedgerEnvelope(badZkEnvelope, {
    minAssurance: 'zk-proven',
    verifyZkReceipt: () => false,
  })
  assert.equal(badZkVerdict.ok, false)
  assert.ok(badZkVerdict.reasons.includes('ZK_RECEIPT_VERIFICATION_FAILED'))

  const { oracleReceipt } = await makeZkTlsFxOracle(nowMs)
  const withOracleCore: LedgerComputeEnvelope = {
    ...valid.envelope,
    oracleReceipts: [oracleReceipt],
  }
  const withOracleEnvelope: LedgerComputeEnvelope = {
    ...withOracleCore,
    envelopeDigest: await computeLedgerEnvelopeDigest(withOracleCore),
  }
  const missingHttpPolicyVerdict = await bridge.verifyLedgerEnvelope(withOracleEnvelope, {
    minAssurance: 'unverified',
  })
  assert.equal(missingHttpPolicyVerdict.ok, false)
  assert.ok(missingHttpPolicyVerdict.reasons.includes('ORACLE_HTTP_POLICY_MISSING'))
})

test('escalateEnvelopeDispute opens an O(log N) quantum bisection dispute bound to the ledger envelope and resolves the faulty step', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const envArtifact = await createVerifiableEnv(cas, {
    name: 'optimistic-dispute-env',
    packages: [{ name: 'base64', wasmBytes: base64Wasm }],
  })

  const preBalances = {
    'acct:treasury': { USD: '100000' },
    'acct:vendor': { USD: '0' },
  } as const

  // Build an 8-quantum honest trace and a defender trace that diverges at step 5 -> 6.
  const honestTrace: QuantumStepCommitment[] = []
  const defenderTrace: QuantumStepCommitment[] = []
  for (let step = 0; step <= 8; step++) {
    const honestStep = makeQuantumCommitment(step, `a${step.toString(16)}cd`, step * 1000)
    honestTrace.push(honestStep)
    defenderTrace.push(
      step >= 6
        ? makeQuantumCommitment(step, `f${step.toString(16)}99`, step * 1000)
        : honestStep,
    )
  }
  const defenderTree = await buildTraceMerkleTree(defenderTrace)

  const bridge = createLedgerOsBridge({
    cas,
    ledgerTopic: 'ledger/optimistic',
    envRoot: envArtifact.envRoot,
    policy: {
      minAssurance: 'unverified',
    },
  })

  const optimistic = await bridge.executeForLedger({
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: 'optimistic-batch',
    preBalances,
    postings: [
      { account: 'acct:treasury', asset: 'USD', delta: -5000n },
      { account: 'acct:vendor', asset: 'USD', delta: 5000n },
    ],
    evidence: {
      quantumTraceRoot: defenderTree.traceRoot,
    },
  })

  const startCommitment = honestTrace[0]
  const defenderEnd = defenderTrace[8]
  const challengerEnd = honestTrace[8]
  assert.ok(startCommitment && defenderEnd && challengerEnd)

  const createdAtMs = 1_760_100_000_000
  let dispute = await bridge.escalateEnvelopeDispute({
    envelope: optimistic.envelope,
    startCommitment,
    defenderEnd,
    challengerEnd,
    startStep: 0,
    endStep: 8,
    defenderId: 'defender-node-1',
    challengerId: 'challenger-watcher-1',
    createdAtMs,
    stepTimeoutMs: 30_000,
    defenderStartProof: defenderTree.prove(0),
    defenderEndProof: defenderTree.prove(8),
  })

  assert.equal(dispute.format, QUANTUM_DISPUTE_FORMAT)
  assert.equal(dispute.drvHash, optimistic.envelope.envelopeDigest)
  assert.equal(dispute.envRoot, optimistic.envelope.envRoot)
  assert.equal(dispute.moduleRef, optimistic.envelope.executionReceipt.statement.moduleRef)
  assert.equal(dispute.defenderTraceRoot, defenderTree.traceRoot)
  assert.equal(dispute.lo, 0)
  assert.equal(dispute.hi, 8)
  assert.equal(dispute.maxRounds, 3)
  assert.equal(dispute.turn, 'defender')

  // Drive O(log2(8)) = 3 bisection rounds to pinpoint faulty step 5 -> 6.
  let t = createdAtMs + 1_000
  while (dispute.turn === 'defender') {
    const mid = Math.floor((dispute.lo + dispute.hi) / 2)
    const defMid = defenderTrace[mid]
    const chMid = honestTrace[mid]
    assert.ok(defMid && chMid)

    dispute = await submitMidpointCommitment(dispute, {
      commitment: defMid,
      traceProof: defenderTree.prove(mid),
      nowMs: t,
      signerId: 'defender-node-1',
    })
    t += 1_000

    const agrees = defMid.ramRoot === chMid.ramRoot && defMid.outputDigest === chMid.outputDigest
    dispute = await submitBisectionChoice(dispute, {
      side: agrees ? 'right' : 'left',
      challengerMidCommitment: chMid,
      nowMs: t,
      signerId: 'challenger-watcher-1',
    })
    t += 1_000
  }

  assert.equal(dispute.turn, 'leaf-resolution')
  assert.equal(dispute.lo, 5)
  assert.equal(dispute.hi, 6)
  assert.equal(dispute.round, 3)

  const resolved = await resolveLeafDispute(dispute, {
    nowMs: t,
    verifyStep: req => {
      assert.equal(req.drvHash, optimistic.envelope.envelopeDigest)
      assert.equal(req.fromStep, 5)
      assert.equal(req.toStep, 6)
      const authoritativeEnd = honestTrace[6]
      assert.ok(authoritativeEnd)
      return {
        authoritativeEnd,
        proofKind: 'zk-quantum-step',
        proofRef: optimistic.envelopeRef,
      }
    },
  })

  assert.equal(resolved.turn, 'resolved')
  assert.equal(resolved.verdict.winner, 'challenger')
  assert.equal(resolved.verdict.loser, 'defender')
  assert.equal(resolved.verdict.faultyStep, 6)
  assert.equal(resolved.verdict.roundsTaken, 3)
  assert.equal(resolved.verdict.drvHash, optimistic.envelope.envelopeDigest)
})

test('security regressions: TEE drvHash/nonce binding, topic & default envRoot enforcement, quorum fail-closed, zk-seat nonce binding, and receipt output/stagedWrites binding', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const nowMs = 1_760_200_000_000

  const envA = await createVerifiableEnv(cas, {
    name: 'ledger-sec-env-a',
    packages: [{ name: 'base64', version: '1.0.0', wasmBytes: base64Wasm }],
  })
  const envB = await createVerifiableEnv(cas, {
    name: 'ledger-sec-env-b',
    compiler: 'rustc-alt',
    packages: [{ name: 'base64', version: '1.0.0', wasmBytes: base64Wasm }],
  })
  assert.notEqual(envA.envRoot, envB.envRoot)

  const [auditorA, auditorB] = await Promise.all([makeMlDsaSigner(), makeMlDsaSigner()])
  const preBalances = {
    'acct:alice': { USD: '10000' },
    'acct:bob': { USD: '1000' },
  } as const

  // Bridge WITHOUT explicit allowedEnvRoots MUST default allowedEnvRoots to [envA.envRoot] and enforce ledgerTopic.
  const bridgeA = createLedgerOsBridge({
    cas,
    ledgerTopic: 'ledger/alpha',
    envRoot: envA.envRoot,
    policy: {
      minAssurance: 'unverified',
    },
  })
  assert.deepEqual(bridgeA.policy.allowedEnvRoots, [envA.envRoot])

  const bridgeB = createLedgerOsBridge({
    cas,
    ledgerTopic: 'ledger/beta',
    envRoot: envB.envRoot,
    policy: {
      minAssurance: 'unverified',
    },
  })

  const envAOut = await bridgeA.executeForLedger({
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: 'sec-test-a',
    preBalances,
    postings: [
      { account: 'acct:alice', asset: 'USD', delta: '-500' },
      { account: 'acct:bob', asset: 'USD', delta: '500' },
    ],
    signers: [auditorA], // only 1 signer
  })

  const envBOut = await bridgeB.executeForLedger({
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: 'sec-test-b',
    preBalances,
    postings: [
      { account: 'acct:alice', asset: 'USD', delta: '-200' },
      { account: 'acct:bob', asset: 'USD', delta: '200' },
    ],
  })

  // 1. Cross-topic & cross-envRoot replay into bridgeA MUST fail closed!
  const crossBridgeVerdict = await bridgeA.verifyLedgerEnvelope(envBOut.envelope)
  assert.equal(crossBridgeVerdict.ok, false)
  assert.ok(crossBridgeVerdict.reasons.includes('LEDGER_TOPIC_MISMATCH'))
  assert.ok(crossBridgeVerdict.reasons.includes('ENV_ROOT_NOT_ALLOWED'))

  // 2. Quorum threshold not met (1-of-2) MUST fail closed with QUORUM_CERT_INVALID:threshold-not-met (even if minAssurance='signed'!).
  const underThreshold = await bridgeA.verifyLedgerEnvelope(envAOut.envelope, {
    minAssurance: 'signed',
    quorumPolicy: {
      trustedPrincipals: [auditorA.principalId, auditorB.principalId],
      threshold: 2,
    },
  })
  assert.equal(underThreshold.ok, false)
  assert.ok(underThreshold.reasons.includes('QUORUM_CERT_INVALID:threshold-not-met'))

  // Malformed quorumPolicy (threshold=0) throws inside verifyQuorumCertificate -> caught cleanly as QUORUM_CERT_INVALID.
  const badQuorumPolicy = await bridgeA.verifyLedgerEnvelope(envAOut.envelope, {
    minAssurance: 'unverified',
    quorumPolicy: {
      trustedPrincipals: [auditorA.principalId],
      threshold: 0,
    },
  })
  assert.equal(badQuorumPolicy.ok, false)
  assert.ok(badQuorumPolicy.reasons.some(r => r.startsWith('QUORUM_CERT_INVALID:')))

  // 3. TEE attestation MUST enforce BOTH drvHash === envelope.moduleRef AND nonce === envelope.envelopeDigest!
  const teeKeyPair = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )
  const teeSpki = await exportTeePublicKeySpki(teeKeyPair.publicKey)
  const teeKeyId = await computeTeeKeyId(teeSpki)
  const measurement = '5a'.repeat(32)
  const teePolicy: TeeTrustPolicy = {
    allowedPlatforms: ['intel-tdx'],
    allowedMeasurements: [measurement],
    trustedKeyIds: [teeKeyId],
    nowMs,
  }

  const goodBinding = buildLedgerTeeBinding(envAOut.envelope)
  const wrongDrvQuote = await signTeeAttestation(
    {
      platform: 'intel-tdx',
      measurement,
      tcbStatus: 'UpToDate',
      debugDisabled: true,
      issuedAtMs: nowMs - 1000,
      expiresAtMs: nowMs + 60_000,
      binding: { ...goodBinding, drvHash: 'cas:sha256-' + '11'.repeat(32) },
    },
    { algorithm: 'ecdsa-p256-sha256', privateKey: teeKeyPair.privateKey, publicKey: teeKeyPair.publicKey },
  )
  const wrongDrvVerdict = await bridgeA.verifyLedgerEnvelope(
    { ...envAOut.envelope, evidence: { ...envAOut.envelope.evidence, teeAttestation: wrongDrvQuote } },
    { minAssurance: 'tee-attested', teePolicy },
  )
  assert.equal(wrongDrvVerdict.ok, false)
  assert.ok(wrongDrvVerdict.reasons.includes('TEE_ATTESTATION_INVALID:TEE_BINDING_MISMATCH'))

  const wrongNonceQuote = await signTeeAttestation(
    {
      platform: 'intel-tdx',
      measurement,
      tcbStatus: 'UpToDate',
      debugDisabled: true,
      issuedAtMs: nowMs - 1000,
      expiresAtMs: nowMs + 60_000,
      binding: { ...goodBinding, nonce: 'ff'.repeat(32) },
    },
    { algorithm: 'ecdsa-p256-sha256', privateKey: teeKeyPair.privateKey, publicKey: teeKeyPair.publicKey },
  )
  const wrongNonceVerdict = await bridgeA.verifyLedgerEnvelope(
    { ...envAOut.envelope, evidence: { ...envAOut.envelope.evidence, teeAttestation: wrongNonceQuote } },
    { minAssurance: 'tee-attested', teePolicy },
  )
  assert.equal(wrongNonceVerdict.ok, false)
  assert.ok(wrongNonceVerdict.reasons.includes('TEE_ATTESTATION_INVALID:TEE_BINDING_MISMATCH'))

  // 4. Tampered receipt.output.stdoutRef or receipt.output.commands vs transcript MUST fail EXECUTION_OUTPUT_TRANSCRIPT_MISMATCH.
  const forgedCommandsCore: LedgerComputeEnvelope = {
    ...envAOut.envelope,
    executionReceipt: {
      ...envAOut.envelope.executionReceipt,
      output: {
        ...envAOut.envelope.executionReceipt.output,
        stdoutRef: 'cas:sha256-' + '22'.repeat(32),
        commands: [{ command: 'writeFile', arguments: { path: '/mnt/evil.txt', text: 'pwn' } }],
      },
    },
  }
  const forgedCommandsVerdict = await bridgeA.verifyLedgerEnvelope({
    ...forgedCommandsCore,
    envelopeDigest: await computeLedgerEnvelopeDigest(forgedCommandsCore),
  })
  assert.equal(forgedCommandsVerdict.ok, false)
  assert.ok(forgedCommandsVerdict.reasons.includes('EXECUTION_OUTPUT_TRANSCRIPT_MISMATCH'))

  // 5. zk-seat authorization binds challengeNonce to envelope.envelopeDigest by default (prevents cross-envelope replay).
  const fakeAuth = {
    format: 'chronolog-zk-seat-exec/v1' as const,
    mode: 'changing' as const,
    depth: 1,
    seatsRootHex: 'aa'.repeat(32),
    markHex: 'bb'.repeat(32),
    pseudonymUuid: '00000000-0000-4000-8000-000000000000',
    scopeHex: 'cc'.repeat(32),
    purposeHex: 'dd'.repeat(32),
    cohortsMask: '1',
    validAtMinute: 500,
    secretBeforeMinute: 0,
    memberSinceMaxMinute: 0,
    purposeFields: {
      action: 'allowance' as const,
      rollLogId: 'log-1',
      place: 'ledger/alpha',
      facetSlot: 0,
      devicePublicKeyHash: '11'.repeat(32),
      capsHash: '22'.repeat(32),
      seasonEndMs: 1_900_000_000_000,
      challengeNonce: 'replayed-other-envelope-digest',
    },
    proofHex: '00',
  }
  const withAuthCore: LedgerComputeEnvelope = {
    ...envAOut.envelope,
    authorization: fakeAuth,
  }
  const withAuthVerdict = await bridgeA.verifyLedgerEnvelope(
    { ...withAuthCore, envelopeDigest: await computeLedgerEnvelopeDigest(withAuthCore) },
    {
      minAssurance: 'unverified',
      zkSeatPolicy: {
        seatsRoot: 'aa'.repeat(32),
        depth: 1,
        cohortsMask: 1n,
        validAtMinute: 500,
        purpose: {
          action: 'allowance',
          rollLogId: 'log-1',
          place: 'ledger/alpha',
          facetSlot: 0,
          devicePublicKeyHash: '11'.repeat(32),
          capsHash: '22'.repeat(32),
          seasonEndMs: 1_900_000_000_000,
        },
      },
    },
  )
  assert.equal(withAuthVerdict.ok, false)
  assert.ok(withAuthVerdict.reasons.some(r => r.startsWith('ZK_SEAT_AUTHORIZATION_INVALID:')))
})
