// SPDX-License-Identifier: MIT
// End-to-end integration test uniting ALL 3 verifiable computing phases via the flagship
// `@chronolog/wasm-os/verifiable` coprocessor SDK:
//   - Mandatory verifiable admission & direct-exec lane (`verifiable-lane.ts`)
//   - Content-addressed verifiable environments & SLSA/in-toto provenance (`verifiable-env.ts`)
//   - First-class OS <-> `chronolog-ledger` bidirectional bridge (`verifiable-ledger.ts`)
//   - Verified on-log UI builds with strict CSP/SRI + ledger anchor (`verifiable-ui.ts`)
//   - Live on-log agent axioms, zkTLS inference, and mid-session governance upgrade (`verifiable-agents.ts`)
//   - O(log N) quantum-bisection dispute escalation (`verifiable-dispute.ts`)
//   - TEE deterministic overturn + auto-detecting `verifyVerifiableArtifact` (`verifiable-tee.ts`, `verifiable.ts`)
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore, casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { generateSigningKeyPair } from '@chronolog/peer-session/signing'
import { principalOf } from '../packages/wasm-os/src/principal.ts'
import { runProvenance } from '../packages/wasm-os/src/provenance.ts'
import { verifyRelease, type RegistryEntry } from '../packages/wasm-os/src/release-trust.ts'
import {
  buildLedgerQuorumStatement,
  buildLedgerTeeBinding,
  buildStateMerkleTree,
  buildTraceMerkleTree,
  createAgentCoApproval,
  createQuorumCertificate,
  createRedactedTranscript,
  createVerifiableCoprocessor,
  hashQuantumCommitment,
  LEDGER_COMPUTE_ENVELOPE_FORMAT,
  proveLedgerTransition,
  signHttpOriginProof,
  signTeeAttestation,
  attachHttpOriginProof,
  VERIFIED_UI_BUILD_FORMAT,
  VERIFIABLE_RECEIPT_FORMAT,
  VERIFIABLE_TRANSCRIPT_FORMAT,
  verifyVerifiableArtifact,
  type QuantumStepCommitment,
} from '../packages/wasm-os/src/verifiable.ts'
import { HTTP_RECEIPT_FORMAT, httpRequestDigest, type HttpReceipt } from '../packages/wasm-os/src/http.ts'

const base64Wasm = new Uint8Array(readFileSync(new URL('fixtures/zk/base64.wasm', import.meta.url)))
const dlopenWasm = new Uint8Array(readFileSync(new URL('fixtures/dlopen-job/main.wasm', import.meta.url)))
const encoder = new TextEncoder()

async function makeKey() {
  const kp = await generateSigningKeyPair()
  const publicKeyHex = Buffer.from(kp.publicKey).toString('hex')
  return { publicKeyHex, privateKey: kp.privateKey, principalId: principalOf(publicKeyHex) }
}

async function makeEcP256Signer() {
  const kp = await globalThis.crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const spki = new Uint8Array(await globalThis.crypto.subtle.exportKey('spki', kp.publicKey))
  const spkiBase64 = Buffer.from(spki).toString('base64')
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(spkiBase64))
  const keyId = Buffer.from(digest).toString('hex')
  return { keyPair: kp, spkiBase64, keyId }
}

test('unified verifiable coprocessor: env -> ledger compute -> verified UI -> live agent axioms -> auto-verify', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const gov1 = await makeKey()
  const gov2 = await makeKey()
  const builder1 = await makeKey()
  const builder2 = await makeKey()
  const notary = await makeEcP256Signer()
  const teeKey = await makeEcP256Signer()

  const coprocessor = createVerifiableCoprocessor({
    cas,
    defaultGovernancePolicy: {
      trustedGovernors: [gov1.principalId, gov2.principalId],
      threshold: 2,
    },
  })

  // 1. Mandatory admission assessment distinguishes provable vs unprovable modules
  const okAssess = coprocessor.admit.assess(base64Wasm)
  assert.deepEqual(okAssess.provableBy, ['risc0', 'sp1'])
  assert.equal(okAssess.blockers.length, 0)
  const badAssess = coprocessor.admit.assess(dlopenWasm)
  assert.deepEqual(badAssess.provableBy, [])
  assert.ok(badAssess.blockers.length > 0)

  // 2. Create content-addressed verifiable environment (binds coprocessor.envRoot automatically)
  const { envRoot } = await coprocessor.env.create({
    name: 'ledger-ui-coprocessor',
    packages: {
      base64: { name: 'base64', wasmBytes: base64Wasm },
    },
  })
  assert.equal(coprocessor.envRoot, envRoot)
  const envCheck = await coprocessor.env.verify()
  assert.equal(envCheck.ok, true)

  // 3. Direct-exec verifiable run + auto-detecting verifyAny
  const directReceipt = await coprocessor.run({
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: encoder.encode('chronolog verifiable compute'),
  })
  assert.equal(directReceipt.format, VERIFIABLE_RECEIPT_FORMAT)
  assert.equal(directReceipt.output.stdout, 'Y2hyb25vbG9nIHZlcmlmaWFibGUgY29tcHV0ZQ==\n')
  const anyReceipt = await coprocessor.verifyAny(directReceipt, { expectEnvRoot: envRoot })
  assert.equal(anyReceipt.ok, true)
  assert.equal(anyReceipt.format, VERIFIABLE_RECEIPT_FORMAT)

  // 4. First-class OS <-> Ledger bidirectional bridge with redacted zkTLS oracle + 2-of-2 ML-DSA-65 quorum
  const preBalances = {
    treasury: { USD: '10000' },
    agent: { USD: '2500' },
    vendor: { USD: '500' },
  }
  const preTree = await buildStateMerkleTree(preBalances)
  const treasuryProof = preTree.prove('treasury')
  assert.ok(treasuryProof)

  const oracleBody = encoder.encode(JSON.stringify({ rate: '1.00', pair: 'USD/USD' }))
  const oracleSha = Buffer.from(await globalThis.crypto.subtle.digest('SHA-256', oracleBody)).toString('hex')
  const oracleReq = { method: 'GET', url: 'https://oracle.chronolog.test/fx' }
  const oracleReqDigest = await httpRequestDigest(oracleReq)
  const rawReq = encoder.encode('GET /fx HTTP/1.1\r\nHost: oracle.chronolog.test\r\nAuthorization: Bearer top-secret-api-key\r\n\r\n')
  const secretStart = Buffer.from(rawReq).indexOf('Authorization: Bearer top-secret-api-key')
  const redactedReq = await createRedactedTranscript(rawReq, [{ start: secretStart, end: secretStart + 'Authorization: Bearer top-secret-api-key'.length }])
  const originProof = await signHttpOriginProof({
    provider: 'tlsnotary',
    serverName: 'oracle.chronolog.test',
    requestDigest: oracleReqDigest,
    method: 'GET',
    url: oracleReq.url,
    status: 200,
    responseSha256: oracleSha,
    fetchedAtMs: 1_700_000_000_000,
    redactedRequest: redactedReq,
  }, [{
    algorithm: 'ecdsa-p256-sha256',
    publicKey: notary.keyPair.publicKey,
    privateKey: notary.keyPair.privateKey,
  }])
  const httpReceipt: HttpReceipt = {
    format: HTTP_RECEIPT_FORMAT,
    id: 'oracle-fx-1',
    requestDigest: oracleReqDigest,
    origin: 'https://oracle.chronolog.test',
    approval: 'once',
    fetchedAtMs: 1_700_000_000_000,
    status: 200,
    sha256: oracleSha,
    base64: Buffer.from(oracleBody).toString('base64'),
  }
  const verifiedOracle = await attachHttpOriginProof(httpReceipt, originProof)
  const httpPolicy = {
    allowedProviders: ['tlsnotary'] as const,
    trustedNotaries: [notary.keyId],
    allowedServerNames: ['oracle.chronolog.test'],
    requireRedactedAuth: true,
    nowMs: 1_700_000_000_500,
  }

  const ledgerPolicy = {
    minAssurance: 'build-quorum' as const,
    allowedEnvRoots: [envRoot],
    quorumPolicy: {
      trustedPrincipals: [builder1.principalId, builder2.principalId],
      threshold: 2,
    },
    httpPolicy,
  }
  const bridge = coprocessor.ledger({ ledgerTopic: 'ledger/treasury', policy: ledgerPolicy })
  const { envelope, envelopeRef, atomicTopicUpdate } = await bridge.executeForLedger({
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: encoder.encode('invoice-42'),
    preBalances,
    postings: [
      { account: 'treasury', asset: 'USD', delta: '-1000' },
      { account: 'vendor', asset: 'USD', delta: '1000' },
    ],
    stateReadWitnesses: [{ key: 'treasury', value: preBalances.treasury, proof: treasuryProof }],
    oracleReceipts: [verifiedOracle],
    signers: [
      { publicKeyHex: builder1.publicKeyHex, privateKey: builder1.privateKey },
      { publicKeyHex: builder2.publicKeyHex, privateKey: builder2.privateKey },
    ],
  })
  assert.match(envelopeRef, /^cas:sha256-[0-9a-f]{64}$/u)
  assert.equal(atomicTopicUpdate.topic, 'ledger/treasury')
  assert.equal(atomicTopicUpdate.command, 'applyVerifiableCompute')

  const anyEnvelope = await coprocessor.verifyAny(envelope, { ledgerPolicy })
  assert.equal(anyEnvelope.ok, true)
  assert.equal(anyEnvelope.format, LEDGER_COMPUTE_ENVELOPE_FORMAT)
  assert.equal(anyEnvelope.assuranceTier, 'build-quorum')

  // 5. Verified on-log UI build anchored to the exact ledger transition + strict CSP + 2-of-2 rebuild quorum
  const sourceBlob = await putBlobDag(cas, encoder.encode('export const ui = 1\n'), 'public')
  const sourceRoot = casRef(sourceBlob.hash)
  const uiBuild = await coprocessor.ui.build({
    appName: 'treasury-dashboard',
    version: '1.0.0',
    branch: 'main',
    sourceRoot,
    builderPackage: 'tendril-build',
    buildCommand: ['tendril-build', 'src/index.ts'],
    files: {
      'index.html': encoder.encode('<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body><div id="app"></div><script type="module" src="./app.js"></script></body></html>'),
      'app.js': encoder.encode('console.log("verified treasury ui")\n'),
      'style.css': encoder.encode('body { font-family: system-ui; }\n'),
    },
    ledgerAnchor: {
      ledgerTopic: 'ledger/treasury',
      stateRoot: envelope.transitionWitness.postStateRoot,
      transitionWitness: envelope.transitionWitness,
    },
    signers: [
      { publicKeyHex: builder1.publicKeyHex, privateKey: builder1.privateKey },
      { publicKeyHex: builder2.publicKeyHex, privateKey: builder2.privateKey },
    ],
  })
  const uiPolicy = {
    minAssurance: 'build-quorum' as const,
    allowedEnvRoots: [envRoot],
    verifyEnv: true,
    trustedBuilders: [builder1.principalId, builder2.principalId],
    builderQuorum: 2,
    expectLedgerStateRoot: envelope.transitionWitness.postStateRoot,
  }
  const anyUi = await coprocessor.verifyAny(uiBuild.manifest, { uiPolicy })
  assert.equal(anyUi.ok, true)
  assert.equal(anyUi.format, VERIFIED_UI_BUILD_FORMAT)
  assert.equal(anyUi.assuranceTier, 'build-quorum')

  // 6. Live on-log agent axioms + conforming agent session + live mid-session axiom upgrade
  const axiomsV1 = await coprocessor.agents.createAxioms({
    version: 1,
    prevAxiomsRoot: null,
    effectiveAtMs: 1_700_000_000_000,
    execution: {
      allowedEnvRoots: [envRoot],
      minAssurance: 'build-quorum',
      maxFuelPerAction: 500_000_000,
      maxMemoryBytes: 64 * 1024 * 1024,
      requireProvableOutcome: true,
      allowWritePaths: ['/mnt/workspace/'],
      denyWritePaths: ['/mnt/secrets/'],
      allowTopics: ['vfs', 'ledger/treasury'],
    },
    ledger: {
      requireBalanced: true,
      denyOverdraft: true,
      maxSpendPerTx: { USD: '1500' },
      maxSpendPerEpoch: { USD: '2000' },
      allowedCounterparties: ['vendor'],
    },
    inference: {
      requireInferenceProof: true,
      allowedInferenceModes: ['zktls'],
      requireRedactedCredentials: true,
    },
  }, [
    { publicKeyHex: gov1.publicKeyHex, privateKey: gov1.privateKey },
    { publicKeyHex: gov2.publicKeyHex, privateKey: gov2.privateKey },
  ])

  const session = await coprocessor.agents.createSession({
    sessionId: 'treasury-session-1',
    agentId: 'treasury-agent-1',
    initialAxioms: axiomsV1,
    createdAtMs: 1_700_000_000_100,
  })
  const turn1BaseAction = {
    agentId: 'treasury-agent-1',
    actionId: 'pay-vendor-1',
    timestampMs: 1_700_000_000_200,
    workspaceRoot: sourceRoot,
    ledgerStateRoot: envelope.transitionWitness.preStateRoot,
    toolReceipts: [directReceipt],
    wrotePaths: ['/mnt/workspace/report.txt'],
    wroteTopics: ['ledger/treasury'],
    ledgerTransition: envelope.transitionWitness,
    inferenceReceipt: { kind: 'zktls' as const, receipt: verifiedOracle },
    assuranceTier: 'build-quorum' as const,
  }
  const turn1CoApproval = await createAgentCoApproval(turn1BaseAction, axiomsV1.axiomsRoot, [
    { publicKeyHex: builder1.publicKeyHex, privateKey: builder1.privateKey },
    { publicKeyHex: builder2.publicKeyHex, privateKey: builder2.privateKey },
  ])
  const agentQuorumPolicy = {
    trustedPrincipals: [builder1.principalId, builder2.principalId],
    threshold: 2,
  }
  const turn1 = await coprocessor.agents.appendTurn({
    session,
    action: { ...turn1BaseAction, coApproval: turn1CoApproval },
    stateContext: { httpPolicy, quorumPolicy: agentQuorumPolicy },
  })
  assert.equal(turn1.ok, true)
  const verifiedSession = await coprocessor.agents.verifySession(turn1.session, undefined, {
    httpPolicy,
    quorumPolicy: agentQuorumPolicy,
  })
  assert.equal(verifiedSession.ok, true, verifiedSession.errors.join('; '))

  // Live upgrade to v2 tightening maxSpendPerTx to 500 USD -> next 1000 USD turn fails closed!
  const axiomsV2 = await coprocessor.agents.createAxioms({
    version: 2,
    prevAxiomsRoot: axiomsV1.axiomsRoot,
    effectiveAtMs: 1_700_000_000_300,
    execution: axiomsV1.axioms.execution,
    ledger: { ...axiomsV1.axioms.ledger, maxSpendPerTx: { USD: '500' } },
    inference: axiomsV1.axioms.inference,
  }, [
    { publicKeyHex: gov1.publicKeyHex, privateKey: gov1.privateKey },
    { publicKeyHex: gov2.publicKeyHex, privateKey: gov2.privateKey },
  ])
  const upgraded = await coprocessor.agents.upgradeAxioms(turn1.session, axiomsV2)
  const rejectedTurn2 = await coprocessor.agents.appendTurn({
    session: upgraded,
    action: {
      agentId: 'treasury-agent-1',
      actionId: 'pay-vendor-2',
      timestampMs: 1_700_000_000_400,
      workspaceRoot: sourceRoot,
      ledgerStateRoot: envelope.transitionWitness.preStateRoot,
      toolReceipts: [directReceipt],
      wrotePaths: ['/mnt/workspace/report2.txt'],
      wroteTopics: ['ledger/treasury'],
      ledgerTransition: envelope.transitionWitness,
      inferenceReceipt: { kind: 'zktls', receipt: verifiedOracle },
      assuranceTier: 'build-quorum',
    },
    stateContext: { httpPolicy },
  })
  assert.equal(rejectedTurn2.ok, false)
  assert.ok(rejectedTurn2.violations.some(v => v.code === 'AXIOM_SPEND_TX_EXCEEDED'))

  // 7. TEE quote verification + deterministic overturn quarantine + O(log N) quantum dispute escalation
  const measurement = 'aa'.repeat(32)
  const teeBinding = {
    ...buildLedgerTeeBinding(envelope, { drvHash: envelope.envelopeDigest, nonce: 'cc'.repeat(16) }),
    outputRoot: 'bb'.repeat(32), // dishonest output root signed by a compromised enclave!
  }
  const badQuote = await signTeeAttestation({
    platform: 'intel-tdx',
    measurement,
    tcbStatus: 'UpToDate',
    debugDisabled: true,
    issuedAtMs: 1_700_000_000_000,
    expiresAtMs: 1_700_000_060_000,
    binding: teeBinding,
  }, {
    algorithm: 'ecdsa-p256-sha256',
    publicKey: teeKey.keyPair.publicKey,
    privateKey: teeKey.keyPair.privateKey,
  })
  const teePolicy = {
    allowedPlatforms: ['intel-tdx'] as const,
    allowedMeasurements: [measurement],
    trustedKeyIds: [teeKey.keyId],
    nowMs: 1_700_000_000_500,
  }
  const beforeOverturn = await coprocessor.verifyAny(badQuote, { teePolicy })
  assert.equal(beforeOverturn.ok, true)

  const overturn = await coprocessor.dispute.challengeTee({
    envelope: badQuote,
    authoritativeOutputRoot: directReceipt.transcript.outputDigest,
    authoritativeReadsRoot: directReceipt.transcript.readsMerkleRoot,
    evidenceKind: 'canonical-execution',
    evidenceRef: envelopeRef,
    challengerPublicKeyHex: gov1.publicKeyHex,
    challengerPrivateKey: gov1.privateKey,
    nowMs: 1_700_000_000_600,
  })
  await coprocessor.teeQuarantine.recordOverturn(overturn, { expectedEnvelope: badQuote })
  const afterOverturn = await coprocessor.verifyAny(badQuote, {
    teePolicy: coprocessor.teeQuarantine.applyToPolicy(teePolicy),
  })
  assert.equal(afterOverturn.ok, false)

  // Verify dispute escalation + O(log N) bisection helper
  const makeStep = (i: number, salt: string): QuantumStepCommitment => ({
    stepIndex: i,
    ramRoot: `cas:sha256-${salt.repeat(32)}`,
    checkpointRoot: `cas:sha256-${String(i).padStart(64, '0')}`,
    inputDigest: '11'.repeat(32),
    outputDigest: '22'.repeat(32),
    fuelUsed: i * 1000,
  })
  const honestTrace = Array.from({ length: 5 }, (_, i) => makeStep(i, 'a1'))
  const corruptTrace = honestTrace.map((s, i) => (i >= 3 ? makeStep(i, 'f9') : s))
  const defenderTree = await buildTraceMerkleTree(corruptTrace)
  const bisection = await coprocessor.dispute.runBisection({
    drvHash: envelope.envelopeDigest,
    envRoot,
    moduleRef: envelope.moduleRef,
    startStep: 0,
    endStep: 4,
    defenderId: 'defender-1',
    challengerId: 'challenger-1',
    defenderTrace: corruptTrace,
    challengerTrace: honestTrace,
    defenderTraceRoot: defenderTree.traceRoot,
    proveDefenderStep: i => {
      const p = defenderTree.prove(i)
      if (!p) throw new Error('missing proof')
      return p
    },
    startTimeMs: 1_700_000_001_000,
    stepTimeoutMs: 60_000,
    verifyStep: async ({ toStep }) => ({
      authoritativeEnd: honestTrace[toStep]!,
      proofKind: 'zk-quantum-step',
      proofRef: envelopeRef,
    }),
  })
  assert.equal(bisection.verdict.winner, 'challenger')
  assert.equal(bisection.verdict.faultyStep, 3)

  // Suppress unused helper lint check (and verify helper produces canonical objects)
  const qStmt = buildLedgerQuorumStatement(envelope, envelope.envelopeDigest)
  const qCert = await createQuorumCertificate({
    domain: 'chronolog/ledger-compute/v1',
    statement: qStmt,
    signers: [{ publicKeyHex: builder1.publicKeyHex, privateKey: builder1.privateKey }],
  })
  const anyQuorum = await coprocessor.verifyAny(qCert, {
    quorumPolicy: {
      expectedDomain: 'chronolog/ledger-compute/v1',
      expectedStatement: qStmt,
      trustedPrincipals: [builder1.principalId],
      threshold: 1,
    },
  })
  assert.equal(anyQuorum.ok, true)
  const txWitness = await proveLedgerTransition({
    preBalances,
    postings: [{ account: 'treasury', asset: 'USD', delta: '-10' }, { account: 'agent', asset: 'USD', delta: '10' }],
  })
  const txVerify = await verifyVerifiableArtifact(txWitness)
  assert.equal(txVerify.ok, true)
  assert.equal(txVerify.assuranceTier, 'executed')
  assert.match(await hashQuantumCommitment(honestTrace[0]!), /^[0-9a-f]{64}$/u)
})

test('security regressions: verifyVerifiableArtifact policy binding & assurance caps, release-trust deduplication, provenance hex validation, and chronolog.py canonical string deltas', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const builder1 = await makeKey()
  const builder2 = await makeKey()
  const coprocessor = createVerifiableCoprocessor({ cas })
  const { envRoot } = await coprocessor.env.create({
    name: 'sdk-sec-env',
    packages: { base64: { name: 'base64', wasmBytes: base64Wasm } },
  })
  const otherEnvRoot = 'cas:sha256-' + '99'.repeat(32)
  const otherModuleRef = 'cas:sha256-' + '88'.repeat(32)

  // 1. VERIFIABLE_RECEIPT_FORMAT & VERIFIABLE_TRANSCRIPT_FORMAT:
  //    - never return 'signed' or self-asserted higher assuranceTier (always 'executed')
  //    - enforce expectEnvRoot and expectModuleRef
  //    - validate malformed shapes without throwing and bind output to transcript
  const receipt = await coprocessor.run({
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: encoder.encode('sdk-sec'),
  })

  const transcriptRes = await verifyVerifiableArtifact(receipt.transcript, { expectEnvRoot: envRoot })
  assert.equal(transcriptRes.ok, true)
  assert.equal(transcriptRes.format, VERIFIABLE_TRANSCRIPT_FORMAT)
  assert.equal(transcriptRes.assuranceTier, 'executed')

  const transcriptBadEnv = await verifyVerifiableArtifact(receipt.transcript, { expectEnvRoot: otherEnvRoot })
  assert.equal(transcriptBadEnv.ok, false)
  assert.ok(transcriptBadEnv.reasons.includes('VERIFIABLE_ENV_ROOT_MISMATCH'))

  const receiptSelfInflated = { ...receipt, assuranceTier: 'zk-proven' }
  const receiptRes = await verifyVerifiableArtifact(receiptSelfInflated, { expectEnvRoot: envRoot })
  assert.equal(receiptRes.ok, true)
  assert.equal(receiptRes.assuranceTier, 'executed')

  const receiptForgedOutput = {
    ...receipt,
    output: { ...receipt.output, stdout: 'tampered' },
  }
  const receiptForgedRes = await verifyVerifiableArtifact(receiptForgedOutput)
  assert.equal(receiptForgedRes.ok, false)
  assert.ok(receiptForgedRes.reasons.includes('VERIFIABLE_RECEIPT_OUTPUT_MISMATCH'))

  const malformedReceiptRes = await verifyVerifiableArtifact({ format: VERIFIABLE_RECEIPT_FORMAT })
  assert.equal(malformedReceiptRes.ok, false)
  assert.ok(malformedReceiptRes.reasons.includes('VERIFIABLE_RECEIPT_SHAPE_INVALID'))

  // 2. LEDGER_COMPUTE_ENVELOPE_FORMAT: catches invalid envelope fields cleanly without throwing & enforces expectEnvRoot/expectModuleRef
  const malformedLedgerRes = await verifyVerifiableArtifact(
    { format: LEDGER_COMPUTE_ENVELOPE_FORMAT, ledgerTopic: '', envRoot: 'not-a-cas-ref' },
    { cas },
  )
  assert.equal(malformedLedgerRes.ok, false)

  const bridge = coprocessor.ledger({
    ledgerTopic: 'ledger/sec',
    policy: { minAssurance: 'unverified' },
  })
  const { envelope } = await bridge.executeForLedger({
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: 'sec',
    preBalances: { a: { USD: '100' }, b: { USD: '0' } },
    postings: [{ account: 'a', asset: 'USD', delta: '-10' }, { account: 'b', asset: 'USD', delta: '10' }],
  })
  const ledgerBadEnv = await verifyVerifiableArtifact(envelope, {
    cas,
    ledgerPolicy: { minAssurance: 'unverified' },
    expectEnvRoot: otherEnvRoot,
  })
  assert.equal(ledgerBadEnv.ok, false)
  const ledgerBadMod = await verifyVerifiableArtifact(envelope, {
    cas,
    ledgerPolicy: { minAssurance: 'unverified' },
    expectModuleRef: otherModuleRef,
  })
  assert.equal(ledgerBadMod.ok, false)
  assert.ok(ledgerBadMod.reasons.includes('VERIFIABLE_MODULE_REF_MISMATCH'))

  // 3. VERIFIED_UI_BUILD_FORMAT enforces expectEnvRoot and expectModuleRef
  const srcBlob = await putBlobDag(cas, encoder.encode('ui'), 'public')
  const uiBuilt = await coprocessor.ui.build({
    appName: 'sec-ui',
    version: '1.0.0',
    branch: 'main',
    sourceRoot: casRef(srcBlob.hash),
    builderPackage: 'tendril-build',
    buildCommand: ['tendril-build'],
    files: { 'index.html': encoder.encode('<!doctype html><html><body>ok</body></html>') },
    signers: [{ publicKeyHex: builder1.publicKeyHex, privateKey: builder1.privateKey }],
  })
  const uiPolicy = { trustedBuilders: [builder1.principalId], builderQuorum: 1 }
  const uiBadEnv = await verifyVerifiableArtifact(uiBuilt.manifest, { cas, uiPolicy, expectEnvRoot: otherEnvRoot })
  assert.equal(uiBadEnv.ok, false)
  const uiBadMod = await verifyVerifiableArtifact(uiBuilt.manifest, { cas, uiPolicy, expectModuleRef: otherModuleRef })
  assert.equal(uiBadMod.ok, false)
  assert.ok(uiBadMod.reasons.includes('VERIFIABLE_MODULE_REF_MISMATCH'))

  // 4. release-trust.ts: invalid a.signer fails safely without throwing; same builder with both 3904-hex pubkey and 64-hex id counts only ONCE toward quorum!
  const rel: RegistryEntry = {
    name: 'pkg',
    version: '1.0.0',
    pkgRef: 'cas:sha256-' + '11'.repeat(32),
    publisher: builder1.principalId,
    runtime: 'wasi-proc-v3',
    drvRef: 'cas:sha256-' + '22'.repeat(32),
    attestations: [
      { kind: 'build', signer: 'not-a-valid-key', drvRef: 'cas:sha256-' + '22'.repeat(32), runtime: 'wasi-proc-v3' },
      { kind: 'audit', signer: null as never, verdict: 'revoked' },
      { kind: 'build', signer: builder1.publicKeyHex, drvRef: 'cas:sha256-' + '22'.repeat(32), runtime: 'wasi-proc-v3' },
      { kind: 'build', signer: builder1.principalId, drvRef: 'cas:sha256-' + '22'.repeat(32), runtime: 'wasi-proc-v3' },
    ],
  }
  const dedupVerdict = verifyRelease(rel, {
    publishers: [builder1.principalId],
    builders: [builder1.principalId, builder2.principalId],
    quorum: 2,
  })
  assert.equal(dedupVerdict.ok, false)
  assert.equal(dedupVerdict.reason, 'rebuild-quorum')
  assert.equal(dedupVerdict.builders.length, 1)

  // 5. provenance.ts: runVerification validates 64-hex digests and rejects malformed writesTopics
  const badDigestProv = runProvenance({
    opId: 'op-1',
    result: {
      exitCode: 0,
      verification: {
        format: 'chronolog-run-verification/v1',
        readsDigest: 'not-hex',
        wroteDigest: 'a'.repeat(64),
        writesTopics: ['ledger'],
        resultDigest: 'b'.repeat(64),
        provable: true,
      },
    },
  })
  assert.equal(badDigestProv?.verification, null)

  const badTopicsProv = runProvenance({
    opId: 'op-2',
    result: {
      exitCode: 0,
      verification: {
        format: 'chronolog-run-verification/v1',
        readsDigest: 'a'.repeat(64),
        wroteDigest: 'b'.repeat(64),
        writesTopics: 'ledger' as never,
        resultDigest: 'c'.repeat(64),
        provable: true,
      },
    },
  })
  assert.equal(badTopicsProv?.verification, null)

  // 6. chronolog.py: ledger_verify_postings emits canonical decimal string delta (> 2**53-1 safe) and ONLY whitelisted keys
  const pyOut = execFileSync(
    'python3',
    [
      '-c',
      [
        'import importlib.util, json',
        'spec = importlib.util.spec_from_file_location("chronolog", "packages/wasm-os/src/chronolog.py")',
        'mod = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(mod)',
        'big = 2**60 + 7',
        'res = mod.ledger_verify_postings([',
        '  {"account": "a", "asset": "WEI", "delta": -big, "injected": "evil"},',
        '  {"account": "b", "asset": "WEI", "delta": big, "extra": 123},',
        '])',
        'print(json.dumps(res))',
      ].join('\n'),
    ],
    { encoding: 'utf8' },
  )
  const parsedPy = JSON.parse(pyOut) as Array<Record<string, unknown>>
  assert.deepEqual(parsedPy, [
    { account: 'a', asset: 'WEI', delta: '-1152921504606846983' },
    { account: 'b', asset: 'WEI', delta: '1152921504606846983' },
  ])
})
