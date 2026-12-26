// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { generateSigningKeyPair } from '@chronolog/peer-session/signing'
import {
  HTTP_RECEIPT_FORMAT,
  httpRequestDigest,
  releaseHttpRequest,
  tendrillerRelay,
  verifyHttpResponseFile,
  type HttpReceipt,
} from '../packages/wasm-os/src/http.ts'
import { bytesToBase64 } from '../packages/wasm-os/src/base64.ts'
import { sha256Hex } from '../packages/wasm-os/src/internal/util.ts'
import {
  TEE_ATTESTATION_FORMAT,
  TEE_OVERTURN_FORMAT,
  TeeQuarantineRegistry,
  challengeTeeAttestation,
  computeTeeKeyId,
  computeTeeReportData,
  exportTeePublicKeySpki,
  signTeeAttestation,
  verifyTeeAttestation,
  verifyTeeOverturn,
  type TeeQuoteEnvelope,
  type TeeReportBinding,
  type TeeTrustPolicy,
} from '../packages/wasm-os/src/verifiable-tee.ts'
import {
  REDACTED_TRANSCRIPT_FORMAT,
  ZKTLS_RECEIPT_FORMAT,
  attachHttpOriginProof,
  computeHttpOriginSignerId,
  createRedactedTranscript,
  exportHttpOriginPublicKeySpki,
  hasUnredactedCredentials,
  signHttpOriginProof,
  verifyHttpOriginReceipt,
  verifyRedactedTranscript,
} from '../packages/wasm-os/src/verifiable-http.ts'

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')

const sampleBinding = (overrides: Partial<TeeReportBinding> = {}): TeeReportBinding => ({
  envRoot: 'a'.repeat(64),
  drvHash: 'b'.repeat(64),
  inputDigest: 'c'.repeat(64),
  readsRoot: 'd'.repeat(64),
  outputRoot: 'e'.repeat(64),
  nonce: 'nonce-2026-12-26-001',
  ...overrides,
})

async function makeWebCryptoKey(kind: 'p256' | 'p384' | 'ed25519') {
  const algo =
    kind === 'p256'
      ? ({ name: 'ECDSA', namedCurve: 'P-256' } as const)
      : kind === 'p384'
        ? ({ name: 'ECDSA', namedCurve: 'P-384' } as const)
        : ({ name: 'Ed25519' } as const)
  const pair = (await globalThis.crypto.subtle.generateKey(algo, true, ['sign', 'verify'])) as CryptoKeyPair
  const spki = await exportTeePublicKeySpki(pair.publicKey)
  const keyId = await computeTeeKeyId(spki)
  return { pair, spki, keyId }
}

describe('Phase 3A: TEE attestations and deterministic overturn', () => {
  it('verifies round-trip attestations across Intel TDX (P-256), AWS Nitro (P-384 + PCRs), AMD SEV-SNP (Ed25519), and ARM CCA (ML-DSA-65)', async () => {
    const nowMs = 1_798_320_000_000
    const binding = sampleBinding()

    const reportData = await computeTeeReportData(binding)
    assert.equal(reportData.length, 128)
    assert.match(reportData, /^[0-9a-f]{128}$/u)
    assert.equal(reportData, await computeTeeReportData({ ...binding }))

    // 1. Intel TDX with ECDSA P-256
    const tdxKey = await makeWebCryptoKey('p256')
    const tdxMeasurement = '11'.repeat(48) // 96-hex MRTD
    const tdxQuote = await signTeeAttestation(
      {
        platform: 'intel-tdx',
        measurement: tdxMeasurement,
        runtimeMeasurements: { RTMR0: '22'.repeat(48), RTMR1: '33'.repeat(48) },
        tcbStatus: 'UpToDate',
        debugDisabled: true,
        issuedAtMs: nowMs - 1_000,
        expiresAtMs: nowMs + 60_000,
        binding,
        certChainPem: ['-----BEGIN CERTIFICATE-----\nTDX_PCK_MOCK\n-----END CERTIFICATE-----'],
      },
      { algorithm: 'ecdsa-p256-sha256', privateKey: tdxKey.pair.privateKey, publicKey: tdxKey.pair.publicKey },
    )
    assert.equal(tdxQuote.format, TEE_ATTESTATION_FORMAT)
    assert.equal(tdxQuote.reportData, reportData)
    assert.equal(tdxQuote.keyId, tdxKey.keyId)

    const tdxVerdict = await verifyTeeAttestation(
      tdxQuote,
      {
        allowedPlatforms: ['intel-tdx'],
        allowedMeasurements: [tdxMeasurement],
        requiredRuntimeMeasurements: { RTMR0: '22'.repeat(48) },
        trustedKeyIds: [tdxKey.keyId],
        nowMs,
      },
      { outputRoot: binding.outputRoot, drvHash: binding.drvHash },
    )
    assert.equal(tdxVerdict.ok, true)
    if (tdxVerdict.ok) {
      assert.equal(tdxVerdict.platform, 'intel-tdx')
      assert.equal(tdxVerdict.measurement, tdxMeasurement)
      assert.equal(tdxVerdict.keyId, tdxKey.keyId)
      assert.deepEqual(tdxVerdict.binding, binding)
    }

    // 2. AWS Nitro with ECDSA P-384 + PCR runtime measurements
    const nitroKey = await makeWebCryptoKey('p384')
    const nitroPcr0 = '44'.repeat(48)
    const nitroQuote = await signTeeAttestation(
      {
        platform: 'aws-nitro',
        measurement: nitroPcr0,
        runtimeMeasurements: { PCR1: '55'.repeat(48), PCR2: '66'.repeat(48) },
        tcbStatus: 'UpToDate',
        debugDisabled: true,
        issuedAtMs: nowMs - 5_000,
        expiresAtMs: nowMs + 120_000,
        binding,
      },
      { algorithm: 'ecdsa-p384-sha384', privateKey: nitroKey.pair.privateKey, publicKey: nitroKey.spki },
    )
    const nitroVerdict = await verifyTeeAttestation(nitroQuote, {
      allowedPlatforms: ['aws-nitro'],
      allowedMeasurements: new Set([nitroPcr0]),
      requiredRuntimeMeasurements: { PCR1: '55'.repeat(48), PCR2: '66'.repeat(48) },
      trustedKeyIds: new Set([nitroKey.keyId]),
      nowMs,
    })
    assert.equal(nitroVerdict.ok, true)

    // 3. AMD SEV-SNP with Ed25519
    const snpKey = await makeWebCryptoKey('ed25519')
    const snpMeasurement = '77'.repeat(48)
    const snpQuote = await signTeeAttestation(
      {
        platform: 'amd-sev-snp',
        measurement: snpMeasurement,
        tcbStatus: 'SWHardeningNeeded',
        debugDisabled: true,
        issuedAtMs: nowMs - 2_000,
        expiresAtMs: nowMs + 30_000,
        binding,
      },
      { algorithm: 'ed25519', privateKey: snpKey.pair.privateKey, publicKey: snpKey.pair.publicKey },
    )
    // Default policy rejects SWHardeningNeeded
    const snpStrict = await verifyTeeAttestation(snpQuote, {
      allowedPlatforms: ['amd-sev-snp'],
      allowedMeasurements: [snpMeasurement],
      trustedKeyIds: [snpKey.keyId],
      nowMs,
    })
    assert.equal(snpStrict.ok, false)
    if (!snpStrict.ok) assert.equal(snpStrict.code, 'TEE_TCB_SW_HARDENING_NEEDED')

    // Opt-in accepts SWHardeningNeeded
    const snpOptIn = await verifyTeeAttestation(snpQuote, {
      allowedPlatforms: ['amd-sev-snp'],
      allowedMeasurements: [snpMeasurement],
      trustedKeyIds: [snpKey.keyId],
      allowSwHardeningNeeded: true,
      nowMs,
    })
    assert.equal(snpOptIn.ok, true)

    // 4. ARM CCA with post-quantum ML-DSA-65
    const ccaKey = await generateSigningKeyPair()
    const ccaPubHex = bytesToHex(ccaKey.publicKey)
    const ccaKeyId = await computeTeeKeyId(ccaPubHex)
    const ccaRim = '88'.repeat(32) // 64-hex RIM
    const ccaQuote = await signTeeAttestation(
      {
        platform: 'arm-cca',
        measurement: ccaRim,
        runtimeMeasurements: { REM0: '99'.repeat(32) },
        tcbStatus: 'UpToDate',
        debugDisabled: true,
        issuedAtMs: nowMs - 1_000,
        expiresAtMs: nowMs + 60_000,
        binding,
      },
      { algorithm: 'ml-dsa-65', privateKey: ccaKey.privateKey, publicKeyHex: ccaPubHex },
    )
    const ccaVerdict = await verifyTeeAttestation(ccaQuote, {
      allowedPlatforms: ['arm-cca'],
      allowedMeasurements: [ccaRim],
      requiredRuntimeMeasurements: { REM0: '99'.repeat(32) },
      trustedKeyIds: [ccaKeyId],
      nowMs,
    })
    assert.equal(ccaVerdict.ok, true)
    ccaKey.privateKey.destroy()
  })

  it('refuses invalid, unsafe, expired, mismatched, and tampered TEE quotes', async () => {
    const nowMs = 1_798_320_000_000
    const binding = sampleBinding()
    const key = await makeWebCryptoKey('p256')
    const measurement = 'aa'.repeat(48)
    const basePolicy: TeeTrustPolicy = {
      allowedPlatforms: ['intel-tdx'],
      allowedMeasurements: [measurement],
      requiredRuntimeMeasurements: { RTMR0: 'bb'.repeat(48) },
      trustedKeyIds: [key.keyId],
      nowMs,
    }
    const signWith = (overrides: Partial<Parameters<typeof signTeeAttestation>[0]> = {}) =>
      signTeeAttestation(
        {
          platform: 'intel-tdx',
          measurement,
          runtimeMeasurements: { RTMR0: 'bb'.repeat(48) },
          tcbStatus: 'UpToDate',
          debugDisabled: true,
          issuedAtMs: nowMs - 10_000,
          expiresAtMs: nowMs + 10_000,
          binding,
          ...overrides,
        },
        { algorithm: 'ecdsa-p256-sha256', privateKey: key.pair.privateKey, publicKey: key.pair.publicKey },
      )

    // Debug mode enabled
    const debugQuote = await signWith({ debugDisabled: false })
    const rDebug = await verifyTeeAttestation(debugQuote, basePolicy)
    assert.equal(rDebug.ok, false)
    if (!rDebug.ok) assert.equal(rDebug.code, 'TEE_DEBUG_ENABLED')

    // Revoked TCB
    const revokedQuote = await signWith({ tcbStatus: 'Revoked' })
    const rRevoked = await verifyTeeAttestation(revokedQuote, basePolicy)
    assert.equal(rRevoked.ok, false)
    if (!rRevoked.ok) assert.equal(rRevoked.code, 'TEE_TCB_REVOKED')

    // OutOfDate TCB
    const oodQuote = await signWith({ tcbStatus: 'OutOfDate' })
    const rOod = await verifyTeeAttestation(oodQuote, basePolicy)
    assert.equal(rOod.ok, false)
    if (!rOod.ok) assert.equal(rOod.code, 'TEE_TCB_OUT_OF_DATE')

    // Expired quote
    const expiredQuote = await signWith({ issuedAtMs: nowMs - 50_000, expiresAtMs: nowMs - 1 })
    const rExpired = await verifyTeeAttestation(expiredQuote, basePolicy)
    assert.equal(rExpired.ok, false)
    if (!rExpired.ok) assert.equal(rExpired.code, 'TEE_QUOTE_EXPIRED')

    // Unallowed measurement
    const unknownMeasurement = await signWith({ measurement: 'ff'.repeat(48) })
    const rMeas = await verifyTeeAttestation(unknownMeasurement, basePolicy)
    assert.equal(rMeas.ok, false)
    if (!rMeas.ok) assert.equal(rMeas.code, 'TEE_MEASUREMENT_NOT_ALLOWED')

    // Mismatched RTMR/PCR
    const badRtmr = await signWith({ runtimeMeasurements: { RTMR0: 'cc'.repeat(48) } })
    const rRtmr = await verifyTeeAttestation(badRtmr, basePolicy)
    assert.equal(rRtmr.ok, false)
    if (!rRtmr.ok) assert.equal(rRtmr.code, 'TEE_RUNTIME_MEASUREMENT_MISMATCH')

    // Tampered outputRoot breaks reportData binding
    const honestQuote = await signWith()
    const tamperedOutput: TeeQuoteEnvelope = {
      ...honestQuote,
      binding: { ...honestQuote.binding, outputRoot: '0'.repeat(64) },
    }
    const rReportData = await verifyTeeAttestation(tamperedOutput, basePolicy)
    assert.equal(rReportData.ok, false)
    if (!rReportData.ok) assert.equal(rReportData.code, 'TEE_REPORT_DATA_MISMATCH')

    // Tampered outputRoot + recomputed reportData still fails cryptographic signature
    const forgedReportData: TeeQuoteEnvelope = {
      ...tamperedOutput,
      reportData: await computeTeeReportData(tamperedOutput.binding),
    }
    const rForgedSig = await verifyTeeAttestation(forgedReportData, basePolicy)
    assert.equal(rForgedSig.ok, false)
    if (!rForgedSig.ok) assert.equal(rForgedSig.code, 'TEE_SIGNATURE_INVALID')

    // Tampered signature bytes directly
    const flippedSig =
      (honestQuote.signature.startsWith('A') ? 'B' : 'A') + honestQuote.signature.slice(1)
    const rBadSig = await verifyTeeAttestation({ ...honestQuote, signature: flippedSig }, basePolicy)
    assert.equal(rBadSig.ok, false)
    if (!rBadSig.ok) assert.equal(rBadSig.code, 'TEE_SIGNATURE_INVALID')
  })

  it('overturns a dishonest hardware-signed TEE quote via canonical execution and quarantines its measurement', async () => {
    const nowMs = 1_798_320_000_000
    const enclaveKey = await makeWebCryptoKey('p256')
    const secondEnclaveKey = await makeWebCryptoKey('p256')
    const compromisedMeasurement = 'de'.repeat(48)
    const cleanMeasurement = 'ab'.repeat(48)
    const dishonestOutputRoot = 'bad0'.repeat(16)
    const authoritativeOutputRoot = '900d'.repeat(16)
    const readsRoot = '1234'.repeat(16)

    const dishonestQuote = await signTeeAttestation(
      {
        platform: 'intel-tdx',
        measurement: compromisedMeasurement,
        tcbStatus: 'UpToDate',
        debugDisabled: true,
        issuedAtMs: nowMs - 1_000,
        expiresAtMs: nowMs + 60_000,
        binding: sampleBinding({ readsRoot, outputRoot: dishonestOutputRoot }),
      },
      { algorithm: 'ecdsa-p256-sha256', privateKey: enclaveKey.pair.privateKey, publicKey: enclaveKey.pair.publicKey },
    )

    const registry = new TeeQuarantineRegistry()
    const basePolicy: TeeTrustPolicy = {
      allowedPlatforms: ['intel-tdx'],
      allowedMeasurements: [compromisedMeasurement, cleanMeasurement],
      trustedKeyIds: [enclaveKey.keyId, secondEnclaveKey.keyId],
      quarantineRegistry: registry,
      nowMs,
    }

    // Initially the hardware-signed quote passes verification (enclave is compromised, hardware signature is real)
    const beforeOverturn = await verifyTeeAttestation(dishonestQuote, basePolicy)
    assert.equal(beforeOverturn.ok, true)

    // Challenger key (ML-DSA-65)
    const challenger = await generateSigningKeyPair()
    const challengerPublicKeyHex = bytesToHex(challenger.publicKey)

    // Challenging with the SAME outputRoot must fail with TEE_NO_DISCREPANCY
    await assert.rejects(
      () =>
        challengeTeeAttestation({
          envelope: dishonestQuote,
          authoritativeOutputRoot: dishonestOutputRoot,
          authoritativeReadsRoot: readsRoot,
          evidenceKind: 'canonical-execution',
          evidenceRef: 'cas:sha256-' + '7'.repeat(64),
          challengerPublicKeyHex,
          challengerPrivateKey: challenger.privateKey,
          nowMs,
        }),
      /TEE_NO_DISCREPANCY/u,
    )

    // Produce genuine ML-DSA-65 overturn evidence
    const overturn = await challengeTeeAttestation({
      envelope: dishonestQuote,
      authoritativeOutputRoot,
      authoritativeReadsRoot: readsRoot,
      evidenceKind: 'canonical-execution',
      evidenceRef: 'cas:sha256-' + '8'.repeat(64),
      challengerPublicKeyHex,
      challengerPrivateKey: challenger.privateKey,
      nowMs,
    })
    assert.equal(overturn.format, TEE_OVERTURN_FORMAT)
    assert.equal(overturn.claimedOutputRoot, dishonestOutputRoot)
    assert.equal(overturn.authoritativeOutputRoot, authoritativeOutputRoot)

    // Tampered overturn signature must be rejected and NOT quarantine
    const tamperedOverturn = {
      ...overturn,
      signature: (overturn.signature.startsWith('0') ? '1' : '0') + overturn.signature.slice(1),
    }
    const tamperedResult = await registry.recordOverturn(tamperedOverturn, { expectedEnvelope: dishonestQuote })
    assert.equal(tamperedResult.ok, false)
    if (!tamperedResult.ok) assert.equal(tamperedResult.code, 'TEE_OVERTURN_SIGNATURE_INVALID')
    assert.equal(registry.isMeasurementQuarantined(compromisedMeasurement), false)

    // Valid overturn verifies and automatically quarantines the measurement & keyId
    const directVerify = await verifyTeeOverturn(overturn, { expectedEnvelope: dishonestQuote })
    assert.equal(directVerify.ok, true)
    const recorded = await registry.recordOverturn(overturn, { expectedEnvelope: dishonestQuote })
    assert.equal(recorded.ok, true)
    assert.equal(registry.isMeasurementQuarantined(compromisedMeasurement), true)
    assert.equal(registry.isKeyQuarantined(enclaveKey.keyId), true)

    // Future quotes from the quarantined measurement (even with a different fresh key) are rejected!
    const followUpSameMeasurement = await signTeeAttestation(
      {
        platform: 'intel-tdx',
        measurement: compromisedMeasurement,
        tcbStatus: 'UpToDate',
        debugDisabled: true,
        issuedAtMs: nowMs,
        expiresAtMs: nowMs + 60_000,
        binding: sampleBinding({ nonce: 'nonce-after-overturn' }),
      },
      {
        algorithm: 'ecdsa-p256-sha256',
        privateKey: secondEnclaveKey.pair.privateKey,
        publicKey: secondEnclaveKey.pair.publicKey,
      },
    )
    const afterMeas = await verifyTeeAttestation(followUpSameMeasurement, basePolicy)
    assert.equal(afterMeas.ok, false)
    if (!afterMeas.ok) assert.equal(afterMeas.code, 'TEE_MEASUREMENT_QUARANTINED')

    // Future quotes from the compromised key under a different measurement are ALSO rejected!
    const followUpSameKey = await signTeeAttestation(
      {
        platform: 'intel-tdx',
        measurement: cleanMeasurement,
        tcbStatus: 'UpToDate',
        debugDisabled: true,
        issuedAtMs: nowMs,
        expiresAtMs: nowMs + 60_000,
        binding: sampleBinding({ nonce: 'nonce-clean-meas-bad-key' }),
      },
      { algorithm: 'ecdsa-p256-sha256', privateKey: enclaveKey.pair.privateKey, publicKey: enclaveKey.pair.publicKey },
    )
    const afterKey = await verifyTeeAttestation(followUpSameKey, registry.applyToPolicy({ ...basePolicy, quarantineRegistry: undefined }))
    assert.equal(afterKey.ok, false)
    if (!afterKey.ok) assert.equal(afterKey.code, 'TEE_KEY_QUARANTINED')

    // Meanwhile, a clean measurement + clean key still succeeds
    const cleanQuote = await signTeeAttestation(
      {
        platform: 'intel-tdx',
        measurement: cleanMeasurement,
        tcbStatus: 'UpToDate',
        debugDisabled: true,
        issuedAtMs: nowMs,
        expiresAtMs: nowMs + 60_000,
        binding: sampleBinding({ nonce: 'nonce-clean' }),
      },
      {
        algorithm: 'ecdsa-p256-sha256',
        privateKey: secondEnclaveKey.pair.privateKey,
        publicKey: secondEnclaveKey.pair.publicKey,
      },
    )
    const cleanVerdict = await verifyTeeAttestation(cleanQuote, basePolicy)
    assert.equal(cleanVerdict.ok, true)

    challenger.privateKey.destroy()
  })

  it('security regressions: verifies expectedEnvelope cryptographically, checks all 6 binding fields, fails closed on bare recordOverturn, and allows readsRoot overturns', async () => {
    const nowMs = 1_798_320_000_000
    const enclaveKey = await makeWebCryptoKey('p256')
    const challenger = await generateSigningKeyPair()
    const challengerPublicKeyHex = bytesToHex(challenger.publicKey)
    const challengerKeyId = await computeTeeKeyId(challengerPublicKeyHex)
    const measurement = 'be'.repeat(48)

    const honestOutputRoot = '1111'.repeat(16)
    const dishonestReadsRoot = 'bad1'.repeat(16)
    const authoritativeReadsRoot = '2222'.repeat(16)

    const quoteWithBadReads = await signTeeAttestation(
      {
        platform: 'intel-tdx',
        measurement,
        tcbStatus: 'UpToDate',
        debugDisabled: true,
        issuedAtMs: nowMs - 1_000,
        expiresAtMs: nowMs + 60_000,
        binding: sampleBinding({ readsRoot: dishonestReadsRoot, outputRoot: honestOutputRoot }),
      },
      { algorithm: 'ecdsa-p256-sha256', privateKey: enclaveKey.pair.privateKey, publicKey: enclaveKey.pair.publicKey },
    )

    // 1. Dishonest readsRoot (with identical outputRoot) CAN be overturned!
    const readsOverturn = await challengeTeeAttestation({
      envelope: quoteWithBadReads,
      authoritativeOutputRoot: honestOutputRoot,
      authoritativeReadsRoot,
      evidenceKind: 'canonical-execution',
      evidenceRef: 'cas:sha256-' + '9'.repeat(64),
      challengerPublicKeyHex,
      challengerPrivateKey: challenger.privateKey,
      nowMs,
    })
    const verifyReads = await verifyTeeOverturn(readsOverturn, { expectedEnvelope: quoteWithBadReads })
    assert.equal(verifyReads.ok, true)

    // 2. recordOverturn fails closed with TEE_OVERTURN_UNVERIFIED_POLICY when neither expectedEnvelope nor non-empty trustedChallengerKeyIds is provided
    const registry = new TeeQuarantineRegistry()
    const bareResult = await registry.recordOverturn(readsOverturn)
    assert.equal(bareResult.ok, false)
    if (!bareResult.ok) assert.equal(bareResult.code, 'TEE_OVERTURN_UNVERIFIED_POLICY')

    const emptyTrustedResult = await registry.recordOverturn(readsOverturn, { trustedChallengerKeyIds: [] })
    assert.equal(emptyTrustedResult.ok, false)
    if (!emptyTrustedResult.ok) assert.equal(emptyTrustedResult.code, 'TEE_OVERTURN_UNVERIFIED_POLICY')
    assert.equal(registry.isMeasurementQuarantined(measurement), false)

    // 3. Forged expectedEnvelope (invalid signature, bad keyId, or bad reportData) is rejected cryptographically!
    const forgedSigEnvelope: TeeQuoteEnvelope = {
      ...quoteWithBadReads,
      signature: (quoteWithBadReads.signature.startsWith('A') ? 'B' : 'A') + quoteWithBadReads.signature.slice(1),
    }
    const overturnAgainstForged = await challengeTeeAttestation({
      envelope: forgedSigEnvelope,
      authoritativeOutputRoot: honestOutputRoot,
      authoritativeReadsRoot,
      evidenceKind: 'canonical-execution',
      evidenceRef: 'cas:sha256-' + '9'.repeat(64),
      challengerPublicKeyHex,
      challengerPrivateKey: challenger.privateKey,
      nowMs,
    })
    const resForgedSig = await verifyTeeOverturn(overturnAgainstForged, { expectedEnvelope: forgedSigEnvelope })
    assert.equal(resForgedSig.ok, false)
    if (!resForgedSig.ok) assert.equal(resForgedSig.code, 'TEE_OVERTURN_ENVELOPE_INVALID')

    const forgedKeyIdEnvelope: TeeQuoteEnvelope = { ...quoteWithBadReads, keyId: '0'.repeat(64) }
    const resForgedKeyId = await verifyTeeOverturn(readsOverturn, { expectedEnvelope: forgedKeyIdEnvelope })
    assert.equal(resForgedKeyId.ok, false)
    if (!resForgedKeyId.ok) assert.equal(resForgedKeyId.code, 'TEE_OVERTURN_ENVELOPE_INVALID')

    const forgedReportDataEnvelope: TeeQuoteEnvelope = { ...quoteWithBadReads, reportData: '0'.repeat(128) }
    const resForgedReportData = await verifyTeeOverturn(readsOverturn, { expectedEnvelope: forgedReportDataEnvelope })
    assert.equal(resForgedReportData.ok, false)
    if (!resForgedReportData.ok) assert.equal(resForgedReportData.code, 'TEE_OVERTURN_ENVELOPE_INVALID')

    // 4. Mismatching ANY of the 6 binding fields between overturn.binding and expectedEnvelope.binding is rejected
    for (const field of ['envRoot', 'drvHash', 'inputDigest', 'nonce'] as const) {
      const mutated = {
        ...readsOverturn,
        binding: { ...readsOverturn.binding, [field]: 'tampered-field-value' },
      }
      const resField = await verifyTeeOverturn(mutated, { expectedEnvelope: quoteWithBadReads })
      assert.equal(resField.ok, false)
      if (!resField.ok) assert.equal(resField.code, 'TEE_OVERTURN_ENVELOPE_MISMATCH', `expected binding.${field} mismatch`)
    }

    // 5. recordOverturn succeeds with non-empty trustedChallengerKeyIds
    const trustedRes = await registry.recordOverturn(readsOverturn, {
      trustedChallengerKeyIds: [challengerKeyId],
    })
    assert.equal(trustedRes.ok, true)
    assert.equal(registry.isMeasurementQuarantined(measurement), true)

    challenger.privateKey.destroy()
  })
})

describe('Phase 3A: zkTLS and witness-attested verifiable HTTP receipts', () => {
  it('verifies a tlsnotary receipt with selectively redacted Authorization secret', async () => {
    const nowMs = 1_798_320_000_000
    const url = 'https://api.example.com/v1/rates?pair=BTC-USD'
    const requestPayload = {
      format: 'chronolog-http/v2',
      id: 'req-zktls-1',
      method: 'GET',
      url,
      secret: 'secret:exchange-token',
    }
    const requestDigest = await httpRequestDigest(requestPayload)
    const responseBody = '{"pair":"BTC-USD","price":"98420.50"}'
    const responseSha256 = await sha256Hex(responseBody)
    const certPin = 'cd'.repeat(32)

    const secretHeader = 'Authorization: Bearer super-secret-token-123'
    const rawHttpRequest =
      'GET /v1/rates?pair=BTC-USD HTTP/1.1\r\n' +
      'Host: api.example.com\r\n' +
      secretHeader +
      '\r\n' +
      'Accept: application/json\r\n\r\n'

    const secretStart = rawHttpRequest.indexOf(secretHeader)
    const secretEnd = secretStart + secretHeader.length
    const redactedRequest = await createRedactedTranscript(rawHttpRequest, [
      { start: secretStart, end: secretEnd, label: 'authorization' },
    ])

    assert.equal(redactedRequest.format, REDACTED_TRANSCRIPT_FORMAT)
    assert.equal(redactedRequest.totalBytes, new TextEncoder().encode(rawHttpRequest).byteLength)
    // Verify secret bytes never appear anywhere in revealed chunks or serialized transcript
    const revealedJoined = redactedRequest.revealed.map(c => c.text).join('')
    assert.equal(revealedJoined.includes('super-secret-token-123'), false)
    assert.equal(JSON.stringify(redactedRequest).includes('super-secret-token-123'), false)
    assert.equal(hasUnredactedCredentials(redactedRequest), false)

    const transcriptCheck = await verifyRedactedTranscript(redactedRequest, {
      expectedSubstrings: ['GET /v1/rates?pair=BTC-USD HTTP/1.1', 'Host: api.example.com', 'Accept: application/json'],
    })
    assert.equal(transcriptCheck.ok, true)

    // Tampering a revealed chunk must fail Merkle/leaf verification
    const firstRevealed = redactedRequest.chunks[0]
    assert.ok(firstRevealed && !firstRevealed.redacted)
    const tamperedTranscript = {
      ...redactedRequest,
      chunks: [
        { ...firstRevealed, text: firstRevealed.text.replace('BTC-USD', 'ETH-USD') },
        ...redactedRequest.chunks.slice(1),
      ],
    }
    const tamperedTranscriptCheck = await verifyRedactedTranscript(tamperedTranscript)
    assert.equal(tamperedTranscriptCheck.ok, false)
    if (!tamperedTranscriptCheck.ok) {
      assert.equal(tamperedTranscriptCheck.code, 'TRANSCRIPT_CHUNK_HASH_MISMATCH')
    }

    // Notary signs the zkTLS proof (ECDSA P-256)
    const notary = await makeWebCryptoKey('p256')
    const notaryId = await computeHttpOriginSignerId(await exportHttpOriginPublicKeySpki(notary.pair.publicKey))

    const originProof = await signHttpOriginProof(
      {
        provider: 'tlsnotary',
        serverName: 'api.example.com',
        serverCertSha256: certPin,
        requestDigest,
        method: 'GET',
        url,
        status: 200,
        responseSha256,
        fetchedAtMs: nowMs - 2_500,
        redactedRequest,
      },
      [{ algorithm: 'ecdsa-p256-sha256', privateKey: notary.pair.privateKey, publicKey: notary.pair.publicKey }],
    )
    assert.equal(originProof.format, ZKTLS_RECEIPT_FORMAT)

    const receipt: HttpReceipt = {
      format: HTTP_RECEIPT_FORMAT,
      id: 'req-zktls-1',
      requestDigest,
      origin: 'https://api.example.com',
      approval: 'once',
      via: 'direct',
      fetchedAtMs: nowMs - 2_000,
      status: 200,
      sha256: responseSha256,
      headers: { 'content-type': 'application/json' },
    }

    const verifiable = attachHttpOriginProof(receipt, originProof)
    const verdict = await verifyHttpOriginReceipt(verifiable, {
      allowedProviders: ['tlsnotary'],
      trustedNotaries: [notaryId],
      allowedServerNames: ['api.example.com'],
      pinnedCertSha256: { 'api.example.com': certPin },
      requireRedactedAuth: true,
      maxAgeMs: 60_000,
      nowMs,
    })
    assert.equal(verdict.ok, true)
    if (verdict.ok) {
      assert.equal(verdict.provider, 'tlsnotary')
      assert.equal(verdict.serverName, 'api.example.com')
      assert.deepEqual(verdict.signers, [notaryId])
      assert.equal(verdict.responseSha256, responseSha256)
    }

    // Unredacted Authorization header in revealed transcript is rejected when requireRedactedAuth=true
    const leakyTranscript = await createRedactedTranscript(rawHttpRequest, [])
    assert.equal(hasUnredactedCredentials(leakyTranscript), true)
    const leakyProof = await signHttpOriginProof(
      {
        provider: 'tlsnotary',
        serverName: 'api.example.com',
        requestDigest,
        method: 'GET',
        url,
        status: 200,
        responseSha256,
        fetchedAtMs: nowMs - 1_000,
        redactedRequest: leakyTranscript,
      },
      [{ algorithm: 'ecdsa-p256-sha256', privateKey: notary.pair.privateKey, publicKey: notary.pair.publicKey }],
    )
    const leakyVerdict = await verifyHttpOriginReceipt(attachHttpOriginProof(receipt, leakyProof), {
      trustedNotaries: [notaryId],
      requireRedactedAuth: true,
      nowMs,
    })
    assert.equal(leakyVerdict.ok, false)
    if (!leakyVerdict.ok) assert.equal(leakyVerdict.code, 'HTTP_UNREDACTED_CREDENTIAL')
  })

  it('enforces 2-of-3 reclaim-witness quorum and rejects duplicates, tampering, digest mismatch, and wrong SNI', async () => {
    const nowMs = 1_798_320_000_000
    const url = 'https://oracle.example.org/v2/quote'
    const requestDigest = await httpRequestDigest({
      format: 'chronolog-http/v2',
      id: 'req-witness-1',
      method: 'GET',
      url,
    })
    const responseSha256 = await sha256Hex('{"quote":42}')

    const receipt: HttpReceipt = {
      format: HTTP_RECEIPT_FORMAT,
      id: 'req-witness-1',
      requestDigest,
      origin: 'https://oracle.example.org',
      approval: 'origin',
      via: 'direct',
      fetchedAtMs: nowMs - 500,
      status: 200,
      sha256: responseSha256,
    }

    // 3 distinct witnesses using heterogeneous real algorithms (ECDSA P-256, Ed25519, ML-DSA-65)
    const w1 = await makeWebCryptoKey('p256')
    const w2 = await makeWebCryptoKey('ed25519')
    const w3 = await generateSigningKeyPair()
    const w3PubHex = bytesToHex(w3.publicKey)
    const w3Id = await computeHttpOriginSignerId(w3PubHex)

    const policy = {
      allowedProviders: ['reclaim-witness'] as const,
      trustedWitnesses: [w1.keyId, w2.keyId, w3Id],
      witnessQuorum: 2,
      allowedServerNames: ['oracle.example.org'],
      maxAgeMs: 30_000,
      nowMs,
    }

    const basePayload = {
      provider: 'reclaim-witness' as const,
      serverName: 'oracle.example.org',
      requestDigest,
      method: 'GET',
      url,
      status: 200,
      responseSha256,
      fetchedAtMs: nowMs - 1_000,
    }

    // 1. Passes with 2 distinct witnesses (ECDSA P-256 + Ed25519)
    const proofTwo = await signHttpOriginProof(basePayload, [
      { algorithm: 'ecdsa-p256-sha256', privateKey: w1.pair.privateKey, publicKey: w1.pair.publicKey },
      { algorithm: 'ed25519', privateKey: w2.pair.privateKey, publicKey: w2.pair.publicKey },
    ])
    const okTwo = await verifyHttpOriginReceipt(attachHttpOriginProof(receipt, proofTwo), policy)
    assert.equal(okTwo.ok, true)
    if (okTwo.ok) {
      assert.deepEqual(new Set(okTwo.signers), new Set([w1.keyId, w2.keyId]))
    }

    // Also passes with Ed25519 + ML-DSA-65
    const proofPq = await signHttpOriginProof(basePayload, [
      { algorithm: 'ed25519', privateKey: w2.pair.privateKey, publicKey: w2.pair.publicKey },
      { algorithm: 'ml-dsa-65', privateKey: w3.privateKey, publicKeyHex: w3PubHex },
    ])
    const okPq = await verifyHttpOriginReceipt(attachHttpOriginProof(receipt, proofPq), policy)
    assert.equal(okPq.ok, true)

    // 2. Fails with only 1 witness
    const proofOne = await signHttpOriginProof(basePayload, [
      { algorithm: 'ecdsa-p256-sha256', privateKey: w1.pair.privateKey, publicKey: w1.pair.publicKey },
    ])
    const failOne = await verifyHttpOriginReceipt(attachHttpOriginProof(receipt, proofOne), policy)
    assert.equal(failOne.ok, false)
    if (!failOne.ok) assert.equal(failOne.code, 'HTTP_QUORUM_NOT_MET')

    // 3. Fails with duplicate witness signing twice
    const proofDup = await signHttpOriginProof(basePayload, [
      { algorithm: 'ecdsa-p256-sha256', privateKey: w1.pair.privateKey, publicKey: w1.pair.publicKey },
      { algorithm: 'ecdsa-p256-sha256', privateKey: w1.pair.privateKey, publicKey: w1.pair.publicKey },
    ])
    assert.equal(proofDup.attestations.length, 2)
    const failDup = await verifyHttpOriginReceipt(attachHttpOriginProof(receipt, proofDup), policy)
    assert.equal(failDup.ok, false)
    if (!failDup.ok) assert.equal(failDup.code, 'HTTP_QUORUM_NOT_MET')

    // 4. Fails on tampered response SHA-256 (mismatched vs receipt, AND tampered on both breaks signatures)
    const badSha = '0'.repeat(64)
    assert.throws(
      () => attachHttpOriginProof(receipt, { ...proofTwo, responseSha256: badSha }),
      /HTTP_ORIGIN_RESPONSE_SHA256_MISMATCH/u,
    )
    const failShaMismatch = await verifyHttpOriginReceipt(
      { receipt, originProof: { ...proofTwo, responseSha256: badSha } },
      policy,
    )
    assert.equal(failShaMismatch.ok, false)
    if (!failShaMismatch.ok) assert.equal(failShaMismatch.code, 'HTTP_RESPONSE_SHA256_MISMATCH')

    const failShaSig = await verifyHttpOriginReceipt(
      { receipt: { ...receipt, sha256: badSha }, originProof: { ...proofTwo, responseSha256: badSha } },
      policy,
    )
    assert.equal(failShaSig.ok, false)
    if (!failShaSig.ok) assert.equal(failShaSig.code, 'HTTP_SIGNATURE_INVALID')

    // 5. Fails on mismatched HttpReceipt.requestDigest
    const wrongDigest = 'f'.repeat(64)
    assert.throws(
      () => attachHttpOriginProof({ ...receipt, requestDigest: wrongDigest }, proofTwo),
      /HTTP_ORIGIN_REQUEST_DIGEST_MISMATCH/u,
    )
    const failDigest = await verifyHttpOriginReceipt(
      { receipt: { ...receipt, requestDigest: wrongDigest }, originProof: proofTwo },
      policy,
    )
    assert.equal(failDigest.ok, false)
    if (!failDigest.ok) assert.equal(failDigest.code, 'HTTP_REQUEST_DIGEST_MISMATCH')

    // 6. Fails on wrong SNI serverName
    const wrongSniProof = await signHttpOriginProof(
      { ...basePayload, serverName: 'evil.example.org' },
      [
        { algorithm: 'ecdsa-p256-sha256', privateKey: w1.pair.privateKey, publicKey: w1.pair.publicKey },
        { algorithm: 'ed25519', privateKey: w2.pair.privateKey, publicKey: w2.pair.publicKey },
      ],
    )
    assert.throws(() => attachHttpOriginProof(receipt, wrongSniProof), /HTTP_ORIGIN_SNI_MISMATCH/u)
    const failSni = await verifyHttpOriginReceipt({ receipt, originProof: wrongSniProof }, policy)
    assert.equal(failSni.ok, false)
    if (!failSni.ok) assert.equal(failSni.code, 'HTTP_SNI_MISMATCH')

    w3.privateKey.destroy()
  })

  it('verifies origin-signed ML-DSA-65 receipts and enforces cert pinning and freshness bounds', async () => {
    const nowMs = 1_798_320_000_000
    const url = 'https://data.chronolog.dev/v1/snapshot'
    const requestDigest = await httpRequestDigest({
      format: 'chronolog-http/v2',
      id: 'req-origin-signed-1',
      method: 'GET',
      url,
    })
    const responseSha256 = await sha256Hex('{"epoch":7}')
    const pinnedCert = 'ab'.repeat(32)

    const originKey = await generateSigningKeyPair()
    const originPubHex = bytesToHex(originKey.publicKey)
    const originSignerId = await computeHttpOriginSignerId(originPubHex)

    const receipt: HttpReceipt = {
      format: HTTP_RECEIPT_FORMAT,
      id: 'req-origin-signed-1',
      requestDigest,
      origin: 'https://data.chronolog.dev',
      approval: 'origin',
      via: 'direct',
      fetchedAtMs: nowMs - 1_000,
      status: 200,
      sha256: responseSha256,
    }

    const proof = await signHttpOriginProof(
      {
        provider: 'origin-signed',
        serverName: 'data.chronolog.dev',
        serverCertSha256: pinnedCert,
        requestDigest,
        method: 'GET',
        url,
        status: 200,
        responseSha256,
        fetchedAtMs: nowMs - 1_000,
      },
      [{ algorithm: 'ml-dsa-65', privateKey: originKey.privateKey, publicKeyHex: originPubHex }],
    )

    const verifiable = attachHttpOriginProof(receipt, proof)
    const ok = await verifyHttpOriginReceipt(verifiable, {
      allowedProviders: ['origin-signed'],
      trustedOriginSigners: [originSignerId],
      allowedServerNames: ['data.chronolog.dev'],
      pinnedCertSha256: { 'data.chronolog.dev': pinnedCert },
      maxAgeMs: 10_000,
      nowMs,
    })
    assert.equal(ok.ok, true)

    const badPin = await verifyHttpOriginReceipt(verifiable, {
      trustedOriginSigners: [originSignerId],
      pinnedCertSha256: { 'data.chronolog.dev': 'ff'.repeat(32) },
      nowMs,
    })
    assert.equal(badPin.ok, false)
    if (!badPin.ok) assert.equal(badPin.code, 'HTTP_CERT_PIN_MISMATCH')

    const expired = await verifyHttpOriginReceipt(verifiable, {
      trustedOriginSigners: [originSignerId],
      maxAgeMs: 500,
      nowMs,
    })
    assert.equal(expired.ok, false)
    if (!expired.ok) assert.equal(expired.code, 'HTTP_PROOF_EXPIRED')

    originKey.privateKey.destroy()
  })

  it('security regressions: requireRedactedAuth fail-closed, credential parser hardening, request-line/Host match, case-insensitive cert pins, odd-node promotion, maxAgeMs/nowMs, URL auth, untrusted DoS, origin-signed separation, base64 check, and http.ts fixes', async () => {
    const nowMs = 1_798_320_000_000
    const url = 'https://api.example.com/v1/data'
    const requestDigest = await httpRequestDigest({
      format: 'chronolog-http/v2',
      id: 'req-sec-1',
      method: 'GET',
      url,
    })
    const bodyText = '{"ok":true}'
    const bodyBytes = new TextEncoder().encode(bodyText)
    const responseSha256 = await sha256Hex(bodyBytes)
    const certPin = 'ef'.repeat(32)

    const notary = await makeWebCryptoKey('p256')
    const originSigner = await makeWebCryptoKey('ed25519')
    const untrusted = await makeWebCryptoKey('p256')

    const baseReceipt: HttpReceipt = {
      format: HTTP_RECEIPT_FORMAT,
      id: 'req-sec-1',
      requestDigest,
      origin: 'https://api.example.com',
      approval: 'once',
      via: 'direct',
      fetchedAtMs: nowMs - 1_000,
      status: 200,
      sha256: responseSha256,
      base64: bytesToBase64(bodyBytes),
    }

    // 1. requireRedactedAuth=true fails closed when redactedRequest is omitted
    const proofNoRedacted = await signHttpOriginProof(
      {
        provider: 'tlsnotary',
        serverName: 'api.example.com',
        serverCertSha256: certPin,
        requestDigest,
        method: 'GET',
        url,
        status: 200,
        responseSha256,
        fetchedAtMs: nowMs - 1_000,
      },
      [{ algorithm: 'ecdsa-p256-sha256', privateKey: notary.pair.privateKey, publicKey: notary.pair.publicKey }],
    )
    const resNoRedacted = await verifyHttpOriginReceipt(attachHttpOriginProof(baseReceipt, proofNoRedacted), {
      trustedNotaries: [notary.keyId],
      requireRedactedAuth: true,
      nowMs,
    })
    assert.equal(resNoRedacted.ok, false)
    if (!resNoRedacted.ok) assert.equal(resNoRedacted.code, 'HTTP_ORIGIN_REDACTED_REQUEST_REQUIRED')

    // 2. In-band REDACTED_SENTINEL in revealed chunk rejected by both verifyRedactedTranscript and hasUnredactedCredentials
    const sentinelTranscript = await createRedactedTranscript(
      'GET /v1/data HTTP/1.1\r\nHost: api.example.com\r\nX-Note: \u0000CHRONOLOG_REDACTED\u0000\r\n\r\n',
      [],
    )
    const sentinelCheck = await verifyRedactedTranscript(sentinelTranscript)
    assert.equal(sentinelCheck.ok, false)
    if (!sentinelCheck.ok) assert.equal(sentinelCheck.code, 'TRANSCRIPT_INVALID_CHUNK')
    assert.equal(hasUnredactedCredentials(sentinelTranscript), true)

    // 3. Structural header parsing: obs-fold continuation, partial header-name redaction, and expanded sensitive headers
    const obsFoldRaw =
      'GET /v1/data HTTP/1.1\r\nHost: api.example.com\r\nAuthorization: secret1\r\n continued-secret\r\n\r\n'
    const obsStart = obsFoldRaw.indexOf('secret1')
    const obsFoldTranscript = await createRedactedTranscript(obsFoldRaw, [
      { start: obsStart, end: obsStart + 'secret1'.length },
    ])
    assert.equal(hasUnredactedCredentials(obsFoldTranscript), true)

    // Partial header name redaction with unredacted value -> rejected
    const splitNameRaw = 'GET /v1/data HTTP/1.1\r\nHost: api.example.com\r\nAuthorization: my-secret-key\r\n\r\n'
    const splitNameStart = splitNameRaw.indexOf('oriz')
    const splitNameTranscript = await createRedactedTranscript(splitNameRaw, [
      { start: splitNameStart, end: splitNameStart + 4 },
    ])
    assert.equal(hasUnredactedCredentials(splitNameTranscript), true)

    // Partial header name redaction with COMPLETELY redacted value -> accepted
    const splitNameValStart = splitNameRaw.indexOf('my-secret-key')
    const splitBothTranscript = await createRedactedTranscript(splitNameRaw, [
      { start: splitNameStart, end: splitNameStart + 4 },
      { start: splitNameValStart, end: splitNameValStart + 'my-secret-key'.length },
    ])
    assert.equal(hasUnredactedCredentials(splitBothTranscript), false)

    // Expanded sensitive headers (api-key, x-auth-token, x-access-token) rejected
    for (const hdr of ['Api-Key: k123', 'X-Auth-Token: t456', 'X-Access-Token: a789']) {
      const t = await createRedactedTranscript(
        `GET /v1/data HTTP/1.1\r\nHost: api.example.com\r\n${hdr}\r\n\r\n`,
        [],
      )
      assert.equal(hasUnredactedCredentials(t), true, `expected ${hdr} to be rejected`)
    }

    // 4. Revealed request-line method mismatch & Host header mismatch rejected
    const wrongMethodReq = await createRedactedTranscript(
      'POST /v1/data HTTP/1.1\r\nHost: api.example.com\r\n\r\n',
      [],
    )
    const wrongMethodProof = await signHttpOriginProof(
      {
        provider: 'tlsnotary',
        serverName: 'api.example.com',
        requestDigest,
        method: 'GET',
        url,
        status: 200,
        responseSha256,
        fetchedAtMs: nowMs - 1_000,
        redactedRequest: wrongMethodReq,
      },
      [{ algorithm: 'ecdsa-p256-sha256', privateKey: notary.pair.privateKey, publicKey: notary.pair.publicKey }],
    )
    const resWrongMethod = await verifyHttpOriginReceipt(attachHttpOriginProof(baseReceipt, wrongMethodProof), {
      trustedNotaries: [notary.keyId],
      nowMs,
    })
    assert.equal(resWrongMethod.ok, false)
    if (!resWrongMethod.ok) assert.equal(resWrongMethod.code, 'HTTP_REDACTED_TRANSCRIPT_INVALID')

    const wrongHostReq = await createRedactedTranscript(
      'GET /v1/data HTTP/1.1\r\nHost: evil.example.com\r\n\r\n',
      [],
    )
    const wrongHostProof = await signHttpOriginProof(
      {
        provider: 'tlsnotary',
        serverName: 'api.example.com',
        requestDigest,
        method: 'GET',
        url,
        status: 200,
        responseSha256,
        fetchedAtMs: nowMs - 1_000,
        redactedRequest: wrongHostReq,
      },
      [{ algorithm: 'ecdsa-p256-sha256', privateKey: notary.pair.privateKey, publicKey: notary.pair.publicKey }],
    )
    const resWrongHost = await verifyHttpOriginReceipt(attachHttpOriginProof(baseReceipt, wrongHostProof), {
      trustedNotaries: [notary.keyId],
      nowMs,
    })
    assert.equal(resWrongHost.ok, false)
    if (!resWrongHost.ok) assert.equal(resWrongHost.code, 'HTTP_REDACTED_TRANSCRIPT_INVALID')

    // 5. Case-insensitive pinnedCertSha256 lookup + no Object.prototype collision
    const resCasePinMismatch = await verifyHttpOriginReceipt(attachHttpOriginProof(baseReceipt, proofNoRedacted), {
      trustedNotaries: [notary.keyId],
      pinnedCertSha256: { 'API.EXAMPLE.COM': '00'.repeat(32) },
      nowMs,
    })
    assert.equal(resCasePinMismatch.ok, false)
    if (!resCasePinMismatch.ok) assert.equal(resCasePinMismatch.code, 'HTTP_CERT_PIN_MISMATCH')

    const resCasePinMatch = await verifyHttpOriginReceipt(attachHttpOriginProof(baseReceipt, proofNoRedacted), {
      trustedNotaries: [notary.keyId],
      pinnedCertSha256: { 'API.EXAMPLE.COM': certPin.toUpperCase() },
      nowMs,
    })
    assert.equal(resCasePinMatch.ok, true)

    // 6. maxAgeMs without nowMs fails closed with HTTP_ORIGIN_NOW_REQUIRED
    const resNoNow = await verifyHttpOriginReceipt(attachHttpOriginProof(baseReceipt, proofNoRedacted), {
      trustedNotaries: [notary.keyId],
      maxAgeMs: 60_000,
    })
    assert.equal(resNoNow.ok, false)
    if (!resNoNow.ok) assert.equal(resNoNow.code, 'HTTP_ORIGIN_NOW_REQUIRED')

    // 7. parseHttpsUrl rejects embedded credentials & origin mismatch
    await assert.rejects(
      () =>
        signHttpOriginProof(
          {
            provider: 'tlsnotary',
            serverName: 'api.example.com',
            requestDigest,
            method: 'GET',
            url: 'https://user:pass@api.example.com/v1/data',
            status: 200,
            responseSha256,
            fetchedAtMs: nowMs - 1_000,
          },
          [{ algorithm: 'ecdsa-p256-sha256', privateKey: notary.pair.privateKey, publicKey: notary.pair.publicKey }],
        ),
      /HTTP_ORIGIN_INVALID_URL/u,
    )

    // 8. Untrusted attestation with bogus signature is skipped before verifying signatures (no DoS!)
    const proofWithBogusUntrusted = {
      ...proofNoRedacted,
      attestations: [
        {
          signerId: untrusted.keyId,
          algorithm: 'ecdsa-p256-sha256' as const,
          signingKey: untrusted.spki,
          signature: 'AAAA', // invalid signature from untrusted intermediary!
        },
        ...proofNoRedacted.attestations,
      ],
    }
    const resSkipUntrusted = await verifyHttpOriginReceipt(attachHttpOriginProof(baseReceipt, proofWithBogusUntrusted), {
      trustedNotaries: [notary.keyId],
      nowMs,
    })
    assert.equal(resSkipUntrusted.ok, true)

    // 9. origin-signed does NOT fall back from trustedOriginSigners to trustedNotaries
    const originSignedProof = await signHttpOriginProof(
      {
        provider: 'origin-signed',
        serverName: 'api.example.com',
        requestDigest,
        method: 'GET',
        url,
        status: 200,
        responseSha256,
        fetchedAtMs: nowMs - 1_000,
      },
      [{ algorithm: 'ed25519', privateKey: originSigner.pair.privateKey, publicKey: originSigner.pair.publicKey }],
    )
    const resNoFallback = await verifyHttpOriginReceipt(attachHttpOriginProof(baseReceipt, originSignedProof), {
      trustedNotaries: [originSigner.keyId],
      nowMs,
    })
    assert.equal(resNoFallback.ok, false)
    if (!resNoFallback.ok) assert.equal(resNoFallback.code, 'HTTP_QUORUM_NOT_MET')

    // 10. Tampered receipt.base64 rejected against receipt.sha256
    const tamperedBase64Receipt: HttpReceipt = {
      ...baseReceipt,
      base64: bytesToBase64(new TextEncoder().encode('{"ok":false}')),
    }
    const resBadBase64 = await verifyHttpOriginReceipt(
      attachHttpOriginProof(tamperedBase64Receipt, proofNoRedacted),
      { trustedNotaries: [notary.keyId], nowMs },
    )
    assert.equal(resBadBase64.ok, false)
    if (!resBadBase64.ok) assert.equal(resBadBase64.code, 'HTTP_RESPONSE_SHA256_MISMATCH')

    // 10b. RedactedTranscript computeMerkleRoot commits totalBytes + chunks.length and uses odd-node promotion
    const threeChunkTranscript = await createRedactedTranscript('AAAsecretBBB', [{ start: 3, end: 9 }])
    assert.equal(threeChunkTranscript.chunks.length, 3)
    assert.equal((await verifyRedactedTranscript(threeChunkTranscript)).ok, true)
    // Tampering totalBytes or chunk count via forged chunk list breaks merkleRoot
    const dupTailChunks = [
      ...threeChunkTranscript.chunks,
      { ...threeChunkTranscript.chunks[2]!, index: 3, offset: threeChunkTranscript.totalBytes },
    ]
    const dupTailRes = await verifyRedactedTranscript({
      ...threeChunkTranscript,
      totalBytes: threeChunkTranscript.totalBytes + threeChunkTranscript.chunks[2]!.length,
      chunks: dupTailChunks,
      revealed: dupTailChunks.filter((c): c is Extract<typeof c, { redacted: false }> => !c.redacted),
    })
    assert.equal(dupTailRes.ok, false)

    // 11. http.ts: tendrillerRelay rejects missing/empty/0/invalid x-tendril-upstream-status
    for (const badHeader of [null, '', '0', '99', '600', '200.5']) {
      const relay = tendrillerRelay('https://relay.example/_tendril/peers/fetch', {
        fetchFn: async () =>
          new Response('body', {
            status: 200,
            headers: badHeader === null ? {} : { 'x-tendril-upstream-status': badHeader },
          }),
      })
      await assert.rejects(
        () =>
          relay({
            url: new URL('https://api.example.com/v1'),
            method: 'GET',
            body: null,
            contentType: null,
            signal: new AbortController().signal,
          }),
        /relay refused/u,
      )
    }

    // 12. http.ts: also request with requireOriginProof=true fails upfront without fetching or uploading
    let fetchCalls = 0
    let putCalls = 0
    const mockApp: Parameters<typeof releaseHttpRequest>[0] = {
      publicKeyHex: ('ab'.repeat(32) as Parameters<typeof releaseHttpRequest>[0]['publicKeyHex']),
      logId: 'log-sec-test',
      content: {
        get: async () => null,
        put: async (bytes: Uint8Array) => {
          putCalls++
          return { hash: await sha256Hex(bytes), id: 'blob-1', size: bytes.byteLength } as never
        },
      },
    }
    const alsoReceipt = await releaseHttpRequest(
      mockApp,
      {
        format: 'chronolog-http/v2',
        id: 'req-also-1',
        method: 'GET',
        url: 'https://api.example.com/a',
        also: ['https://api.example.com/b'],
      },
      {
        approve: () => 'once',
        requireOriginProof: true,
        fetchFn: async () => {
          fetchCalls++
          return new Response('ok')
        },
      },
    )
    assert.equal(alsoReceipt?.error, 'origin_proof_invalid')
    assert.equal(fetchCalls, 0)
    assert.equal(putCalls, 0)

    // 13. http.ts: >4 KiB response does NOT call app.content.put if originProof fails verification
    const largeBody = new Uint8Array(5000).fill(0x41)
    const largeRejected = await releaseHttpRequest(
      mockApp,
      {
        format: 'chronolog-http/v2',
        id: 'req-large-1',
        method: 'GET',
        url: 'https://api.example.com/large',
      },
      {
        approve: () => 'once',
        requireOriginProof: true,
        originProofPolicy: { trustedNotaries: [notary.keyId], nowMs },
        attachOriginProof: async () => null,
        fetchFn: async () => new Response(largeBody),
      },
    )
    assert.equal(largeRejected?.error, 'origin_proof_invalid')
    assert.equal(putCalls, 0)

    // 14. http.ts: verifyHttpResponseFile requires non-empty signer, id, and (when no error) origin
    const dummyReq = { format: 'chronolog-http/v2' as const, id: 'r1', method: 'GET' as const, url: 'https://api.example.com/x' }
    const dummyDigest = await httpRequestDigest(dummyReq)
    assert.equal(
      await verifyHttpResponseFile({
        request: dummyReq,
        requestEntry: { createdBy: undefined as unknown as string },
        responseEntry: { createdBy: undefined as unknown as string },
        receipt: {
          format: HTTP_RECEIPT_FORMAT,
          id: 'r1',
          requestDigest: dummyDigest,
          origin: 'https://api.example.com',
          logId: 'log-1',
          approval: 'once',
          fetchedAtMs: nowMs,
        },
        logId: 'log-1',
      }),
      false,
    )
    assert.equal(
      await verifyHttpResponseFile({
        request: { ...dummyReq, id: '' },
        requestEntry: { createdBy: 'dev-1' },
        responseEntry: { createdBy: 'dev-1' },
        receipt: {
          format: HTTP_RECEIPT_FORMAT,
          id: '',
          requestDigest: await httpRequestDigest({ ...dummyReq, id: '' }),
          origin: 'https://api.example.com',
          signer: 'dev-1',
          logId: 'log-1',
          approval: 'once',
          fetchedAtMs: nowMs,
        },
        logId: 'log-1',
      }),
      false,
    )
    assert.equal(
      await verifyHttpResponseFile({
        request: { ...dummyReq, url: 'http://insecure.example/x' },
        requestEntry: { createdBy: 'dev-1' },
        responseEntry: { createdBy: 'dev-1' },
        receipt: {
          format: HTTP_RECEIPT_FORMAT,
          id: 'r1',
          requestDigest: await httpRequestDigest({ ...dummyReq, url: 'http://insecure.example/x' }),
          origin: null,
          signer: 'dev-1',
          logId: 'log-1',
          approval: 'once',
          fetchedAtMs: nowMs,
        },
        logId: 'log-1',
      }),
      false,
    )
  })
})
