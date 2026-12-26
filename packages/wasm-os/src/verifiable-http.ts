// SPDX-License-Identifier: MIT
// Browser-safe: zkTLS / MPC-TLS / witness-attested HTTP origin proofs (`chronolog-zktls-receipt/v1`)
// with chunked SHA-256 selective disclosure and redaction verification for Chronolog `HttpReceipt`.
// Zero `node:*` imports: uses WebCrypto (`globalThis.crypto.subtle`) for ECDSA P-256 and Ed25519,
// and `@chronolog/peer-session/signing` for post-quantum ML-DSA-65.

import {
  isSignatureHex,
  isSigningPublicKeyHex,
  signMLDSA65,
  verifyMLDSA65,
  type SigningPrivateKey,
} from '@chronolog/peer-session/signing'
import { base64ToBytes, bytesToBase64 } from './base64.ts'
import { HTTP_RECEIPT_FORMAT, type HttpReceipt } from './http.ts'
import { httpRequestOrigin } from './http-policy.ts'
import { canonicalJson, sha256Hex } from './internal/util.ts'

export const ZKTLS_RECEIPT_FORMAT = 'chronolog-zktls-receipt/v1' as const
export const REDACTED_TRANSCRIPT_FORMAT = 'chronolog-redacted-transcript/v1' as const

export const HTTP_ORIGIN_PROOF_PROVIDERS = Object.freeze([
  'tlsnotary',
  'reclaim-witness',
  'origin-signed',
] as const)

export const HTTP_ORIGIN_SIGNATURE_ALGORITHMS = Object.freeze([
  'ecdsa-p256-sha256',
  'ed25519',
  'ml-dsa-65',
] as const)

export type HttpOriginProofProvider = (typeof HTTP_ORIGIN_PROOF_PROVIDERS)[number]
export type HttpOriginSignatureAlgorithm = (typeof HTTP_ORIGIN_SIGNATURE_ALGORITHMS)[number]

/** Half-open byte range `[start, end)` to redact from a UTF-8 transcript. */
export interface RedactionRange {
  start: number
  end: number
  label?: string
}

/** Revealed (plaintext) transcript chunk with its SHA-256 leaf commitment. */
export interface RevealedTranscriptChunk {
  index: number
  redacted: false
  offset: number
  length: number
  text: string
  chunkSha256: string
}

/** Redacted transcript chunk carrying only byte bounds and its SHA-256 leaf commitment. */
export interface RedactedTranscriptChunk {
  index: number
  redacted: true
  offset: number
  length: number
  label?: string
  chunkSha256: string
}

export type TranscriptChunk = RevealedTranscriptChunk | RedactedTranscriptChunk

/**
 * Chunked SHA-256 Merkle commitment to a TLS HTTP transcript allowing selective disclosure
 * of revealed substrings while hiding redacted secret byte ranges.
 */
export interface RedactedTranscript {
  format: typeof REDACTED_TRANSCRIPT_FORMAT
  totalBytes: number
  merkleRoot: string
  chunks: readonly TranscriptChunk[]
  /** Revealed (non-redacted) chunks in transcript order. */
  revealed: readonly RevealedTranscriptChunk[]
}

export type RedactedTranscriptVerificationResult =
  | {
      ok: true
      merkleRoot: string
      totalBytes: number
      revealedBytes: number
      redactedBytes: number
    }
  | {
      ok: false
      code:
        | 'TRANSCRIPT_INVALID_FORMAT'
        | 'TRANSCRIPT_INVALID_CHUNK'
        | 'TRANSCRIPT_CHUNK_HASH_MISMATCH'
        | 'TRANSCRIPT_REVEALED_MISMATCH'
        | 'TRANSCRIPT_MERKLE_ROOT_MISMATCH'
        | 'TRANSCRIPT_SUBSTRING_MISSING'
      reason: string
    }

export interface VerifyRedactedTranscriptOptions {
  /** Substrings that must appear within the revealed transcript chunks. */
  expectedSubstrings?: readonly string[]
}

/** Single cryptographic signature attesting an `HttpOriginProofPayload`. */
export interface HttpOriginAttestation {
  /** 64-hex SHA-256 of `signingKey`. */
  signerId: string
  algorithm: HttpOriginSignatureAlgorithm
  /** SPKI base64 for ECDSA P-256 / Ed25519, or 3904-hex ML-DSA-65 public key. */
  signingKey: string
  /** Base64 for ECDSA P-256 / Ed25519, or 6618-hex ML-DSA-65 signature. */
  signature: string
}

/** Unsigned body of a `chronolog-zktls-receipt/v1` origin proof. */
export interface HttpOriginProofPayload {
  format: typeof ZKTLS_RECEIPT_FORMAT
  provider: HttpOriginProofProvider
  /** TLS SNI hostname. */
  serverName: string
  /** Optional pinned leaf/chain certificate SHA-256 (64 lowercase hex). */
  serverCertSha256?: string
  /** Matches `HttpReceipt.requestDigest`. */
  requestDigest: string
  method: string
  url: string
  status: number
  responseSha256: string
  fetchedAtMs: number
  /** Optional redacted request transcript committed in the signed proof. */
  redactedRequest?: RedactedTranscript
}

/** Input to `signHttpOriginProof` (`format` is filled automatically if omitted). */
export type HttpOriginProofInput = Omit<HttpOriginProofPayload, 'format'> & {
  format?: typeof ZKTLS_RECEIPT_FORMAT
}

/** Signed zkTLS / witness-attested / origin-signed HTTP origin proof. */
export interface HttpOriginProof extends HttpOriginProofPayload {
  attestations: readonly HttpOriginAttestation[]
}

/** Signer descriptor for `signHttpOriginProof`. */
export type HttpOriginSigner =
  | {
      signerId?: string
      algorithm: 'ecdsa-p256-sha256' | 'ed25519'
      privateKey: CryptoKey
      publicKey: CryptoKey | string
    }
  | {
      signerId?: string
      algorithm: 'ml-dsa-65'
      privateKey: SigningPrivateKey
      publicKeyHex?: string
    }

/** A Chronolog `HttpReceipt` bound to its verifiable `HttpOriginProof`. */
export interface VerifiableHttpReceipt {
  receipt: HttpReceipt
  originProof: HttpOriginProof
}

/** Verification policy for `verifyHttpOriginReceipt`. */
export interface HttpOriginTrustPolicy {
  allowedProviders?: readonly HttpOriginProofProvider[]
  trustedNotaries?: ReadonlySet<string> | readonly string[]
  trustedWitnesses?: ReadonlySet<string> | readonly string[]
  trustedOriginSigners?: ReadonlySet<string> | readonly string[]
  /** Required distinct trusted witnesses for `reclaim-witness` (default 1). */
  witnessQuorum?: number
  allowedServerNames?: ReadonlySet<string> | readonly string[]
  /** Map from hostname -> expected 64-hex certificate SHA-256 digest. */
  pinnedCertSha256?: Readonly<Record<string, string>>
  /** Reject if unredacted credential headers appear in `redactedRequest.revealed`. */
  requireRedactedAuth?: boolean
  maxAgeMs?: number
  maxClockSkewMs?: number
  nowMs?: number
}

export type HttpOriginVerificationErrorCode =
  | 'HTTP_ORIGIN_INVALID_FORMAT'
  | 'HTTP_ORIGIN_INVALID_FIELD'
  | 'HTTP_PROVIDER_NOT_ALLOWED'
  | 'HTTP_REQUEST_DIGEST_MISMATCH'
  | 'HTTP_STATUS_MISMATCH'
  | 'HTTP_RESPONSE_SHA256_MISMATCH'
  | 'HTTP_ORIGIN_MISMATCH'
  | 'HTTP_SNI_MISMATCH'
  | 'HTTP_SERVER_NAME_NOT_ALLOWED'
  | 'HTTP_CERT_PIN_MISMATCH'
  | 'HTTP_ORIGIN_NOW_REQUIRED'
  | 'HTTP_PROOF_IN_FUTURE'
  | 'HTTP_PROOF_EXPIRED'
  | 'HTTP_ORIGIN_REDACTED_REQUEST_REQUIRED'
  | 'HTTP_REDACTED_TRANSCRIPT_INVALID'
  | 'HTTP_UNREDACTED_CREDENTIAL'
  | 'HTTP_SIGNER_ID_MISMATCH'
  | 'HTTP_SIGNATURE_INVALID'
  | 'HTTP_QUORUM_NOT_MET'

export type HttpOriginVerificationResult =
  | {
      ok: true
      provider: HttpOriginProofProvider
      serverName: string
      signers: readonly string[]
      responseSha256: string
    }
  | {
      ok: false
      code: HttpOriginVerificationErrorCode
      reason: string
    }

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const SHA256_HEX = /^[0-9a-f]{64}$/u
const REDACTED_SENTINEL = '\u0000CHRONOLOG_REDACTED\u0000'
const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
])
const HTTP_START_LINE_RE = /^(?:[A-Z][A-Z0-9!#$%&'*+\-.^_`|~]*\s+\S+(?:\s+HTTP\/\d+(?:\.\d+)?)?|HTTP\/\d+(?:\.\d+)?\s+\d{3}(?:\s.*)?)$/u
const HTTP_REQUEST_LINE_RE = /^[A-Z][A-Z0-9!#$%&'*+\-.^_`|~]*\s+\S+(?:\s+HTTP\/\d+(?:\.\d+)?)?$/u
const SENSITIVE_INLINE_TOKEN = /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}/iu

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

function isHttpOriginProofProvider(value: unknown): value is HttpOriginProofProvider {
  return typeof value === 'string' && (HTTP_ORIGIN_PROOF_PROVIDERS as readonly string[]).includes(value)
}

function isHttpOriginSignatureAlgorithm(value: unknown): value is HttpOriginSignatureAlgorithm {
  return typeof value === 'string' && (HTTP_ORIGIN_SIGNATURE_ALGORITHMS as readonly string[]).includes(value)
}

function toStringSet(items: ReadonlySet<string> | readonly string[] | undefined): Set<string> {
  if (!items) return new Set()
  return items instanceof Set ? new Set(items) : new Set(items)
}

function toLowerSet(items: ReadonlySet<string> | readonly string[] | undefined): Set<string> {
  const out = new Set<string>()
  if (!items) return out
  for (const item of items) out.add(item.toLowerCase())
  return out
}

async function computeChunkLeafHash(
  index: number,
  offset: number,
  length: number,
  bytes: Uint8Array,
): Promise<string> {
  const prefix = encoder.encode(`chronolog/transcript-leaf/v1:${index}:${offset}:${length}:`)
  const combined = new Uint8Array(new ArrayBuffer(prefix.byteLength + bytes.byteLength))
  combined.set(prefix, 0)
  combined.set(bytes, prefix.byteLength)
  return sha256Hex(combined)
}

async function computeMerkleRoot(
  leafHashes: readonly string[],
  totalBytes: number,
): Promise<string> {
  let rawRoot: string
  if (leafHashes.length === 0) {
    rawRoot = await sha256Hex('chronolog/transcript-empty/v1')
  } else {
    let level: string[] = [...leafHashes]
    while (level.length > 1) {
      const next: string[] = []
      for (let i = 0; i < level.length; i += 2) {
        const left = level[i]
        if (left === undefined) break
        const right = level[i + 1]
        if (right === undefined) {
          next.push(left)
        } else {
          next.push(await sha256Hex(`chronolog/transcript-node/v1:${left}:${right}`))
        }
      }
      level = next
    }
    rawRoot = level[0] ?? (await sha256Hex('chronolog/transcript-empty/v1'))
  }
  return sha256Hex(`chronolog/transcript-root/v1:${totalBytes}:${leafHashes.length}:${rawRoot}`)
}

/**
 * Create a selectively redacted transcript backed by a chunked SHA-256 Merkle tree.
 * Redacted byte ranges are replaced by leaf hash commitments; their plaintext bytes never
 * appear in `chunks` or `revealed`.
 */
export async function createRedactedTranscript(
  rawTranscript: string | Uint8Array,
  redactRanges: readonly RedactionRange[],
): Promise<RedactedTranscript> {
  const rawBytes = typeof rawTranscript === 'string' ? encodeUtf8(rawTranscript) : new Uint8Array(rawTranscript)
  if (rawBytes.byteLength === 0) {
    throw new Error('TRANSCRIPT_EMPTY')
  }

  const sorted = [...redactRanges].sort((a, b) => a.start - b.start)
  let prevEnd = 0
  for (const range of sorted) {
    if (
      !Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) ||
      range.start < 0 ||
      range.end <= range.start ||
      range.end > rawBytes.byteLength
    ) {
      throw new Error('TRANSCRIPT_INVALID_REDACTION_RANGE')
    }
    if (range.start < prevEnd) {
      throw new Error('TRANSCRIPT_OVERLAPPING_REDACTION_RANGE')
    }
    prevEnd = range.end
  }

  const chunks: TranscriptChunk[] = []
  const revealed: RevealedTranscriptChunk[] = []
  let cursor = 0
  let index = 0

  const pushRevealed = async (start: number, end: number) => {
    const slice = rawBytes.subarray(start, end)
    const text = decoder.decode(slice)
    const chunkSha256 = await computeChunkLeafHash(index, start, slice.byteLength, slice)
    const chunk: RevealedTranscriptChunk = {
      index,
      redacted: false,
      offset: start,
      length: slice.byteLength,
      text,
      chunkSha256,
    }
    chunks.push(chunk)
    revealed.push(chunk)
    index++
  }

  const pushRedacted = async (range: RedactionRange) => {
    const slice = rawBytes.subarray(range.start, range.end)
    const chunkSha256 = await computeChunkLeafHash(index, range.start, slice.byteLength, slice)
    const chunk: RedactedTranscriptChunk = {
      index,
      redacted: true,
      offset: range.start,
      length: slice.byteLength,
      ...(range.label !== undefined ? { label: range.label } : {}),
      chunkSha256,
    }
    chunks.push(chunk)
    index++
  }

  for (const range of sorted) {
    if (range.start > cursor) {
      await pushRevealed(cursor, range.start)
    }
    await pushRedacted(range)
    cursor = range.end
  }
  if (cursor < rawBytes.byteLength) {
    await pushRevealed(cursor, rawBytes.byteLength)
  }

  const merkleRoot = await computeMerkleRoot(chunks.map(c => c.chunkSha256), rawBytes.byteLength)
  return {
    format: REDACTED_TRANSCRIPT_FORMAT,
    totalBytes: rawBytes.byteLength,
    merkleRoot,
    chunks,
    revealed,
  }
}

/**
 * Verify a `RedactedTranscript`: validates chunk contiguity, recomputes leaf hashes for every
 * revealed chunk, checks `revealed` matches `chunks`, recomputes the Merkle root, and optionally
 * confirms expected substrings appear in the revealed text.
 */
export async function verifyRedactedTranscript(
  transcript: RedactedTranscript,
  options: VerifyRedactedTranscriptOptions = {},
): Promise<RedactedTranscriptVerificationResult> {
  const fail = (
    code: Extract<RedactedTranscriptVerificationResult, { ok: false }>['code'],
    reason: string,
  ): RedactedTranscriptVerificationResult => ({ ok: false, code, reason })

  if (!transcript || typeof transcript !== 'object' || Array.isArray(transcript)) {
    return fail('TRANSCRIPT_INVALID_FORMAT', 'redacted transcript must be an object')
  }
  if (transcript.format !== REDACTED_TRANSCRIPT_FORMAT) {
    return fail('TRANSCRIPT_INVALID_FORMAT', `unexpected transcript format: ${String((transcript as { format?: unknown }).format)}`)
  }
  if (!Number.isSafeInteger(transcript.totalBytes) || transcript.totalBytes <= 0) {
    return fail('TRANSCRIPT_INVALID_FORMAT', 'totalBytes must be a positive safe integer')
  }
  if (typeof transcript.merkleRoot !== 'string' || !SHA256_HEX.test(transcript.merkleRoot)) {
    return fail('TRANSCRIPT_INVALID_FORMAT', 'merkleRoot must be a 64-char lowercase hex SHA-256 digest')
  }
  if (!Array.isArray(transcript.chunks) || transcript.chunks.length === 0) {
    return fail('TRANSCRIPT_INVALID_CHUNK', 'chunks must be a non-empty array')
  }
  if (!Array.isArray(transcript.revealed)) {
    return fail('TRANSCRIPT_REVEALED_MISMATCH', 'revealed must be an array')
  }

  let cursor = 0
  let revealedBytes = 0
  let redactedBytes = 0
  const expectedRevealed: RevealedTranscriptChunk[] = []
  const leafHashes: string[] = []

  for (let i = 0; i < transcript.chunks.length; i++) {
    const chunk = transcript.chunks[i]
    if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) {
      return fail('TRANSCRIPT_INVALID_CHUNK', `chunk ${i} is not an object`)
    }
    if (chunk.index !== i) {
      return fail('TRANSCRIPT_INVALID_CHUNK', `chunk ${i} has unexpected index ${String(chunk.index)}`)
    }
    if (chunk.offset !== cursor) {
      return fail('TRANSCRIPT_INVALID_CHUNK', `chunk ${i} offset ${String(chunk.offset)} != expected ${cursor}`)
    }
    if (!Number.isSafeInteger(chunk.length) || chunk.length <= 0) {
      return fail('TRANSCRIPT_INVALID_CHUNK', `chunk ${i} length must be a positive safe integer`)
    }
    if (typeof chunk.chunkSha256 !== 'string' || !SHA256_HEX.test(chunk.chunkSha256)) {
      return fail('TRANSCRIPT_INVALID_CHUNK', `chunk ${i} chunkSha256 must be 64 lowercase hex`)
    }

    if (chunk.redacted) {
      if ('text' in chunk && (chunk as { text?: unknown }).text !== undefined) {
        return fail('TRANSCRIPT_INVALID_CHUNK', `redacted chunk ${i} must not contain plaintext text`)
      }
      redactedBytes += chunk.length
    } else {
      if (typeof chunk.text !== 'string') {
        return fail('TRANSCRIPT_INVALID_CHUNK', `revealed chunk ${i} must contain string text`)
      }
      if (chunk.text.includes(REDACTED_SENTINEL)) {
        return fail('TRANSCRIPT_INVALID_CHUNK', `revealed chunk ${i} must not contain internal redaction sentinel`)
      }
      const bytes = encodeUtf8(chunk.text)
      if (bytes.byteLength !== chunk.length) {
        return fail(
          'TRANSCRIPT_INVALID_CHUNK',
          `revealed chunk ${i} UTF-8 byte length ${bytes.byteLength} != declared ${chunk.length}`,
        )
      }
      const recomputed = await computeChunkLeafHash(chunk.index, chunk.offset, chunk.length, bytes)
      if (recomputed !== chunk.chunkSha256) {
        return fail('TRANSCRIPT_CHUNK_HASH_MISMATCH', `revealed chunk ${i} hash mismatch`)
      }
      revealedBytes += chunk.length
      expectedRevealed.push(chunk)
    }

    leafHashes.push(chunk.chunkSha256)
    cursor += chunk.length
  }

  if (cursor !== transcript.totalBytes) {
    return fail('TRANSCRIPT_INVALID_CHUNK', `chunk byte total ${cursor} != totalBytes ${transcript.totalBytes}`)
  }

  if (transcript.revealed.length !== expectedRevealed.length) {
    return fail('TRANSCRIPT_REVEALED_MISMATCH', 'revealed chunk count does not match chunks')
  }
  for (let i = 0; i < expectedRevealed.length; i++) {
    const a = transcript.revealed[i]
    const b = expectedRevealed[i]
    if (
      !a ||
      !b ||
      a.redacted !== false ||
      a.index !== b.index ||
      a.offset !== b.offset ||
      a.length !== b.length ||
      a.text !== b.text ||
      a.chunkSha256 !== b.chunkSha256
    ) {
      return fail('TRANSCRIPT_REVEALED_MISMATCH', `revealed[${i}] does not match chunks`)
    }
  }

  const recomputedRoot = await computeMerkleRoot(leafHashes, transcript.totalBytes)
  if (recomputedRoot !== transcript.merkleRoot) {
    return fail('TRANSCRIPT_MERKLE_ROOT_MISMATCH', 'recomputed Merkle root does not match merkleRoot')
  }

  if (options.expectedSubstrings) {
    const maskedText = transcript.chunks
      .map(c => (c.redacted ? REDACTED_SENTINEL : c.text))
      .join('')
    for (const sub of options.expectedSubstrings) {
      if (!maskedText.includes(sub)) {
        return fail('TRANSCRIPT_SUBSTRING_MISSING', `expected substring not found in revealed transcript: ${sub}`)
      }
    }
  }

  return {
    ok: true,
    merkleRoot: transcript.merkleRoot,
    totalBytes: transcript.totalBytes,
    revealedBytes,
    redactedBytes,
  }
}

interface ParsedMaskedHttpBlock {
  readonly requestLine: string | null
  readonly headers: readonly string[]
}

function parseMaskedHttpHeaderBlock(masked: string): ParsedMaskedHttpBlock {
  const crlfEnd = masked.indexOf('\r\n\r\n')
  const lfEnd = masked.indexOf('\n\n')
  let headerEnd = -1
  if (crlfEnd !== -1 && lfEnd !== -1) {
    headerEnd = Math.min(crlfEnd, lfEnd)
  } else if (crlfEnd !== -1) {
    headerEnd = crlfEnd
  } else if (lfEnd !== -1) {
    headerEnd = lfEnd
  }
  const headerBlock = headerEnd === -1 ? masked : masked.slice(0, headerEnd)
  const rawLines = headerBlock.split(/\r\n|\n/u)
  const firstLine = rawLines[0] ?? ''
  const firstLineNormalized = firstLine.split(REDACTED_SENTINEL).join('X')
  const hasStartLine = firstLine.length > 0 && HTTP_START_LINE_RE.test(firstLineNormalized)
  const requestLine =
    hasStartLine && HTTP_REQUEST_LINE_RE.test(firstLineNormalized) ? firstLine : null

  const headers: string[] = []
  for (let i = hasStartLine ? 1 : 0; i < rawLines.length; i++) {
    const line = rawLines[i] ?? ''
    if (line.length === 0) break
    if (/^[ \t]/u.test(line)) {
      if (headers.length > 0) {
        headers[headers.length - 1] += ' ' + line.trim()
      } else {
        headers.push(line)
      }
    } else {
      headers.push(line)
    }
  }
  return { requestLine, headers }
}

/**
 * Inspect a `RedactedTranscript` for unredacted credential headers (`Authorization`,
 * `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-Api-Key`, `Api-Key`, `X-Auth-Token`,
 * `X-Access-Token`), header-name partial redactions with unredacted values, obs-fold
 * continuations, in-band redaction sentinels, or exposed `Bearer`/`Basic` tokens in revealed chunks.
 */
export function hasUnredactedCredentials(transcript: RedactedTranscript): boolean {
  for (const chunk of transcript.chunks) {
    if (!chunk.redacted && chunk.text.includes(REDACTED_SENTINEL)) return true
  }
  for (const chunk of transcript.revealed) {
    if (chunk.text.includes(REDACTED_SENTINEL)) return true
    if (SENSITIVE_INLINE_TOKEN.test(chunk.text)) return true
  }

  const masked = transcript.chunks
    .map(c => (c.redacted ? REDACTED_SENTINEL : c.text))
    .join('')
  const { headers } = parseMaskedHttpHeaderBlock(masked)

  for (const line of headers) {
    const colonIdx = line.indexOf(':')
    if (colonIdx === -1) {
      const unredacted = line.split(REDACTED_SENTINEL).join('').trim()
      if (line.includes(REDACTED_SENTINEL) && unredacted.length > 0) {
        return true
      }
      continue
    }
    const rawName = line.slice(0, colonIdx)
    const rawValue = line.slice(colonIdx + 1)
    const unredactedValue = rawValue.split(REDACTED_SENTINEL).join('').trim()
    if (rawName.includes(REDACTED_SENTINEL)) {
      if (unredactedValue.length > 0) return true
      continue
    }
    const headerName = rawName.trim().toLowerCase()
    if (SENSITIVE_HEADER_NAMES.has(headerName) && unredactedValue.length > 0) {
      return true
    }
  }
  return false
}

/** Export a WebCrypto public key to SPKI base64, or return an existing SPKI base64 string. */
export async function exportHttpOriginPublicKeySpki(publicKey: CryptoKey | string): Promise<string> {
  if (typeof publicKey === 'string') return publicKey
  const spki = await globalThis.crypto.subtle.exportKey('spki', publicKey)
  return bytesToBase64(new Uint8Array(spki))
}

/** Compute the canonical 64-hex signer ID (`SHA-256(signingKey)`) for an origin proof signer. */
export async function computeHttpOriginSignerId(signingKey: string): Promise<string> {
  return sha256Hex(signingKey)
}

/** Canonical signed bytes of an `HttpOriginProofPayload`. */
export function httpOriginProofMessage(payload: HttpOriginProofPayload): Uint8Array<ArrayBuffer> {
  return encodeUtf8('chronolog/zktls-receipt/v1:' + canonicalJson(payload))
}

function webCryptoImportParams(
  algorithm: 'ecdsa-p256-sha256' | 'ed25519',
): EcKeyImportParams | AlgorithmIdentifier {
  if (algorithm === 'ecdsa-p256-sha256') return { name: 'ECDSA', namedCurve: 'P-256' }
  return { name: 'Ed25519' }
}

function webCryptoSignParams(
  algorithm: 'ecdsa-p256-sha256' | 'ed25519',
): EcdsaParams | AlgorithmIdentifier {
  if (algorithm === 'ecdsa-p256-sha256') return { name: 'ECDSA', hash: 'SHA-256' }
  return { name: 'Ed25519' }
}

async function verifyAttestationSignature(
  algorithm: HttpOriginSignatureAlgorithm,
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

function parseHttpsUrl(urlText: string): URL | null {
  try {
    const parsed = new URL(urlText)
    if (parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password) return null
    if (parsed.origin !== httpRequestOrigin(urlText)) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * Create a cryptographically signed `chronolog-zktls-receipt/v1` `HttpOriginProof`
 * using one or more real signers (WebCrypto ECDSA P-256, Ed25519, or ML-DSA-65).
 */
export async function signHttpOriginProof(
  input: HttpOriginProofInput,
  signers: readonly HttpOriginSigner[],
): Promise<HttpOriginProof> {
  if (input.format !== undefined && input.format !== ZKTLS_RECEIPT_FORMAT) {
    throw new Error('HTTP_ORIGIN_INVALID_FORMAT')
  }
  if (!isHttpOriginProofProvider(input.provider)) {
    throw new Error('HTTP_ORIGIN_INVALID_PROVIDER')
  }
  if (!isNonEmptyString(input.serverName)) {
    throw new Error('HTTP_ORIGIN_INVALID_SERVER_NAME')
  }
  if (input.serverCertSha256 !== undefined && !SHA256_HEX.test(input.serverCertSha256)) {
    throw new Error('HTTP_ORIGIN_INVALID_CERT_SHA256')
  }
  if (!SHA256_HEX.test(input.requestDigest)) {
    throw new Error('HTTP_ORIGIN_INVALID_REQUEST_DIGEST')
  }
  if (!isNonEmptyString(input.method)) {
    throw new Error('HTTP_ORIGIN_INVALID_METHOD')
  }
  if (!parseHttpsUrl(input.url)) {
    throw new Error('HTTP_ORIGIN_INVALID_URL')
  }
  if (!Number.isSafeInteger(input.status) || input.status < 100 || input.status > 599) {
    throw new Error('HTTP_ORIGIN_INVALID_STATUS')
  }
  if (!SHA256_HEX.test(input.responseSha256)) {
    throw new Error('HTTP_ORIGIN_INVALID_RESPONSE_SHA256')
  }
  if (!Number.isFinite(input.fetchedAtMs)) {
    throw new Error('HTTP_ORIGIN_INVALID_TIMESTAMP')
  }
  if (!Array.isArray(signers) || signers.length === 0) {
    throw new Error('HTTP_ORIGIN_NO_SIGNERS')
  }

  const payload: HttpOriginProofPayload = {
    format: ZKTLS_RECEIPT_FORMAT,
    provider: input.provider,
    serverName: input.serverName,
    ...(input.serverCertSha256 !== undefined ? { serverCertSha256: input.serverCertSha256 } : {}),
    requestDigest: input.requestDigest,
    method: input.method,
    url: input.url,
    status: input.status,
    responseSha256: input.responseSha256,
    fetchedAtMs: input.fetchedAtMs,
    ...(input.redactedRequest !== undefined ? { redactedRequest: input.redactedRequest } : {}),
  }

  const message = httpOriginProofMessage(payload)
  const attestations: HttpOriginAttestation[] = []

  for (const signer of signers) {
    let signingKey: string
    let signature: string

    if (signer.algorithm === 'ml-dsa-65') {
      const derivedHex = bytesToHex(signer.privateKey.publicKey())
      if (signer.publicKeyHex !== undefined && signer.publicKeyHex !== derivedHex) {
        throw new Error('HTTP_ORIGIN_SIGNER_KEY_MISMATCH')
      }
      signingKey = derivedHex
      const sigBytes = await signMLDSA65(signer.privateKey, message)
      signature = bytesToHex(sigBytes)
    } else {
      signingKey = await exportHttpOriginPublicKeySpki(signer.publicKey)
      if (!isNonEmptyString(signingKey)) throw new Error('HTTP_ORIGIN_INVALID_SIGNING_KEY')
      const sigBuffer = await globalThis.crypto.subtle.sign(
        webCryptoSignParams(signer.algorithm),
        signer.privateKey,
        message,
      )
      signature = bytesToBase64(new Uint8Array(sigBuffer))
    }

    const derivedId = await computeHttpOriginSignerId(signingKey)
    if (signer.signerId !== undefined && signer.signerId !== derivedId) {
      throw new Error('HTTP_ORIGIN_SIGNER_ID_MISMATCH')
    }

    attestations.push({
      signerId: derivedId,
      algorithm: signer.algorithm,
      signingKey,
      signature,
    })
  }

  return {
    ...payload,
    attestations,
  }
}

/**
 * Bind an `HttpOriginProof` to a `chronolog-http-response/v2` `HttpReceipt`, enforcing immediate
 * consistency across `requestDigest`, `status`, `sha256`, `origin`, and TLS SNI `serverName`.
 */
export function attachHttpOriginProof(
  httpReceipt: HttpReceipt,
  originProof: HttpOriginProof,
): VerifiableHttpReceipt {
  if (!httpReceipt || httpReceipt.format !== HTTP_RECEIPT_FORMAT) {
    throw new Error('HTTP_ORIGIN_INVALID_RECEIPT_FORMAT')
  }
  if (httpReceipt.error !== undefined) {
    throw new Error('HTTP_ORIGIN_ERROR_RECEIPT')
  }
  if (!originProof || originProof.format !== ZKTLS_RECEIPT_FORMAT) {
    throw new Error('HTTP_ORIGIN_INVALID_PROOF_FORMAT')
  }
  if (httpReceipt.requestDigest !== originProof.requestDigest) {
    throw new Error('HTTP_ORIGIN_REQUEST_DIGEST_MISMATCH')
  }
  if (httpReceipt.status !== originProof.status) {
    throw new Error('HTTP_ORIGIN_STATUS_MISMATCH')
  }
  if (httpReceipt.sha256 !== originProof.responseSha256) {
    throw new Error('HTTP_ORIGIN_RESPONSE_SHA256_MISMATCH')
  }
  const parsedUrl = parseHttpsUrl(originProof.url)
  if (!parsedUrl) {
    throw new Error('HTTP_ORIGIN_INVALID_URL')
  }
  const proofOrigin = httpRequestOrigin(originProof.url)
  if (!proofOrigin || httpReceipt.origin !== proofOrigin) {
    throw new Error('HTTP_ORIGIN_MISMATCH')
  }
  if (parsedUrl.hostname.toLowerCase() !== originProof.serverName.toLowerCase()) {
    throw new Error('HTTP_ORIGIN_SNI_MISMATCH')
  }

  return {
    receipt: httpReceipt,
    originProof,
  }
}

/**
 * Verify a `VerifiableHttpReceipt` (bound `HttpReceipt` + `HttpOriginProof`) against `policy`:
 * checks receipt/proof consistency, optional redacted transcript Merkle commitment & credential
 * hygiene, server name allowlist & certificate pinning, freshness, and distinct trusted
 * cryptographic signatures meeting quorum.
 */
export async function verifyHttpOriginReceipt(
  verifiableReceipt: VerifiableHttpReceipt,
  policy: HttpOriginTrustPolicy,
): Promise<HttpOriginVerificationResult> {
  const fail = (
    code: HttpOriginVerificationErrorCode,
    reason: string,
  ): HttpOriginVerificationResult => ({ ok: false, code, reason })

  if (!verifiableReceipt || typeof verifiableReceipt !== 'object' || Array.isArray(verifiableReceipt)) {
    return fail('HTTP_ORIGIN_INVALID_FORMAT', 'verifiable receipt must be an object')
  }
  const { receipt, originProof } = verifiableReceipt
  if (!receipt || typeof receipt !== 'object' || receipt.format !== HTTP_RECEIPT_FORMAT) {
    return fail('HTTP_ORIGIN_INVALID_FORMAT', `expected receipt format ${HTTP_RECEIPT_FORMAT}`)
  }
  if (receipt.error !== undefined) {
    return fail('HTTP_ORIGIN_INVALID_FIELD', `cannot verify origin proof on errored receipt: ${receipt.error}`)
  }
  if (!originProof || typeof originProof !== 'object' || originProof.format !== ZKTLS_RECEIPT_FORMAT) {
    return fail('HTTP_ORIGIN_INVALID_FORMAT', `expected originProof format ${ZKTLS_RECEIPT_FORMAT}`)
  }
  if (!isHttpOriginProofProvider(originProof.provider)) {
    return fail('HTTP_ORIGIN_INVALID_FIELD', `unsupported provider: ${String(originProof.provider)}`)
  }
  if (!isNonEmptyString(originProof.serverName)) {
    return fail('HTTP_ORIGIN_INVALID_FIELD', 'serverName must be a non-empty string')
  }
  if (originProof.serverCertSha256 !== undefined && !SHA256_HEX.test(originProof.serverCertSha256)) {
    return fail('HTTP_ORIGIN_INVALID_FIELD', 'serverCertSha256 must be a 64-char lowercase hex SHA-256 digest')
  }
  if (typeof originProof.requestDigest !== 'string' || !SHA256_HEX.test(originProof.requestDigest)) {
    return fail('HTTP_ORIGIN_INVALID_FIELD', 'originProof.requestDigest must be 64 lowercase hex')
  }
  if (!isNonEmptyString(originProof.method)) {
    return fail('HTTP_ORIGIN_INVALID_FIELD', 'originProof.method must be non-empty')
  }
  if (!Number.isSafeInteger(originProof.status) || originProof.status < 100 || originProof.status > 599) {
    return fail('HTTP_ORIGIN_INVALID_FIELD', 'originProof.status must be a valid HTTP status code')
  }
  if (typeof originProof.responseSha256 !== 'string' || !SHA256_HEX.test(originProof.responseSha256)) {
    return fail('HTTP_ORIGIN_INVALID_FIELD', 'originProof.responseSha256 must be 64 lowercase hex')
  }
  if (typeof originProof.fetchedAtMs !== 'number' || !Number.isFinite(originProof.fetchedAtMs)) {
    return fail('HTTP_ORIGIN_INVALID_FIELD', 'originProof.fetchedAtMs must be a finite number')
  }
  if (!Array.isArray(originProof.attestations)) {
    return fail('HTTP_ORIGIN_INVALID_FIELD', 'originProof.attestations must be an array')
  }

  // 1. Provider allowlist
  if (policy.allowedProviders && !policy.allowedProviders.includes(originProof.provider)) {
    return fail('HTTP_PROVIDER_NOT_ALLOWED', `provider ${originProof.provider} is not allowed by policy`)
  }

  // 2. Receipt <-> OriginProof consistency
  if (receipt.requestDigest !== originProof.requestDigest) {
    return fail('HTTP_REQUEST_DIGEST_MISMATCH', 'receipt.requestDigest does not match originProof.requestDigest')
  }
  if (receipt.status !== originProof.status) {
    return fail('HTTP_STATUS_MISMATCH', `receipt.status (${String(receipt.status)}) != originProof.status (${originProof.status})`)
  }
  if (receipt.sha256 !== originProof.responseSha256) {
    return fail('HTTP_RESPONSE_SHA256_MISMATCH', 'receipt.sha256 does not match originProof.responseSha256')
  }
  if (receipt.base64 !== undefined) {
    if (typeof receipt.base64 !== 'string') {
      return fail('HTTP_RESPONSE_SHA256_MISMATCH', 'receipt.base64 must be a string')
    }
    let bodyBytes: Uint8Array
    try {
      bodyBytes = base64ToBytes(receipt.base64)
    } catch {
      return fail('HTTP_RESPONSE_SHA256_MISMATCH', 'receipt.base64 is not valid base64')
    }
    if ((await sha256Hex(bodyBytes)) !== receipt.sha256) {
      return fail('HTTP_RESPONSE_SHA256_MISMATCH', 'SHA-256 of receipt.base64 does not match receipt.sha256')
    }
  }

  const parsedUrl = parseHttpsUrl(originProof.url)
  if (!parsedUrl) {
    return fail('HTTP_ORIGIN_INVALID_FIELD', 'originProof.url must be a valid https URL')
  }
  const derivedOrigin = httpRequestOrigin(originProof.url)
  if (!derivedOrigin || receipt.origin !== derivedOrigin) {
    return fail('HTTP_ORIGIN_MISMATCH', `receipt.origin (${String(receipt.origin)}) != proof URL origin (${String(derivedOrigin)})`)
  }
  if (parsedUrl.hostname.toLowerCase() !== originProof.serverName.toLowerCase()) {
    return fail(
      'HTTP_SNI_MISMATCH',
      `URL hostname ${parsedUrl.hostname} does not match TLS SNI serverName ${originProof.serverName}`,
    )
  }

  // 3. Server name allowlist & optional certificate pin
  const normalizedServer = originProof.serverName.toLowerCase()
  if (policy.allowedServerNames !== undefined) {
    const allowed = toLowerSet(policy.allowedServerNames)
    if (!allowed.has(normalizedServer)) {
      return fail('HTTP_SERVER_NAME_NOT_ALLOWED', `serverName ${originProof.serverName} is not allowed by policy`)
    }
  }
  if (policy.pinnedCertSha256 !== undefined) {
    const pinMap = new Map<string, string>()
    for (const [host, digest] of Object.entries(policy.pinnedCertSha256)) {
      pinMap.set(host.toLowerCase(), digest)
    }
    const pinned = pinMap.get(normalizedServer)
    if (pinned !== undefined) {
      if (!originProof.serverCertSha256 || originProof.serverCertSha256.toLowerCase() !== pinned.toLowerCase()) {
        return fail('HTTP_CERT_PIN_MISMATCH', `certificate digest does not match pinned SHA-256 for ${originProof.serverName}`)
      }
    }
  }

  // 4. Freshness window
  if (policy.maxAgeMs !== undefined && policy.nowMs === undefined) {
    return fail('HTTP_ORIGIN_NOW_REQUIRED', 'policy.nowMs is required when policy.maxAgeMs is set')
  }
  if (policy.nowMs !== undefined && policy.maxAgeMs !== undefined) {
    const skew = policy.maxClockSkewMs ?? 0
    if (!Number.isFinite(policy.nowMs) || !Number.isFinite(policy.maxAgeMs) || policy.maxAgeMs < 0 || !Number.isFinite(skew) || skew < 0) {
      return fail('HTTP_ORIGIN_INVALID_FIELD', 'invalid policy freshness bounds')
    }
    if (originProof.fetchedAtMs > policy.nowMs + skew) {
      return fail('HTTP_PROOF_IN_FUTURE', `originProof.fetchedAtMs ${originProof.fetchedAtMs} exceeds nowMs ${policy.nowMs}`)
    }
    if (policy.nowMs - originProof.fetchedAtMs > policy.maxAgeMs) {
      return fail('HTTP_PROOF_EXPIRED', `originProof age exceeds maxAgeMs ${policy.maxAgeMs}`)
    }
  }

  // 5. Redacted transcript verification & credential redaction check
  if (policy.requireRedactedAuth && originProof.redactedRequest === undefined) {
    return fail('HTTP_ORIGIN_REDACTED_REQUEST_REQUIRED', 'policy requires redactedRequest when requireRedactedAuth is true')
  }
  if (originProof.redactedRequest !== undefined) {
    const transcriptVerdict = await verifyRedactedTranscript(originProof.redactedRequest)
    if (!transcriptVerdict.ok) {
      return fail('HTTP_REDACTED_TRANSCRIPT_INVALID', `${transcriptVerdict.code}: ${transcriptVerdict.reason}`)
    }
    if (policy.requireRedactedAuth && hasUnredactedCredentials(originProof.redactedRequest)) {
      return fail('HTTP_UNREDACTED_CREDENTIAL', 'unredacted credential header detected in redactedRequest.revealed')
    }
    const maskedReq = originProof.redactedRequest.chunks
      .map(c => (c.redacted ? REDACTED_SENTINEL : c.text))
      .join('')
    const parsedReq = parseMaskedHttpHeaderBlock(maskedReq)
    if (parsedReq.requestLine !== null && !parsedReq.requestLine.startsWith(`${originProof.method} `)) {
      return fail(
        'HTTP_REDACTED_TRANSCRIPT_INVALID',
        `redactedRequest request line does not start with method ${originProof.method}`,
      )
    }
    for (const line of parsedReq.headers) {
      const colonIdx = line.indexOf(':')
      if (colonIdx === -1) continue
      const headerName = line.slice(0, colonIdx).trim().toLowerCase()
      if (headerName !== 'host') continue
      const hostValue = line.slice(colonIdx + 1).trim()
      if (hostValue.includes(REDACTED_SENTINEL)) continue
      if (hostValue.length === 0 || /[\s/@?#]/u.test(hostValue)) {
        return fail('HTTP_REDACTED_TRANSCRIPT_INVALID', 'malformed Host header in redactedRequest')
      }
      let hostUrl: URL
      try {
        hostUrl = new URL(`https://${hostValue}`)
      } catch {
        return fail('HTTP_REDACTED_TRANSCRIPT_INVALID', 'malformed Host header in redactedRequest')
      }
      if (hostUrl.pathname !== '/' || hostUrl.hostname.toLowerCase() !== normalizedServer) {
        return fail(
          'HTTP_REDACTED_TRANSCRIPT_INVALID',
          `redactedRequest Host header ${hostValue} does not match serverName ${originProof.serverName}`,
        )
      }
    }
  }

  // 6. Distinct trusted cryptographic signatures meeting quorum
  let trustedSigners: Set<string>
  let requiredQuorum: number
  if (originProof.provider === 'tlsnotary') {
    trustedSigners = toStringSet(policy.trustedNotaries)
    requiredQuorum = 1
  } else if (originProof.provider === 'reclaim-witness') {
    trustedSigners = toStringSet(policy.trustedWitnesses)
    requiredQuorum = policy.witnessQuorum ?? 1
    if (!Number.isSafeInteger(requiredQuorum) || requiredQuorum < 1) {
      return fail('HTTP_ORIGIN_INVALID_FIELD', 'policy.witnessQuorum must be a positive safe integer')
    }
  } else {
    trustedSigners = toStringSet(policy.trustedOriginSigners)
    requiredQuorum = 1
  }

  const { attestations, ...payload } = originProof
  const message = httpOriginProofMessage(payload)
  const validTrustedSigners = new Set<string>()

  for (let i = 0; i < attestations.length; i++) {
    const att = attestations[i]
    if (!att || typeof att !== 'object' || Array.isArray(att)) {
      return fail('HTTP_ORIGIN_INVALID_FIELD', `attestation[${i}] must be an object`)
    }
    if (!isHttpOriginSignatureAlgorithm(att.algorithm)) {
      return fail('HTTP_ORIGIN_INVALID_FIELD', `attestation[${i}] unsupported algorithm: ${String(att.algorithm)}`)
    }
    if (!isNonEmptyString(att.signingKey) || !isNonEmptyString(att.signature)) {
      return fail('HTTP_ORIGIN_INVALID_FIELD', `attestation[${i}] missing signingKey or signature`)
    }
    if (typeof att.signerId !== 'string' || !SHA256_HEX.test(att.signerId)) {
      return fail('HTTP_SIGNER_ID_MISMATCH', `attestation[${i}] signerId must be 64 lowercase hex`)
    }

    if (!trustedSigners.has(att.signerId)) {
      continue
    }

    const derivedId = await computeHttpOriginSignerId(att.signingKey)
    if (derivedId !== att.signerId) {
      return fail('HTTP_SIGNER_ID_MISMATCH', `attestation[${i}] signerId does not match SHA-256 of signingKey`)
    }

    const sigOk = await verifyAttestationSignature(att.algorithm, att.signingKey, message, att.signature)
    if (!sigOk) {
      return fail('HTTP_SIGNATURE_INVALID', `attestation[${i}] has invalid ${att.algorithm} signature`)
    }

    validTrustedSigners.add(att.signerId)
  }

  if (validTrustedSigners.size < requiredQuorum) {
    return fail(
      'HTTP_QUORUM_NOT_MET',
      `need ${requiredQuorum} distinct trusted signer(s) for ${originProof.provider}, got ${validTrustedSigners.size}`,
    )
  }

  return {
    ok: true,
    provider: originProof.provider,
    serverName: originProof.serverName,
    signers: [...validTrustedSigners],
    responseSha256: originProof.responseSha256,
  }
}
