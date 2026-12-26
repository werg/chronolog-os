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
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore, casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { generateSigningKeyPair } from '@chronolog/peer-session/signing'
import { principalOf } from '../packages/wasm-os/src/principal.ts'
import {
  buildLedgerQuorumStatement,
  buildLedgerTeeBinding,
  buildStateMerkleTree,
  buildTraceMerkleTree,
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
  const turn1 = await coprocessor.agents.appendTurn({
    session,
    action: {
      agentId: 'treasury-agent-1',
      actionId: 'pay-vendor-1',
      timestampMs: 1_700_000_000_200,
      workspaceRoot: sourceRoot,
      ledgerStateRoot: envelope.transitionWitness.preStateRoot,
      toolReceipts: [directReceipt],
      wrotePaths: ['/mnt/workspace/report.txt'],
      wroteTopics: ['ledger/treasury'],
      ledgerTransition: envelope.transitionWitness,
      inferenceReceipt: { kind: 'zktls', receipt: verifiedOracle },
      assuranceTier: 'build-quorum',
    },
    stateContext: { httpPolicy },
  })
  assert.equal(turn1.ok, true)
  const verifiedSession = await coprocessor.agents.verifySession(turn1.session)
  assert.equal(verifiedSession.ok, true)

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
  await coprocessor.teeQuarantine.recordOverturn(overturn)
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
  assert.equal((await verifyVerifiableArtifact(txWitness)).ok, true)
  assert.match(await hashQuantumCommitment(honestTrace[0]!), /^[0-9a-f]{64}$/u)
})
