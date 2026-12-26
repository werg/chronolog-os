// SPDX-License-Identifier: MIT
// Mandatory-by-default verifiability upgrades:
// 1. `assessWasmVerifiability` & mandatory compile-budget / memory diagnostics in `wasm-admit.ts`
// 2. Native zkTLS / witness `originProof` attachment, enforcement & `verifyGatewayReceipt` in `http.ts`
// 3. Auto-detecting `chronolog zk verify` & unified `chronolog zk check-admit` in `cli.ts`

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createLogIdentity, generateSigningKeyPair } from '@chronolog/peer-session'
import { bytesToHex, principalOf } from '@chronolog/peer-session/canonical'
import { WASM_COMPILE_BUDGET } from '@chronolog/peer-session/kernel'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import {
  HTTP_RECEIPT_FORMAT,
  releaseHttpRequest,
  verifyGatewayReceipt,
  type HttpReceipt,
  type HttpRequest,
} from '../packages/wasm-os/src/http.ts'
import {
  createQuorumCertificate,
  LEDGER_TRANSITION_FORMAT,
  proveLedgerTransition,
  QUORUM_CERT_FORMAT,
} from '../packages/wasm-os/src/verifiable-circuits.ts'
import {
  computeHttpOriginSignerId,
  createRedactedTranscript,
  exportHttpOriginPublicKeySpki,
  signHttpOriginProof,
  type HttpOriginTrustPolicy,
} from '../packages/wasm-os/src/verifiable-http.ts'
import {
  signTeeAttestation,
  TEE_ATTESTATION_FORMAT,
} from '../packages/wasm-os/src/verifiable-tee.ts'
import {
  admitWasmProgram,
  assessWasmVerifiability,
  DEFAULT_VERIFIABLE_PROFILE,
} from '../packages/wasm-os/src/wasm-admit.ts'
import { ZK_WASM_PATH } from '../packages/wasm-os/src/zk.ts'
import { ownedTempDir } from './temp-dir.ts'

const fixturePath = (rel: string) => new URL(`fixtures/${rel}`, import.meta.url).pathname
const base64Wasm = new Uint8Array(readFileSync(fixturePath('zk/base64.wasm')))
const dlopenWasm = new Uint8Array(readFileSync(fixturePath('dlopen-job/main.wasm')))
const zkWasm = new Uint8Array(readFileSync(ZK_WASM_PATH))

function uleb128(value: number): number[] {
  const out: number[] = []
  let v = value >>> 0
  do {
    let byte = v & 0x7f
    v >>>= 7
    if (v !== 0) byte |= 0x80
    out.push(byte)
  } while (v !== 0)
  return out
}

function wasmSection(id: number, body: readonly number[]): number[] {
  return [id, ...uleb128(body.length), ...body]
}

function wasmString(text: string): number[] {
  const bytes = [...new TextEncoder().encode(text)]
  return [...uleb128(bytes.length), ...bytes]
}

function buildMinimalWasm(options: {
  exportMemory?: boolean
  extraLocals?: number
  extraBlocks?: number
} = {}): Uint8Array<ArrayBuffer> {
  const { exportMemory = true, extraLocals = 0, extraBlocks = 0 } = options
  const sections: number[] = [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...wasmSection(1, [1, 0x60, 0, 0]),
    ...wasmSection(3, [1, 0]),
  ]
  if (exportMemory) {
    sections.push(...wasmSection(5, [1, 0x00, 1]))
  }
  const exportEntries: number[] = [...wasmString('_start'), 0x00, 0]
  let exportCount = 1
  if (exportMemory) {
    exportCount += 1
    exportEntries.push(...wasmString('memory'), 0x02, 0)
  }
  sections.push(...wasmSection(7, [...uleb128(exportCount), ...exportEntries]))

  const localsPart = extraLocals > 0 ? [1, ...uleb128(extraLocals), 0x7f] : [0]
  const bodyBytes: number[] = [...localsPart]
  for (let i = 0; i < extraBlocks; i++) bodyBytes.push(0x02, 0x40, 0x0b)
  bodyBytes.push(0x0b)
  sections.push(...wasmSection(10, [1, ...uleb128(bodyBytes.length), ...bodyBytes]))

  const out = new Uint8Array(sections)
  assert.equal(WebAssembly.validate(out), true)
  return out
}

function fakeHttpApp(): Pick<import('../packages/wasm-os/src/http.ts').HttpApp, 'content' | 'publicKeyHex' | 'logId'> {
  const blobs = new Map<string, Uint8Array>()
  const identity = createLogIdentity()
  return {
    logId: 'log-verifiable-http-test',
    publicKeyHex: identity.publicKeyHex,
    content: {
      async get(ref: unknown) {
        const key = typeof ref === 'string' ? ref : (ref as { hash?: string })?.hash ?? ''
        return blobs.get(key) ?? null
      },
      async put(bytes: Uint8Array) {
        const hash = 'bb'.repeat(32)
        blobs.set(hash, new Uint8Array(bytes))
        return { hash, id: hash } as unknown as Awaited<ReturnType<import('../packages/wasm-os/src/http.ts').Session['content']['put']>>
      },
    },
  }
}

test('1. assessWasmVerifiability and mandatory compileCost/hasExportedMemory diagnostics on every admission', () => {
  assert.equal(DEFAULT_VERIFIABLE_PROFILE, 'verifiable-sp1')

  // base64.wasm: zero blockers, provable by both risc0 and sp1
  const b64 = assessWasmVerifiability(base64Wasm)
  assert.equal(b64.profile, 'verifiable-sp1')
  assert.equal(b64.provable, true)
  assert.deepEqual(b64.provableBy, ['risc0', 'sp1'])
  assert.equal(b64.hasExportedMemory, true)
  assert.equal(b64.compileCost.withinBudget, true)
  assert.equal(b64.compileCost.budget, WASM_COMPILE_BUDGET)
  assert.deepEqual(b64.unprovableImports, [])
  assert.deepEqual(b64.sp1HostImportsUsed, [])
  assert.deepEqual(b64.blockers, [])

  // zk.wasm: uses chronolog_proc.zk_verify -> provable by ['sp1'] only
  const zkDefault = assessWasmVerifiability(zkWasm)
  assert.equal(zkDefault.provable, true)
  assert.deepEqual(zkDefault.provableBy, ['sp1'])
  assert.deepEqual(zkDefault.sp1HostImportsUsed, ['chronolog_proc.zk_verify'])
  assert.deepEqual(zkDefault.unprovableImports, [])
  assert.deepEqual(zkDefault.blockers, [])

  // Under stricter 'verifiable' (RISC Zero + SP1) profile, zk.wasm reports blocker naming chronolog_proc.zk_verify
  const zkRisc0 = assessWasmVerifiability(zkWasm, { profile: 'verifiable' })
  assert.equal(zkRisc0.provable, false)
  assert.deepEqual(zkRisc0.provableBy, ['sp1'])
  assert.deepEqual(zkRisc0.unprovableImports, ['chronolog_proc.zk_verify'])
  assert.ok(zkRisc0.blockers.some(b => b.includes('chronolog_proc.zk_verify')))

  // dlopen-job/main.wasm: unprovable dynamic linking imports, blockers name env.dlopen, provableBy: []
  const dlopen = assessWasmVerifiability(dlopenWasm)
  assert.equal(dlopen.provable, false)
  assert.deepEqual(dlopen.provableBy, [])
  assert.ok(dlopen.unprovableImports.includes('env.dlopen'))
  assert.ok(dlopen.blockers.some(b => b.includes('env.dlopen')))

  // admitWasmProgram always attaches compileCost and hasExportedMemory even for non-verifiable profiles
  for (const profile of ['wasi', 'posix', 'runtime'] as const) {
    const admitted = admitWasmProgram(base64Wasm, { profile })
    assert.equal(admitted.hasExportedMemory, true)
    assert.equal(admitted.compileCost.withinBudget, true)
    assert.equal(admitted.compileCost.budget, WASM_COMPILE_BUDGET)
    assert.equal(admitted.verifiableReport, null)
  }

  // Mandatory compile-budget enforcement by default on posix profile, with explicit opt-out
  const overBudgetWasm = buildMinimalWasm({ extraLocals: 5000, extraBlocks: 3400 })
  assert.throws(
    () => admitWasmProgram(overBudgetWasm, { profile: 'posix' }),
    (err: unknown) => (err as { code?: string }).code === 'WASM_ADMIT_COMPILE_BUDGET_EXCEEDED',
  )
  const bypassed = admitWasmProgram(overBudgetWasm, { profile: 'posix', enforceCompileBudget: false })
  assert.equal(bypassed.hasExportedMemory, true)
  assert.equal(bypassed.compileCost.withinBudget, false)
  assert.ok(bypassed.compileCost.cost > WASM_COMPILE_BUDGET)

  const overBudgetReport = assessWasmVerifiability(overBudgetWasm)
  assert.equal(overBudgetReport.provable, false)
  assert.deepEqual(overBudgetReport.provableBy, [])
  assert.equal(overBudgetReport.compileCost.withinBudget, false)
  assert.ok(overBudgetReport.blockers.some(b => b.includes('exceeds budget')))
})

test('2. http.ts attachOriginProof, requireOriginProof, and verifyGatewayReceipt accept verified tlsnotary/reclaim-witness receipts and refuse missing or tampered proofs', async () => {
  const app = fakeHttpApp()
  const request: HttpRequest = {
    format: 'chronolog-http/v2',
    id: 'quote-btc',
    url: 'https://api.exchange.example/v1/ticker',
    method: 'GET',
  }
  const responseBody = '{"symbol":"BTC-USD","price":"95000.00"}'
  const fetchFn: typeof fetch = async () => new Response(responseBody, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
  const approve = async () => 'once' as const

  // Generate real WebCrypto ECDSA P-256 notary and two Ed25519 witnesses
  const notaryKeys = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )
  const notarySpki = await exportHttpOriginPublicKeySpki(notaryKeys.publicKey)
  const notaryId = await computeHttpOriginSignerId(notarySpki)

  const witness1Keys = (await globalThis.crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const witness2Keys = (await globalThis.crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const witness1Id = await computeHttpOriginSignerId(await exportHttpOriginPublicKeySpki(witness1Keys.publicKey))
  const witness2Id = await computeHttpOriginSignerId(await exportHttpOriginPublicKeySpki(witness2Keys.publicKey))

  const rawTranscript = 'GET /v1/ticker HTTP/1.1\r\nHost: api.exchange.example\r\nAuthorization: Bearer top-secret-token\r\n\r\n'
  const tokenStart = rawTranscript.indexOf('Bearer top-secret-token')
  const redactedRequest = await createRedactedTranscript(rawTranscript, [
    { start: tokenStart, end: tokenStart + 'Bearer top-secret-token'.length, label: 'auth' },
  ])

  const tlsNotaryPolicy: HttpOriginTrustPolicy = {
    allowedProviders: ['tlsnotary'],
    trustedNotaries: [notaryId],
    allowedServerNames: ['api.exchange.example'],
    requireRedactedAuth: true,
  }

  // 2a. Valid tlsnotary originProof attached + verified automatically under requireOriginProof: true
  const tlsReceipt = await releaseHttpRequest(app, request, {
    approve,
    fetchFn,
    originProofPolicy: tlsNotaryPolicy,
    requireOriginProof: true,
    attachOriginProof: async ({ receipt }) => signHttpOriginProof({
      provider: 'tlsnotary',
      serverName: 'api.exchange.example',
      requestDigest: receipt.requestDigest,
      method: 'GET',
      url: request.url,
      status: receipt.status ?? 200,
      responseSha256: receipt.sha256 ?? '',
      fetchedAtMs: receipt.fetchedAtMs,
      redactedRequest,
    }, [{ algorithm: 'ecdsa-p256-sha256', privateKey: notaryKeys.privateKey, publicKey: notaryKeys.publicKey }]),
  })
  assert.ok(tlsReceipt !== null)
  assert.equal(tlsReceipt.error, undefined)
  assert.equal(tlsReceipt.format, HTTP_RECEIPT_FORMAT)
  assert.ok(tlsReceipt.originProof !== undefined)

  const directVerdict = await verifyGatewayReceipt(tlsReceipt, tlsNotaryPolicy)
  assert.equal(directVerdict.ok, true)
  if (directVerdict.ok) {
    assert.equal(directVerdict.provider, 'tlsnotary')
    assert.deepEqual(directVerdict.signers, [notaryId])
  }

  // 2b. Valid 2-of-2 reclaim-witness originProof accepted
  const witnessPolicy: HttpOriginTrustPolicy = {
    allowedProviders: ['reclaim-witness'],
    trustedWitnesses: [witness1Id, witness2Id],
    witnessQuorum: 2,
    allowedServerNames: ['api.exchange.example'],
  }
  const witnessReceipt = await releaseHttpRequest(app, request, {
    approve,
    fetchFn,
    originProofPolicy: witnessPolicy,
    requireOriginProof: true,
    attachOriginProof: async ({ receipt }) => signHttpOriginProof({
      provider: 'reclaim-witness',
      serverName: 'api.exchange.example',
      requestDigest: receipt.requestDigest,
      method: 'GET',
      url: request.url,
      status: receipt.status ?? 200,
      responseSha256: receipt.sha256 ?? '',
      fetchedAtMs: receipt.fetchedAtMs,
    }, [
      { algorithm: 'ed25519', privateKey: witness1Keys.privateKey, publicKey: witness1Keys.publicKey },
      { algorithm: 'ed25519', privateKey: witness2Keys.privateKey, publicKey: witness2Keys.publicKey },
    ]),
  })
  assert.ok(witnessReceipt !== null)
  assert.equal(witnessReceipt.error, undefined)
  const witnessVerdict = await verifyGatewayReceipt(witnessReceipt, witnessPolicy)
  assert.equal(witnessVerdict.ok, true)
  if (witnessVerdict.ok) {
    assert.equal(witnessVerdict.provider, 'reclaim-witness')
    assert.equal(witnessVerdict.signers.length, 2)
  }

  // 2c. requireOriginProof: true refuses responses with missing originProof (no hook or hook returns null)
  const missingProof1 = await releaseHttpRequest(app, request, {
    approve,
    fetchFn,
    originProofPolicy: tlsNotaryPolicy,
    requireOriginProof: true,
  })
  assert.equal(missingProof1?.error, 'origin_proof_invalid')
  assert.equal(missingProof1?.base64, undefined)

  const missingProof2 = await releaseHttpRequest(app, request, {
    approve,
    fetchFn,
    originProofPolicy: tlsNotaryPolicy,
    requireOriginProof: true,
    attachOriginProof: async () => null,
  })
  assert.equal(missingProof2?.error, 'origin_proof_invalid')

  // 2d. Tampered originProof (wrong responseSha256 / unredacted credential) refused immediately with origin_proof_invalid
  const tamperedReceipt = await releaseHttpRequest(app, request, {
    approve,
    fetchFn,
    originProofPolicy: tlsNotaryPolicy,
    attachOriginProof: async ({ receipt }) => signHttpOriginProof({
      provider: 'tlsnotary',
      serverName: 'api.exchange.example',
      requestDigest: receipt.requestDigest,
      method: 'GET',
      url: request.url,
      status: receipt.status ?? 200,
      responseSha256: '00'.repeat(32), // mismatched digest
      fetchedAtMs: receipt.fetchedAtMs,
    }, [{ algorithm: 'ecdsa-p256-sha256', privateKey: notaryKeys.privateKey, publicKey: notaryKeys.publicKey }]),
  })
  assert.equal(tamperedReceipt?.error, 'origin_proof_invalid')
  assert.equal(tamperedReceipt?.originProof, undefined)

  // Unredacted credential in transcript refused when requireRedactedAuth: true
  const unredactedTranscript = await createRedactedTranscript(rawTranscript, [])
  const unredactedReceipt = await releaseHttpRequest(app, request, {
    approve,
    fetchFn,
    originProofPolicy: tlsNotaryPolicy,
    requireOriginProof: true,
    attachOriginProof: async ({ receipt }) => signHttpOriginProof({
      provider: 'tlsnotary',
      serverName: 'api.exchange.example',
      requestDigest: receipt.requestDigest,
      method: 'GET',
      url: request.url,
      status: receipt.status ?? 200,
      responseSha256: receipt.sha256 ?? '',
      fetchedAtMs: receipt.fetchedAtMs,
      redactedRequest: unredactedTranscript,
    }, [{ algorithm: 'ecdsa-p256-sha256', privateKey: notaryKeys.privateKey, publicKey: notaryKeys.publicKey }]),
  })
  assert.equal(unredactedReceipt?.error, 'origin_proof_invalid')

  // 2e. verifyGatewayReceipt rejects missing originProof or tampered receipt body digest
  const plainReceipt: HttpReceipt = { ...tlsReceipt, originProof: undefined }
  const missingVerdict = await verifyGatewayReceipt(plainReceipt, tlsNotaryPolicy)
  assert.equal(missingVerdict.ok, false)
  if (!missingVerdict.ok) assert.equal(missingVerdict.code, 'HTTP_ORIGIN_INVALID_FORMAT')

  const mutatedBodyReceipt: HttpReceipt = { ...tlsReceipt, sha256: 'ff'.repeat(32) }
  const tamperedVerdict = await verifyGatewayReceipt(mutatedBodyReceipt, tlsNotaryPolicy)
  assert.equal(tamperedVerdict.ok, false)
  if (!tamperedVerdict.ok) assert.equal(tamperedVerdict.code, 'HTTP_RESPONSE_SHA256_MISMATCH')
})

test('3. chronolog zk verify auto-detects process proofs, ledger transitions, TEE attestations, quorum certs, and rejects unknown or tampered bundles', async t => {
  const dir = ownedTempDir('chronolog-zk-autodetect-')
  t.after(() => rm(dir, { force: true, recursive: true }))

  // 3a. Auto-detect chronolog-wasi-process-proof/v2 (base64.reference.bundle.json)
  const procStatement = await runCli(['zk', 'verify', fixturePath('zk/base64.reference.bundle.json')]) as {
    outcome: string
    exitCode: number
    module: string
  }
  assert.equal(procStatement.outcome, 'exit')
  assert.equal(procStatement.exitCode, 0)
  assert.match(procStatement.module, /^cas:sha256-[0-9a-f]{64}$/u)

  // 3b. Auto-detect chronolog-ledger-transition/v1 (valid + tampered rejected)
  const ledgerWitness = await proveLedgerTransition({
    preBalances: {
      alice: { USD: 100_00n },
      bob: { USD: 25_00n },
      treasury: { USD: 500_00n },
    },
    postings: [
      { account: 'alice', asset: 'USD', delta: -40_00n },
      { account: 'bob', asset: 'USD', delta: 40_00n },
    ],
  })
  const ledgerFile = join(dir, 'ledger-transition.json')
  await writeFile(ledgerFile, JSON.stringify(ledgerWitness))
  const ledgerResult = await runCli(['zk', 'verify', ledgerFile]) as {
    format: string
    ok: boolean
    touchedAccounts: string[]
    verifiedAssets: string[]
  }
  assert.equal(ledgerResult.format, LEDGER_TRANSITION_FORMAT)
  assert.equal(ledgerResult.ok, true)
  assert.deepEqual(ledgerResult.touchedAccounts, ['alice', 'bob'])
  assert.deepEqual(ledgerResult.verifiedAssets, ['USD'])

  const tamperedLedgerFile = join(dir, 'ledger-tampered.json')
  await writeFile(tamperedLedgerFile, JSON.stringify({ ...ledgerWitness, postStateRoot: '00'.repeat(32) }))
  await assert.rejects(runCli(['zk', 'verify', tamperedLedgerFile]), /ZK_VERIFY_LEDGER_INVALID/u)

  // 3c. Auto-detect chronolog-tee-attestation/v1 (structural + policy verify + tampered/untrusted rejected)
  const teeKeyPair = (await globalThis.crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const measurement = 'ab'.repeat(32)
  const teeEnvelope = await signTeeAttestation({
    platform: 'intel-tdx',
    measurement,
    tcbStatus: 'UpToDate',
    debugDisabled: true,
    issuedAtMs: 1_700_000_000_000,
    expiresAtMs: 1_800_000_000_000,
    binding: {
      envRoot: '11'.repeat(32),
      drvHash: '22'.repeat(32),
      inputDigest: '33'.repeat(32),
      readsRoot: '44'.repeat(32),
      outputRoot: '55'.repeat(32),
      nonce: 'nonce-1',
    },
  }, { algorithm: 'ed25519', privateKey: teeKeyPair.privateKey, publicKey: teeKeyPair.publicKey })

  const teeFile = join(dir, 'tee-attestation.json')
  await writeFile(teeFile, JSON.stringify(teeEnvelope))

  // Fail closed when either --trusted-key or --measurement is omitted (unless --unsafe-self-check is passed)
  await assert.rejects(runCli(['zk', 'verify', teeFile]), /ZK_VERIFY_TEE_POLICY_REQUIRED/u)
  await assert.rejects(
    runCli(['zk', 'verify', teeFile, '--trusted-key', teeEnvelope.keyId]),
    /ZK_VERIFY_TEE_POLICY_REQUIRED/u,
  )
  await assert.rejects(
    runCli(['zk', 'verify', teeFile, '--measurement', measurement]),
    /ZK_VERIFY_TEE_POLICY_REQUIRED/u,
  )

  const teeStruct = await runCli(['zk', 'verify', teeFile, '--unsafe-self-check']) as {
    format: string
    ok: boolean
    trustPolicyApplied: boolean
  }
  assert.equal(teeStruct.format, TEE_ATTESTATION_FORMAT)
  assert.equal(teeStruct.ok, true)
  assert.equal(teeStruct.trustPolicyApplied, false)

  // Even with one policy half + --unsafe-self-check, trustPolicyApplied MUST stay false
  const teePartialUnsafe = await runCli([
    'zk', 'verify', teeFile,
    '--trusted-key', teeEnvelope.keyId,
    '--unsafe-self-check',
  ]) as { ok: boolean, trustPolicyApplied: boolean }
  assert.equal(teePartialUnsafe.ok, true)
  assert.equal(teePartialUnsafe.trustPolicyApplied, false)

  const teeFull = await runCli([
    'zk', 'verify', teeFile,
    '--trusted-key', teeEnvelope.keyId,
    '--measurement', measurement,
  ]) as { format: string, ok: boolean, trustPolicyApplied: boolean }
  assert.equal(teeFull.ok, true)
  assert.equal(teeFull.trustPolicyApplied, true)

  await assert.rejects(
    runCli(['zk', 'verify', teeFile, '--trusted-key', '00'.repeat(32), '--measurement', measurement]),
    /ZK_VERIFY_TEE_INVALID:TEE_KEY_NOT_TRUSTED/u,
  )
  const tamperedTeeFile = join(dir, 'tee-tampered.json')
  await writeFile(tamperedTeeFile, JSON.stringify({ ...teeEnvelope, reportData: '00'.repeat(64) }))
  await assert.rejects(
    runCli(['zk', 'verify', tamperedTeeFile, '--trusted-key', teeEnvelope.keyId, '--measurement', measurement]),
    /ZK_VERIFY_TEE_INVALID:TEE_REPORT_DATA_MISMATCH/u,
  )

  // 3d. Auto-detect chronolog-quorum-cert/v1 (ML-DSA-65 + --trusted-signer, fail-closed without policy)
  const signerA = await generateSigningKeyPair()
  const signerB = await generateSigningKeyPair()
  const pubHexA = bytesToHex(signerA.publicKey)
  const pubHexB = bytesToHex(signerB.publicKey)
  const quorumCert = await createQuorumCertificate({
    domain: 'os/dev/release',
    statement: { envRoot: 'aa'.repeat(32), version: 1 },
    signers: [
      { publicKeyHex: pubHexA, privateKey: signerA.privateKey },
      { publicKeyHex: pubHexB, privateKey: signerB.privateKey },
    ],
  })
  const quorumFile = join(dir, 'quorum-cert.json')
  await writeFile(quorumFile, JSON.stringify(quorumCert))

  // Fail closed without --trusted-signer, and reject --threshold without --trusted-signer
  await assert.rejects(runCli(['zk', 'verify', quorumFile]), /ZK_VERIFY_QUORUM_POLICY_REQUIRED/u)
  await assert.rejects(
    runCli(['zk', 'verify', quorumFile, '--threshold', '1']),
    /ZK_VERIFY_QUORUM_INVALID:threshold-requires-trusted-signer/u,
  )
  await assert.rejects(
    runCli(['zk', 'verify', quorumFile, '--threshold', '1', '--unsafe-self-check']),
    /ZK_VERIFY_QUORUM_INVALID:threshold-requires-trusted-signer/u,
  )

  // Explicit --unsafe-self-check verifies signatures structurally with trustPolicyApplied: false
  const quorumUnsafe = await runCli(['zk', 'verify', quorumFile, '--unsafe-self-check']) as {
    format: string
    ok: boolean
    trustPolicyApplied: boolean
  }
  assert.equal(quorumUnsafe.format, QUORUM_CERT_FORMAT)
  assert.equal(quorumUnsafe.ok, true)
  assert.equal(quorumUnsafe.trustPolicyApplied, false)

  // Empty signatures (0 signatures) NEVER return ok: true even with --unsafe-self-check
  const emptyQuorumFile = join(dir, 'quorum-empty.json')
  await writeFile(emptyQuorumFile, JSON.stringify({ ...quorumCert, signatures: [] }))
  await assert.rejects(
    runCli(['zk', 'verify', emptyQuorumFile, '--unsafe-self-check']),
    /ZK_VERIFY_QUORUM_INVALID:empty-signatures/u,
  )

  const quorumOk = await runCli([
    'zk', 'verify', quorumFile,
    '--trusted-signer', principalOf(pubHexA),
    '--trusted-signer', principalOf(pubHexB),
    '--threshold', '2',
  ]) as { format: string, ok: boolean, validSigners: string[], trustPolicyApplied: boolean }
  assert.equal(quorumOk.format, QUORUM_CERT_FORMAT)
  assert.equal(quorumOk.ok, true)
  assert.equal(quorumOk.validSigners.length, 2)
  assert.equal(quorumOk.trustPolicyApplied, true)

  await assert.rejects(
    runCli(['zk', 'verify', quorumFile, '--trusted-signer', '00'.repeat(32), '--threshold', '1']),
    /ZK_VERIFY_QUORUM_INVALID:threshold-not-met/u,
  )

  const tamperedQuorumFile = join(dir, 'quorum-tampered.json')
  await writeFile(tamperedQuorumFile, JSON.stringify({ ...quorumCert, statement: { envRoot: 'ff'.repeat(32), version: 2 } }))
  await assert.rejects(runCli(['zk', 'verify', tamperedQuorumFile]), /ZK_VERIFY_QUORUM_INVALID:statement-digest-mismatch/u)

  // 3e. Unknown format and invalid JSON cleanly rejected
  const unknownFile = join(dir, 'unknown-bundle.json')
  await writeFile(unknownFile, JSON.stringify({ format: 'chronolog-unknown/v99', payload: {} }))
  await assert.rejects(runCli(['zk', 'verify', unknownFile]), /ZK_PROOF_FORMAT_UNKNOWN:chronolog-unknown\/v99/u)

  const badJsonFile = join(dir, 'bad.json')
  await writeFile(badJsonFile, '{ not valid json')
  await assert.rejects(runCli(['zk', 'verify', badJsonFile]), /ZK_VERIFY_INVALID_JSON/u)
})
