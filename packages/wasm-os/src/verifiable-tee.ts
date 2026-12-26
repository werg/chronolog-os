// SPDX-License-Identifier: MIT
// Browser-safe: hardware-rooted TEE execution attestations (`chronolog-tee-attestation/v1`)
// and deterministic fraud-proof overturn (`chronolog-tee-overturn/v1`) with quarantine registry.
// Zero `node:*` imports: uses WebCrypto (`globalThis.crypto.subtle`) for ECDSA P-256/P-384 and
// Ed25519, and `@chronolog/peer-session/signing` for post-quantum ML-DSA-65.

import {
  isSignatureHex,
  isSigningPublicKeyHex,
  signMLDSA65,
  verifyMLDSA65,
  type SigningPrivateKey,
} from '@chronolog/peer-session/signing'
import { base64ToBytes, bytesToBase64 } from './base64.ts'
import { canonicalJson, sha256Hex } from './internal/util.ts'

export const TEE_ATTESTATION_FORMAT = 'chronolog-tee-attestation/v1' as const
export const TEE_OVERTURN_FORMAT = 'chronolog-tee-overturn/v1' as const

export const TEE_PLATFORMS = Object.freeze([
  'intel-tdx',
  'amd-sev-snp',
  'aws-nitro',
  'arm-cca',
] as const)

export const TEE_SIGNATURE_ALGORITHMS = Object.freeze([
  'ecdsa-p256-sha256',
  'ecdsa-p384-sha384',
  'ed25519',
  'ml-dsa-65',
] as const)

export const TEE_TCB_STATUSES = Object.freeze([
  'UpToDate',
  'SWHardeningNeeded',
  'OutOfDate',
  'Revoked',
] as const)

export type TeePlatform = (typeof TEE_PLATFORMS)[number]
export type TeeSignatureAlgorithm = (typeof TEE_SIGNATURE_ALGORITHMS)[number]
export type TeeTcbStatus = (typeof TEE_TCB_STATUSES)[number]
export type TeeOverturnEvidenceKind = 'canonical-execution' | 'zk-proof'

/** Deterministic execution claim bound into the 64-byte hardware `REPORTDATA` field. */
export interface TeeReportBinding {
  envRoot: string
  drvHash: string
  inputDigest: string
  readsRoot: string
  outputRoot: string
  nonce: string
}

/** Unsigned body of a `chronolog-tee-attestation/v1` quote envelope. */
export interface TeeQuoteBody {
  format: typeof TEE_ATTESTATION_FORMAT
  platform: TeePlatform
  /** MRTD / launch digest / PCR0 / RIM (64–96 lowercase hex chars). */
  measurement: string
  /** Optional RTMR0..3 / PCR1..2 / REM runtime measurement registers. */
  runtimeMeasurements?: Record<string, string>
  tcbStatus: TeeTcbStatus
  debugDisabled: boolean
  issuedAtMs: number
  expiresAtMs: number
  /** 128 lowercase hex chars (64 bytes) matching `computeTeeReportData(binding)`. */
  reportData: string
  binding: TeeReportBinding
  algorithm: TeeSignatureAlgorithm
  /** SPKI base64 for ECDSA/Ed25519, or 3904-hex ML-DSA-65 public key. */
  signingKey: string
  /** 64-hex SHA-256 of `signingKey`. */
  keyId: string
  /** Optional attestation CA certificate chain metadata. */
  certChainPem?: readonly string[]
}

/** Signed TEE execution attestation envelope. */
export interface TeeQuoteEnvelope extends TeeQuoteBody {
  /** Base64 for ECDSA/Ed25519, or 6618-hex for ML-DSA-65. */
  signature: string
}

/** Input fields for producing a signed TEE attestation via `signTeeAttestation`. */
export interface TeeAttestationInput {
  platform: TeePlatform
  measurement: string
  runtimeMeasurements?: Readonly<Record<string, string>>
  tcbStatus: TeeTcbStatus
  debugDisabled: boolean
  issuedAtMs: number
  expiresAtMs: number
  binding: TeeReportBinding
  certChainPem?: readonly string[]
}

/** Signer descriptor for `signTeeAttestation`. */
export type TeeSigner =
  | {
      algorithm: 'ecdsa-p256-sha256' | 'ecdsa-p384-sha384' | 'ed25519'
      privateKey: CryptoKey
      /** SPKI base64 string or WebCrypto public `CryptoKey`. */
      publicKey: CryptoKey | string
    }
  | {
      algorithm: 'ml-dsa-65'
      privateKey: SigningPrivateKey
      /** Optional 3904-hex public key (derived from `privateKey.publicKey()` if omitted). */
      publicKeyHex?: string
    }

/** Policy evaluated by `verifyTeeAttestation`. */
export interface TeeTrustPolicy {
  allowedPlatforms: readonly TeePlatform[]
  allowedMeasurements: ReadonlySet<string> | readonly string[]
  requiredRuntimeMeasurements?: Readonly<Record<string, string>>
  trustedKeyIds: ReadonlySet<string> | readonly string[]
  quarantinedMeasurements?: ReadonlySet<string> | readonly string[]
  quarantinedKeyIds?: ReadonlySet<string> | readonly string[]
  /** Default `false`: only `UpToDate` is accepted unless explicitly opted in. */
  allowSwHardeningNeeded?: boolean
  /** Default `true`: debug-enabled enclaves are rejected. */
  requireDebugDisabled?: boolean
  /** Current timestamp in ms checked against `[issuedAtMs, expiresAtMs]`. */
  nowMs?: number
  /** Optional clock skew allowance in ms (default 0). */
  maxClockSkewMs?: number
  /** Optional quarantine registry merged with explicit quarantine sets. */
  quarantineRegistry?: TeeQuarantineRegistry
}

export type TeeVerificationErrorCode =
  | 'TEE_INVALID_FORMAT'
  | 'TEE_INVALID_FIELD'
  | 'TEE_PLATFORM_NOT_ALLOWED'
  | 'TEE_DEBUG_ENABLED'
  | 'TEE_TCB_REVOKED'
  | 'TEE_TCB_OUT_OF_DATE'
  | 'TEE_TCB_SW_HARDENING_NEEDED'
  | 'TEE_QUOTE_NOT_YET_VALID'
  | 'TEE_QUOTE_EXPIRED'
  | 'TEE_MEASUREMENT_QUARANTINED'
  | 'TEE_MEASUREMENT_NOT_ALLOWED'
  | 'TEE_RUNTIME_MEASUREMENT_MISMATCH'
  | 'TEE_KEY_QUARANTINED'
  | 'TEE_KEY_ID_MISMATCH'
  | 'TEE_KEY_NOT_TRUSTED'
  | 'TEE_REPORT_DATA_MISMATCH'
  | 'TEE_BINDING_MISMATCH'
  | 'TEE_SIGNATURE_INVALID'

export type TeeVerificationResult =
  | {
      ok: true
      platform: TeePlatform
      measurement: string
      keyId: string
      binding: TeeReportBinding
    }
  | {
      ok: false
      code: TeeVerificationErrorCode
      reason: string
    }

/** Unsigned body of a `chronolog-tee-overturn/v1` fraud-proof overturn record. */
export interface TeeOverturnBody {
  format: typeof TEE_OVERTURN_FORMAT
  quoteDigest: string
  platform: TeePlatform
  measurement: string
  keyId: string
  binding: TeeReportBinding
  claimedOutputRoot: string
  claimedReadsRoot: string
  authoritativeOutputRoot: string
  authoritativeReadsRoot: string
  evidenceKind: TeeOverturnEvidenceKind
  evidenceRef: string
  challengerPublicKeyHex: string
  challengerKeyId: string
  challengedAtMs: number
}

/** ML-DSA-65 signed deterministic overturn evidence against a dishonest TEE quote. */
export interface TeeOverturnEvidence extends TeeOverturnBody {
  signature: string
}

export interface ChallengeTeeAttestationInput {
  envelope: TeeQuoteEnvelope
  authoritativeOutputRoot: string
  authoritativeReadsRoot: string
  evidenceKind: TeeOverturnEvidenceKind
  evidenceRef: string
  challengerPublicKeyHex: string
  challengerPrivateKey: SigningPrivateKey
  nowMs?: number
}

export type TeeOverturnVerificationErrorCode =
  | 'TEE_OVERTURN_INVALID_FORMAT'
  | 'TEE_OVERTURN_INVALID_FIELD'
  | 'TEE_NO_DISCREPANCY'
  | 'TEE_OVERTURN_ENVELOPE_INVALID'
  | 'TEE_OVERTURN_ENVELOPE_MISMATCH'
  | 'TEE_OVERTURN_CHALLENGER_KEY_ID_MISMATCH'
  | 'TEE_OVERTURN_CHALLENGER_UNTRUSTED'
  | 'TEE_OVERTURN_UNVERIFIED_POLICY'
  | 'TEE_OVERTURN_SIGNATURE_INVALID'

export type TeeOverturnVerificationResult =
  | {
      ok: true
      quoteDigest: string
      platform: TeePlatform
      measurement: string
      keyId: string
      challengerKeyId: string
    }
  | {
      ok: false
      code: TeeOverturnVerificationErrorCode
      reason: string
    }

export interface VerifyTeeOverturnOptions {
  expectedEnvelope?: TeeQuoteEnvelope
  trustedChallengerKeyIds?: ReadonlySet<string> | readonly string[]
}

const encoder = new TextEncoder()
const MEASUREMENT_HEX = /^[0-9a-f]{64,96}$/u
const SHA256_HEX = /^[0-9a-f]{64}$/u
const REPORT_DATA_HEX = /^[0-9a-f]{128}$/u
const BINDING_KEYS = [
  'envRoot',
  'drvHash',
  'inputDigest',
  'readsRoot',
  'outputRoot',
  'nonce',
] as const

function encodeUtf8(text: string): Uint8Array<ArrayBuffer> {
  const raw = encoder.encode(text)
  const out = new Uint8Array(new ArrayBuffer(raw.byteLength))
  out.set(raw)
  return out
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    if (b === undefined) break
    hex += b.toString(16).padStart(2, '0')
  }
  return hex
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/u.test(hex)) {
    return null
  }
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2))
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isTeePlatform(value: unknown): value is TeePlatform {
  return typeof value === 'string' && (TEE_PLATFORMS as readonly string[]).includes(value)
}

function isTeeSignatureAlgorithm(value: unknown): value is TeeSignatureAlgorithm {
  return typeof value === 'string' && (TEE_SIGNATURE_ALGORITHMS as readonly string[]).includes(value)
}

function isTeeTcbStatus(value: unknown): value is TeeTcbStatus {
  return typeof value === 'string' && (TEE_TCB_STATUSES as readonly string[]).includes(value)
}

function isValidMeasurement(value: unknown): value is string {
  return typeof value === 'string' && MEASUREMENT_HEX.test(value) && value.length % 2 === 0
}

function isValidBinding(value: unknown): value is TeeReportBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  for (const key of BINDING_KEYS) {
    if (!isNonEmptyString(rec[key])) return false
  }
  return true
}

function normalizeBinding(binding: TeeReportBinding): TeeReportBinding {
  return {
    envRoot: binding.envRoot,
    drvHash: binding.drvHash,
    inputDigest: binding.inputDigest,
    readsRoot: binding.readsRoot,
    outputRoot: binding.outputRoot,
    nonce: binding.nonce,
  }
}

function isValidStringRecord(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!isNonEmptyString(k) || !isNonEmptyString(v)) return false
  }
  return true
}

function toStringSet(items: ReadonlySet<string> | readonly string[] | undefined): Set<string> {
  if (!items) return new Set()
  return items instanceof Set ? new Set(items) : new Set(items)
}

/** Export a WebCrypto public key to SPKI base64, or pass through an existing SPKI base64 string. */
export async function exportTeePublicKeySpki(publicKey: CryptoKey | string): Promise<string> {
  if (typeof publicKey === 'string') return publicKey
  const spki = await globalThis.crypto.subtle.exportKey('spki', publicKey)
  return bytesToBase64(new Uint8Array(spki))
}

/** Compute the canonical 64-hex key ID for a TEE signing key string. */
export async function computeTeeKeyId(signingKey: string): Promise<string> {
  return sha256Hex(signingKey)
}

/**
 * Compute the deterministic 64-byte (128 lowercase hex) `REPORTDATA` commitment for a TEE binding:
 * `SHA-256("chronolog/tee-report/v1/lo:" + canonicalJson(binding)) ||
 *  SHA-256("chronolog/tee-report/v1/hi:" + canonicalJson(binding))`.
 */
export async function computeTeeReportData(binding: TeeReportBinding): Promise<string> {
  if (!isValidBinding(binding)) throw new Error('TEE_INVALID_BINDING')
  const canonical = canonicalJson(normalizeBinding(binding))
  const [lo, hi] = await Promise.all([
    sha256Hex('chronolog/tee-report/v1/lo:' + canonical),
    sha256Hex('chronolog/tee-report/v1/hi:' + canonical),
  ])
  return lo + hi
}

/** Canonical signed bytes of a `TeeQuoteBody`. */
export function teeQuoteMessage(quoteBody: TeeQuoteBody): Uint8Array<ArrayBuffer> {
  return encodeUtf8('chronolog/tee-quote/v1:' + canonicalJson(quoteBody))
}

/** Canonical digest identifying a signed `TeeQuoteEnvelope`. */
export async function computeTeeQuoteDigest(envelope: TeeQuoteEnvelope): Promise<string> {
  return sha256Hex('chronolog/tee-quote-envelope/v1:' + canonicalJson(envelope))
}

/** Canonical signed bytes of a `TeeOverturnBody`. */
export function teeOverturnMessage(overturnBody: TeeOverturnBody): Uint8Array<ArrayBuffer> {
  return encodeUtf8('chronolog/tee-overturn/v1:' + canonicalJson(overturnBody))
}

function webCryptoImportParams(
  algorithm: 'ecdsa-p256-sha256' | 'ecdsa-p384-sha384' | 'ed25519',
): EcKeyImportParams | AlgorithmIdentifier {
  if (algorithm === 'ecdsa-p256-sha256') return { name: 'ECDSA', namedCurve: 'P-256' }
  if (algorithm === 'ecdsa-p384-sha384') return { name: 'ECDSA', namedCurve: 'P-384' }
  return { name: 'Ed25519' }
}

function webCryptoSignParams(
  algorithm: 'ecdsa-p256-sha256' | 'ecdsa-p384-sha384' | 'ed25519',
): EcdsaParams | AlgorithmIdentifier {
  if (algorithm === 'ecdsa-p256-sha256') return { name: 'ECDSA', hash: 'SHA-256' }
  if (algorithm === 'ecdsa-p384-sha384') return { name: 'ECDSA', hash: 'SHA-384' }
  return { name: 'Ed25519' }
}

async function verifySignature(
  algorithm: TeeSignatureAlgorithm,
  signingKey: string,
  message: Uint8Array<ArrayBuffer>,
  signature: string,
): Promise<boolean> {
  try {
    if (algorithm === 'ml-dsa-65') {
      if (!isSigningPublicKeyHex(signingKey) || !isSignatureHex(signature)) return false
      const pubBytes = hexToBytes(signingKey)
      const sigBytes = hexToBytes(signature)
      if (!pubBytes || !sigBytes) return false
      return await verifyMLDSA65(pubBytes, message, sigBytes)
    }
    const spkiBytes = base64ToBytes(signingKey)
    const sigBytes = base64ToBytes(signature)
    if (spkiBytes.byteLength === 0 || sigBytes.byteLength === 0) return false
    const key = await globalThis.crypto.subtle.importKey(
      'spki',
      spkiBytes,
      webCryptoImportParams(algorithm),
      false,
      ['verify'],
    )
    return await globalThis.crypto.subtle.verify(
      webCryptoSignParams(algorithm),
      key,
      sigBytes,
      message,
    )
  } catch {
    return false
  }
}

/**
 * Create a cryptographically signed `chronolog-tee-attestation/v1` envelope over
 * `'chronolog/tee-quote/v1:' + canonicalJson(quoteBody)` using WebCrypto
 * (ECDSA P-256, ECDSA P-384, Ed25519) or post-quantum ML-DSA-65.
 */
export async function signTeeAttestation(
  input: TeeAttestationInput,
  signer: TeeSigner,
): Promise<TeeQuoteEnvelope> {
  if (!isTeePlatform(input.platform)) throw new Error('TEE_INVALID_PLATFORM')
  if (!isValidMeasurement(input.measurement)) throw new Error('TEE_INVALID_MEASUREMENT')
  if (!isTeeTcbStatus(input.tcbStatus)) throw new Error('TEE_INVALID_TCB_STATUS')
  if (typeof input.debugDisabled !== 'boolean') throw new Error('TEE_INVALID_DEBUG_FLAG')
  if (!Number.isFinite(input.issuedAtMs) || !Number.isFinite(input.expiresAtMs) || input.expiresAtMs < input.issuedAtMs) {
    throw new Error('TEE_INVALID_VALIDITY_WINDOW')
  }
  if (!isValidBinding(input.binding)) throw new Error('TEE_INVALID_BINDING')
  if (input.runtimeMeasurements !== undefined && !isValidStringRecord(input.runtimeMeasurements)) {
    throw new Error('TEE_INVALID_RUNTIME_MEASUREMENTS')
  }
  if (input.certChainPem !== undefined && (!Array.isArray(input.certChainPem) || !input.certChainPem.every(isNonEmptyString))) {
    throw new Error('TEE_INVALID_CERT_CHAIN')
  }

  const binding = normalizeBinding(input.binding)
  const reportData = await computeTeeReportData(binding)

  let signingKey: string
  if (signer.algorithm === 'ml-dsa-65') {
    const derivedHex = bytesToHex(signer.privateKey.publicKey())
    if (signer.publicKeyHex !== undefined && signer.publicKeyHex !== derivedHex) {
      throw new Error('TEE_SIGNER_KEY_MISMATCH')
    }
    signingKey = derivedHex
  } else {
    signingKey = await exportTeePublicKeySpki(signer.publicKey)
    if (!isNonEmptyString(signingKey)) throw new Error('TEE_INVALID_SIGNING_KEY')
  }

  const keyId = await computeTeeKeyId(signingKey)
  const quoteBody: TeeQuoteBody = {
    format: TEE_ATTESTATION_FORMAT,
    platform: input.platform,
    measurement: input.measurement,
    ...(input.runtimeMeasurements !== undefined ? { runtimeMeasurements: { ...input.runtimeMeasurements } } : {}),
    tcbStatus: input.tcbStatus,
    debugDisabled: input.debugDisabled,
    issuedAtMs: input.issuedAtMs,
    expiresAtMs: input.expiresAtMs,
    reportData,
    binding,
    algorithm: signer.algorithm,
    signingKey,
    keyId,
    ...(input.certChainPem !== undefined ? { certChainPem: [...input.certChainPem] } : {}),
  }

  const message = teeQuoteMessage(quoteBody)
  let signature: string
  if (signer.algorithm === 'ml-dsa-65') {
    const sigBytes = await signMLDSA65(signer.privateKey, message)
    signature = bytesToHex(sigBytes)
  } else {
    const sigBuffer = await globalThis.crypto.subtle.sign(
      webCryptoSignParams(signer.algorithm),
      signer.privateKey,
      message,
    )
    signature = bytesToBase64(new Uint8Array(sigBuffer))
  }

  return { ...quoteBody, signature }
}

/**
 * Verify a `chronolog-tee-attestation/v1` envelope against `policy` and optional `expectBinding`.
 */
export async function verifyTeeAttestation(
  envelope: TeeQuoteEnvelope,
  policy: TeeTrustPolicy,
  expectBinding?: Partial<TeeReportBinding>,
): Promise<TeeVerificationResult> {
  const fail = (code: TeeVerificationErrorCode, reason: string): TeeVerificationResult => ({
    ok: false,
    code,
    reason,
  })

  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return fail('TEE_INVALID_FORMAT', 'attestation envelope must be an object')
  }
  if (envelope.format !== TEE_ATTESTATION_FORMAT) {
    return fail('TEE_INVALID_FORMAT', `unexpected format: ${String((envelope as { format?: unknown }).format)}`)
  }
  if (!isTeePlatform(envelope.platform)) {
    return fail('TEE_INVALID_FIELD', `unknown TEE platform: ${String(envelope.platform)}`)
  }
  if (!isValidMeasurement(envelope.measurement)) {
    return fail('TEE_INVALID_FIELD', 'measurement must be 64-96 lowercase hex characters')
  }
  if (envelope.runtimeMeasurements !== undefined && !isValidStringRecord(envelope.runtimeMeasurements)) {
    return fail('TEE_INVALID_FIELD', 'runtimeMeasurements must be a map of non-empty strings')
  }
  if (!isTeeTcbStatus(envelope.tcbStatus)) {
    return fail('TEE_INVALID_FIELD', `invalid TCB status: ${String(envelope.tcbStatus)}`)
  }
  if (typeof envelope.debugDisabled !== 'boolean') {
    return fail('TEE_INVALID_FIELD', 'debugDisabled must be a boolean')
  }
  if (
    typeof envelope.issuedAtMs !== 'number' ||
    !Number.isFinite(envelope.issuedAtMs) ||
    typeof envelope.expiresAtMs !== 'number' ||
    !Number.isFinite(envelope.expiresAtMs) ||
    envelope.expiresAtMs < envelope.issuedAtMs
  ) {
    return fail('TEE_INVALID_FIELD', 'invalid issuedAtMs/expiresAtMs window')
  }
  if (typeof envelope.reportData !== 'string' || !REPORT_DATA_HEX.test(envelope.reportData)) {
    return fail('TEE_INVALID_FIELD', 'reportData must be 128 lowercase hex characters')
  }
  if (!isValidBinding(envelope.binding)) {
    return fail('TEE_INVALID_FIELD', 'binding must contain all required non-empty strings')
  }
  if (!isTeeSignatureAlgorithm(envelope.algorithm)) {
    return fail('TEE_INVALID_FIELD', `unsupported signature algorithm: ${String(envelope.algorithm)}`)
  }
  if (!isNonEmptyString(envelope.signingKey)) {
    return fail('TEE_INVALID_FIELD', 'signingKey must be a non-empty string')
  }
  if (typeof envelope.keyId !== 'string' || !SHA256_HEX.test(envelope.keyId)) {
    return fail('TEE_INVALID_FIELD', 'keyId must be a 64-char lowercase hex SHA-256 digest')
  }
  if (!isNonEmptyString(envelope.signature)) {
    return fail('TEE_INVALID_FIELD', 'signature must be a non-empty string')
  }
  if (envelope.certChainPem !== undefined && (!Array.isArray(envelope.certChainPem) || !envelope.certChainPem.every(isNonEmptyString))) {
    return fail('TEE_INVALID_FIELD', 'certChainPem must be an array of non-empty PEM strings')
  }

  // 1. Platform allowlist
  if (!policy.allowedPlatforms.includes(envelope.platform)) {
    return fail('TEE_PLATFORM_NOT_ALLOWED', `platform ${envelope.platform} is not allowed by policy`)
  }

  // 2. Debug mode gate
  const requireDebugDisabled = policy.requireDebugDisabled ?? true
  if (requireDebugDisabled && !envelope.debugDisabled) {
    return fail('TEE_DEBUG_ENABLED', 'TEE debug mode must be disabled')
  }

  // 3. TCB status gate
  if (envelope.tcbStatus === 'Revoked') {
    return fail('TEE_TCB_REVOKED', 'TEE TCB status is Revoked')
  }
  if (envelope.tcbStatus === 'OutOfDate') {
    return fail('TEE_TCB_OUT_OF_DATE', 'TEE TCB status is OutOfDate')
  }
  if (envelope.tcbStatus === 'SWHardeningNeeded' && !policy.allowSwHardeningNeeded) {
    return fail('TEE_TCB_SW_HARDENING_NEEDED', 'TEE TCB status SWHardeningNeeded is not permitted by policy')
  }

  // 4. Validity window
  if (policy.nowMs !== undefined) {
    const skew = policy.maxClockSkewMs ?? 0
    if (!Number.isFinite(policy.nowMs) || !Number.isFinite(skew) || skew < 0) {
      return fail('TEE_INVALID_FIELD', 'invalid policy nowMs/maxClockSkewMs')
    }
    if (policy.nowMs + skew < envelope.issuedAtMs) {
      return fail('TEE_QUOTE_NOT_YET_VALID', `quote issuedAtMs ${envelope.issuedAtMs} is after nowMs ${policy.nowMs}`)
    }
    if (policy.nowMs - skew > envelope.expiresAtMs) {
      return fail('TEE_QUOTE_EXPIRED', `quote expired at ${envelope.expiresAtMs} (nowMs=${policy.nowMs})`)
    }
  }

  // 5. Quarantine checks (policy + optional registry)
  const quarantinedMeasurements = toStringSet(policy.quarantinedMeasurements)
  if (policy.quarantineRegistry) {
    for (const m of policy.quarantineRegistry.quarantinedMeasurements) quarantinedMeasurements.add(m)
  }
  if (quarantinedMeasurements.has(envelope.measurement)) {
    return fail('TEE_MEASUREMENT_QUARANTINED', `measurement ${envelope.measurement} is quarantined`)
  }

  const quarantinedKeyIds = toStringSet(policy.quarantinedKeyIds)
  if (policy.quarantineRegistry) {
    for (const k of policy.quarantineRegistry.quarantinedKeyIds) quarantinedKeyIds.add(k)
  }
  if (quarantinedKeyIds.has(envelope.keyId)) {
    return fail('TEE_KEY_QUARANTINED', `signing key ${envelope.keyId} is quarantined`)
  }

  // 6. Measurement allowlist
  const allowedMeasurements = toStringSet(policy.allowedMeasurements)
  if (!allowedMeasurements.has(envelope.measurement)) {
    return fail('TEE_MEASUREMENT_NOT_ALLOWED', `measurement ${envelope.measurement} is not in allowlist`)
  }

  // 7. Runtime measurement registers (RTMR / PCR / REM)
  if (policy.requiredRuntimeMeasurements) {
    for (const [register, expectedDigest] of Object.entries(policy.requiredRuntimeMeasurements)) {
      const actual = envelope.runtimeMeasurements?.[register]
      if (actual !== expectedDigest) {
        return fail(
          'TEE_RUNTIME_MEASUREMENT_MISMATCH',
          `runtime measurement ${register} mismatch: expected ${expectedDigest}, got ${String(actual)}`,
        )
      }
    }
  }

  // 8. Key ID binding & trust list
  const derivedKeyId = await computeTeeKeyId(envelope.signingKey)
  if (derivedKeyId !== envelope.keyId) {
    return fail('TEE_KEY_ID_MISMATCH', 'keyId does not match SHA-256 of signingKey')
  }
  const trustedKeyIds = toStringSet(policy.trustedKeyIds)
  if (!trustedKeyIds.has(envelope.keyId)) {
    return fail('TEE_KEY_NOT_TRUSTED', `keyId ${envelope.keyId} is not trusted by policy`)
  }

  // 9. Hardware reportData commitment binding
  const expectedReportData = await computeTeeReportData(envelope.binding)
  if (expectedReportData !== envelope.reportData) {
    return fail('TEE_REPORT_DATA_MISMATCH', 'reportData does not match computeTeeReportData(binding)')
  }

  // 10. Optional caller-expected binding fields
  if (expectBinding) {
    for (const key of BINDING_KEYS) {
      const expected = expectBinding[key]
      if (expected !== undefined && envelope.binding[key] !== expected) {
        return fail('TEE_BINDING_MISMATCH', `binding.${key} mismatch: expected ${expected}, got ${envelope.binding[key]}`)
      }
    }
  }

  // 11. Cryptographic signature verification over canonical quoteBody
  const { signature, ...quoteBody } = envelope
  const message = teeQuoteMessage(quoteBody)
  const validSig = await verifySignature(envelope.algorithm, envelope.signingKey, message, signature)
  if (!validSig) {
    return fail('TEE_SIGNATURE_INVALID', `invalid ${envelope.algorithm} signature on TEE quote`)
  }

  return {
    ok: true,
    platform: envelope.platform,
    measurement: envelope.measurement,
    keyId: envelope.keyId,
    binding: normalizeBinding(envelope.binding),
  }
}

/**
 * Produce ML-DSA-65 signed deterministic overturn evidence (`chronolog-tee-overturn/v1`)
 * proving that a TEE attestation claimed a dishonest `outputRoot` or `readsRoot` compared to
 * authoritative canonical execution or a ZK proof.
 *
 * Rejects with `TEE_NO_DISCREPANCY` only when both `outputRoot` and `readsRoot` match.
 */
export async function challengeTeeAttestation(
  input: ChallengeTeeAttestationInput,
): Promise<TeeOverturnEvidence> {
  const {
    envelope,
    authoritativeOutputRoot,
    authoritativeReadsRoot,
    evidenceKind,
    evidenceRef,
    challengerPublicKeyHex,
    challengerPrivateKey,
    nowMs,
  } = input

  if (!envelope || envelope.format !== TEE_ATTESTATION_FORMAT || !isValidBinding(envelope.binding)) {
    throw new Error('TEE_OVERTURN_INVALID_ENVELOPE')
  }
  if (!isNonEmptyString(authoritativeOutputRoot) || !isNonEmptyString(authoritativeReadsRoot)) {
    throw new Error('TEE_OVERTURN_INVALID_AUTHORITATIVE_ROOT')
  }
  if (
    envelope.binding.outputRoot === authoritativeOutputRoot &&
    envelope.binding.readsRoot === authoritativeReadsRoot
  ) {
    throw new Error('TEE_NO_DISCREPANCY')
  }
  if (evidenceKind !== 'canonical-execution' && evidenceKind !== 'zk-proof') {
    throw new Error('TEE_OVERTURN_INVALID_EVIDENCE_KIND')
  }
  if (!isNonEmptyString(evidenceRef)) {
    throw new Error('TEE_OVERTURN_INVALID_EVIDENCE_REF')
  }
  if (!isSigningPublicKeyHex(challengerPublicKeyHex)) {
    throw new Error('TEE_OVERTURN_INVALID_CHALLENGER_KEY')
  }
  const derivedPubHex = bytesToHex(challengerPrivateKey.publicKey())
  if (derivedPubHex !== challengerPublicKeyHex) {
    throw new Error('TEE_OVERTURN_CHALLENGER_KEY_MISMATCH')
  }

  const challengedAtMs = nowMs ?? Date.now()
  if (!Number.isFinite(challengedAtMs)) throw new Error('TEE_OVERTURN_INVALID_TIMESTAMP')

  const [quoteDigest, challengerKeyId] = await Promise.all([
    computeTeeQuoteDigest(envelope),
    computeTeeKeyId(challengerPublicKeyHex),
  ])

  const body: TeeOverturnBody = {
    format: TEE_OVERTURN_FORMAT,
    quoteDigest,
    platform: envelope.platform,
    measurement: envelope.measurement,
    keyId: envelope.keyId,
    binding: normalizeBinding(envelope.binding),
    claimedOutputRoot: envelope.binding.outputRoot,
    claimedReadsRoot: envelope.binding.readsRoot,
    authoritativeOutputRoot,
    authoritativeReadsRoot,
    evidenceKind,
    evidenceRef,
    challengerPublicKeyHex,
    challengerKeyId,
    challengedAtMs,
  }

  const sigBytes = await signMLDSA65(challengerPrivateKey, teeOverturnMessage(body))
  return {
    ...body,
    signature: bytesToHex(sigBytes),
  }
}

/** Verify the integrity and ML-DSA-65 signature of a `TeeOverturnEvidence` record. */
export async function verifyTeeOverturn(
  overturn: TeeOverturnEvidence,
  options: VerifyTeeOverturnOptions = {},
): Promise<TeeOverturnVerificationResult> {
  const fail = (code: TeeOverturnVerificationErrorCode, reason: string): TeeOverturnVerificationResult => ({
    ok: false,
    code,
    reason,
  })

  if (!overturn || typeof overturn !== 'object' || Array.isArray(overturn)) {
    return fail('TEE_OVERTURN_INVALID_FORMAT', 'overturn evidence must be an object')
  }
  if (overturn.format !== TEE_OVERTURN_FORMAT) {
    return fail('TEE_OVERTURN_INVALID_FORMAT', `unexpected format: ${String((overturn as { format?: unknown }).format)}`)
  }
  if (typeof overturn.quoteDigest !== 'string' || !SHA256_HEX.test(overturn.quoteDigest)) {
    return fail('TEE_OVERTURN_INVALID_FIELD', 'quoteDigest must be a 64-char lowercase hex SHA-256 digest')
  }
  if (!isTeePlatform(overturn.platform)) {
    return fail('TEE_OVERTURN_INVALID_FIELD', `invalid platform: ${String(overturn.platform)}`)
  }
  if (!isValidMeasurement(overturn.measurement)) {
    return fail('TEE_OVERTURN_INVALID_FIELD', 'invalid measurement')
  }
  if (typeof overturn.keyId !== 'string' || !SHA256_HEX.test(overturn.keyId)) {
    return fail('TEE_OVERTURN_INVALID_FIELD', 'invalid keyId')
  }
  if (!isValidBinding(overturn.binding)) {
    return fail('TEE_OVERTURN_INVALID_FIELD', 'invalid binding')
  }
  if (
    !isNonEmptyString(overturn.claimedOutputRoot) ||
    !isNonEmptyString(overturn.claimedReadsRoot) ||
    !isNonEmptyString(overturn.authoritativeOutputRoot) ||
    !isNonEmptyString(overturn.authoritativeReadsRoot)
  ) {
    return fail('TEE_OVERTURN_INVALID_FIELD', 'missing claimed or authoritative roots')
  }
  if (
    overturn.claimedOutputRoot !== overturn.binding.outputRoot ||
    overturn.claimedReadsRoot !== overturn.binding.readsRoot
  ) {
    return fail('TEE_OVERTURN_INVALID_FIELD', 'claimed roots do not match binding roots')
  }
  if (
    overturn.claimedOutputRoot === overturn.authoritativeOutputRoot &&
    overturn.claimedReadsRoot === overturn.authoritativeReadsRoot
  ) {
    return fail('TEE_NO_DISCREPANCY', 'claimed roots equal authoritative roots')
  }
  if (overturn.evidenceKind !== 'canonical-execution' && overturn.evidenceKind !== 'zk-proof') {
    return fail('TEE_OVERTURN_INVALID_FIELD', `invalid evidenceKind: ${String(overturn.evidenceKind)}`)
  }
  if (!isNonEmptyString(overturn.evidenceRef)) {
    return fail('TEE_OVERTURN_INVALID_FIELD', 'evidenceRef must be a non-empty string')
  }
  if (!isSigningPublicKeyHex(overturn.challengerPublicKeyHex)) {
    return fail('TEE_OVERTURN_INVALID_FIELD', 'invalid challengerPublicKeyHex')
  }
  if (typeof overturn.challengerKeyId !== 'string' || !SHA256_HEX.test(overturn.challengerKeyId)) {
    return fail('TEE_OVERTURN_INVALID_FIELD', 'invalid challengerKeyId')
  }
  if (typeof overturn.challengedAtMs !== 'number' || !Number.isFinite(overturn.challengedAtMs)) {
    return fail('TEE_OVERTURN_INVALID_FIELD', 'invalid challengedAtMs')
  }
  if (!isSignatureHex(overturn.signature)) {
    return fail('TEE_OVERTURN_SIGNATURE_INVALID', 'signature is not a valid ML-DSA-65 hex signature')
  }

  const derivedChallengerKeyId = await computeTeeKeyId(overturn.challengerPublicKeyHex)
  if (derivedChallengerKeyId !== overturn.challengerKeyId) {
    return fail('TEE_OVERTURN_CHALLENGER_KEY_ID_MISMATCH', 'challengerKeyId does not match SHA-256 of challengerPublicKeyHex')
  }

  if (options.trustedChallengerKeyIds !== undefined) {
    const trusted = toStringSet(options.trustedChallengerKeyIds)
    if (!trusted.has(overturn.challengerKeyId)) {
      return fail('TEE_OVERTURN_CHALLENGER_UNTRUSTED', `challenger ${overturn.challengerKeyId} is not trusted`)
    }
  }

  if (options.expectedEnvelope !== undefined) {
    const env = options.expectedEnvelope
    if (
      !env ||
      typeof env !== 'object' ||
      Array.isArray(env) ||
      env.format !== TEE_ATTESTATION_FORMAT ||
      !isTeePlatform(env.platform) ||
      !isValidMeasurement(env.measurement) ||
      (env.runtimeMeasurements !== undefined && !isValidStringRecord(env.runtimeMeasurements)) ||
      !isTeeTcbStatus(env.tcbStatus) ||
      typeof env.debugDisabled !== 'boolean' ||
      typeof env.issuedAtMs !== 'number' ||
      !Number.isFinite(env.issuedAtMs) ||
      typeof env.expiresAtMs !== 'number' ||
      !Number.isFinite(env.expiresAtMs) ||
      env.expiresAtMs < env.issuedAtMs ||
      typeof env.reportData !== 'string' ||
      !REPORT_DATA_HEX.test(env.reportData) ||
      !isValidBinding(env.binding) ||
      !isTeeSignatureAlgorithm(env.algorithm) ||
      !isNonEmptyString(env.signingKey) ||
      typeof env.keyId !== 'string' ||
      !SHA256_HEX.test(env.keyId) ||
      !isNonEmptyString(env.signature) ||
      (env.certChainPem !== undefined && (!Array.isArray(env.certChainPem) || !env.certChainPem.every(isNonEmptyString)))
    ) {
      return fail('TEE_OVERTURN_ENVELOPE_INVALID', 'expectedEnvelope is malformed')
    }

    const derivedEnvKeyId = await computeTeeKeyId(env.signingKey)
    if (derivedEnvKeyId !== env.keyId) {
      return fail('TEE_OVERTURN_ENVELOPE_INVALID', 'expectedEnvelope keyId does not match signingKey')
    }

    const expectedEnvReportData = await computeTeeReportData(env.binding)
    if (expectedEnvReportData !== env.reportData) {
      return fail('TEE_OVERTURN_ENVELOPE_INVALID', 'expectedEnvelope reportData does not match binding')
    }

    const { signature: envSignature, ...envQuoteBody } = env
    const envSigOk = await verifySignature(env.algorithm, env.signingKey, teeQuoteMessage(envQuoteBody), envSignature)
    if (!envSigOk) {
      return fail('TEE_OVERTURN_ENVELOPE_INVALID', 'expectedEnvelope signature is invalid')
    }

    const expectedDigest = await computeTeeQuoteDigest(env)
    if (
      expectedDigest !== overturn.quoteDigest ||
      env.measurement !== overturn.measurement ||
      env.keyId !== overturn.keyId ||
      env.platform !== overturn.platform
    ) {
      return fail('TEE_OVERTURN_ENVELOPE_MISMATCH', 'overturn evidence does not match expected TEE quote envelope')
    }

    for (const key of BINDING_KEYS) {
      if (overturn.binding[key] !== env.binding[key]) {
        return fail(
          'TEE_OVERTURN_ENVELOPE_MISMATCH',
          `overturn binding.${key} does not match expectedEnvelope binding.${key}`,
        )
      }
    }
  }

  const { signature, ...body } = overturn
  const pubBytes = hexToBytes(overturn.challengerPublicKeyHex)
  const sigBytes = hexToBytes(signature)
  if (!pubBytes || !sigBytes) {
    return fail('TEE_OVERTURN_SIGNATURE_INVALID', 'malformed ML-DSA-65 key or signature hex')
  }
  const valid = await verifyMLDSA65(pubBytes, teeOverturnMessage(body), sigBytes)
  if (!valid) {
    return fail('TEE_OVERTURN_SIGNATURE_INVALID', 'invalid ML-DSA-65 signature on overturn evidence')
  }

  return {
    ok: true,
    quoteDigest: overturn.quoteDigest,
    platform: overturn.platform,
    measurement: overturn.measurement,
    keyId: overturn.keyId,
    challengerKeyId: overturn.challengerKeyId,
  }
}

export interface QuarantineRecordOptions extends VerifyTeeOverturnOptions {
  /** Quarantine the enclave measurement (default `true`). */
  quarantineMeasurement?: boolean
  /** Quarantine the enclave attestation key ID (default `true`). */
  quarantineKey?: boolean
}

/**
 * In-memory quarantine registry that ingests verified `TeeOverturnEvidence` records and
 * automatically blocks future quotes from compromised measurements and/or enclave keys.
 */
export class TeeQuarantineRegistry {
  readonly #measurements = new Set<string>()
  readonly #keyIds = new Set<string>()
  readonly #overturns = new Map<string, TeeOverturnEvidence>()

  get quarantinedMeasurements(): ReadonlySet<string> {
    return this.#measurements
  }

  get quarantinedKeyIds(): ReadonlySet<string> {
    return this.#keyIds
  }

  get overturns(): readonly TeeOverturnEvidence[] {
    return [...this.#overturns.values()]
  }

  isMeasurementQuarantined(measurement: string): boolean {
    return this.#measurements.has(measurement)
  }

  isKeyQuarantined(keyId: string): boolean {
    return this.#keyIds.has(keyId)
  }

  /**
   * Verify `overturn` and, if valid, quarantine its measurement and/or keyId.
   * Fails closed unless `options.expectedEnvelope` or a non-empty `options.trustedChallengerKeyIds`
   * policy is supplied.
   */
  async recordOverturn(
    overturn: TeeOverturnEvidence,
    options: QuarantineRecordOptions = {},
  ): Promise<TeeOverturnVerificationResult> {
    const hasTrustedChallengers =
      options.trustedChallengerKeyIds !== undefined &&
      toStringSet(options.trustedChallengerKeyIds).size > 0
    if (options.expectedEnvelope === undefined && !hasTrustedChallengers) {
      return {
        ok: false,
        code: 'TEE_OVERTURN_UNVERIFIED_POLICY',
        reason: 'recordOverturn requires expectedEnvelope or a non-empty trustedChallengerKeyIds policy',
      }
    }
    const verdict = await verifyTeeOverturn(overturn, options)
    if (!verdict.ok) return verdict
    if (options.quarantineMeasurement ?? true) {
      this.#measurements.add(overturn.measurement)
    }
    if (options.quarantineKey ?? true) {
      this.#keyIds.add(overturn.keyId)
    }
    this.#overturns.set(overturn.quoteDigest, overturn)
    return verdict
  }

  /** Return a `TeeTrustPolicy` copy with this registry's quarantine sets merged in. */
  applyToPolicy(policy: TeeTrustPolicy): TeeTrustPolicy {
    const measurements = toStringSet(policy.quarantinedMeasurements)
    for (const m of this.#measurements) measurements.add(m)
    const keyIds = toStringSet(policy.quarantinedKeyIds)
    for (const k of this.#keyIds) keyIds.add(k)
    return {
      ...policy,
      quarantinedMeasurements: measurements,
      quarantinedKeyIds: keyIds,
    }
  }
}
