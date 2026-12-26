// SPDX-License-Identifier: MIT
// Browser-safe cryptographic proof primitives for Chronolog OS and `chronolog-ledger`:
// 1. Canonical binary SHA-256 Merkle state inclusion & batch read-set verification (`chronolog-merkle-state/v1`)
// 2. Post-quantum ML-DSA-65 threshold quorum attestation certificates (`chronolog-quorum-cert/v1`)
// 3. Real in-browser Plonky3 BLAKE3 STARK anonymous execution authorization (`chronolog-zk-seat-exec/v1`)
// 4. Verifiable double-entry ledger state transitions with Merkle frame preservation (`chronolog-ledger-transition/v1`)

import {
  isSignatureHex,
  isSigningPublicKeyHex,
  signMLDSA65,
  verifyMLDSA65,
  type SigningPrivateKey,
} from '@chronolog/peer-session/signing'
import {
  extractSeatsListWitness,
  facetPurposeHash,
  facetScopeHash,
  loadZkSeat,
  markToUuid,
  MINUTE,
  NO_END,
  NOT_ASKED,
  proveSeat,
  seatsMerkleSummary,
  verifySeatProof,
  type FacetPurposeFields,
  type ProveSeatInput,
  type SeatsListWitness,
  type ZkSeatProofBundle,
  type ZkSeatRuntime,
} from '@chronolog/peer-session/zk-seat'
import { canonicalJson, sha256Hex } from './internal/util.ts'
import { principalOf } from './principal.ts'

export {
  extractSeatsListWitness,
  facetPurposeHash,
  facetScopeHash,
  loadZkSeat,
  markToUuid,
  MINUTE,
  NO_END,
  NOT_ASKED,
  proveSeat,
  seatsMerkleSummary,
  verifySeatProof,
  type FacetPurposeFields,
  type ProveSeatInput,
  type SeatsListWitness,
  type ZkSeatProofBundle,
  type ZkSeatRuntime,
}

const HEX_LOWER_64 = /^[0-9a-f]{64}$/u
const HEX_EVEN = /^(?:[0-9a-f]{2})+$/iu
const KEY_OR_ID_HEX = /^(?:[0-9a-f]{64}|[0-9a-f]{3904})$/u
const DECIMAL_INT = /^(?:0|-?[1-9][0-9]*)$/u

const STATE_EMPTY_DOMAIN = 'chronolog/state-empty/v1'
const STATE_LEAF_DOMAIN = 'chronolog/state-leaf/v1:'
const STATE_NODE_DOMAIN = 'chronolog/state-node/v1:'
const QUORUM_SIGN_DOMAIN = 'chronolog/quorum/v1:'
const LEDGER_COMMIT_DOMAIN = 'chronolog/ledger-transition/v1:'

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

function hexToBytes(hex: string): Uint8Array {
  if (!HEX_EVEN.test(hex)) throw new Error('CIRCUIT_HEX_INVALID')
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function randomHex32(): string {
  const bytes = new Uint8Array(32)
  globalThis.crypto.getRandomValues(bytes)
  return bytesToHex(bytes)
}

function compareUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function parseMinorUnits(value: bigint | string, errorCode = 'LEDGER_AMOUNT_INVALID'): bigint {
  if (typeof value === 'bigint') return value
  if (typeof value === 'string' && DECIMAL_INT.test(value)) return BigInt(value)
  throw new Error(errorCode)
}

// ---------------------------------------------------------------------------
// 1. Merkle State Inclusion & Read-Set Verification (`chronolog-merkle-state/v1`)
// ---------------------------------------------------------------------------

export const MERKLE_STATE_FORMAT = 'chronolog-merkle-state/v1' as const

export interface StateMerkleSibling {
  readonly position: 'left' | 'right'
  readonly hash: string
}

export interface StateMerkleProof {
  readonly format: typeof MERKLE_STATE_FORMAT
  readonly key: string
  readonly index: number
  readonly count: number
  readonly leafHash: string
  readonly siblings: readonly StateMerkleSibling[]
}

export interface StateMerkleTree {
  readonly format: typeof MERKLE_STATE_FORMAT
  readonly root: string
  readonly count: number
  readonly entries: Readonly<Record<string, unknown>>
  prove(key: string): StateMerkleProof | null
}

export interface StateReadWitness {
  readonly key: string
  readonly value: unknown
  readonly proof: StateMerkleProof
}

export interface ReadSetVerificationResult {
  readonly ok: boolean
  readonly verifiedCount: number
  readonly failedKey?: string
}

/** Canonical empty state Merkle root (`SHA-256('chronolog/state-empty/v1')`). */
export function emptyStateMerkleRoot(): Promise<string> {
  return sha256Hex(STATE_EMPTY_DOMAIN)
}

/** Domain-separated SHA-256 leaf digest for a `(key, value)` state entry. */
export function hashStateLeaf(key: string, value: unknown): Promise<string> {
  const encodedValue = value === undefined ? 'null' : canonicalJson(value)
  return sha256Hex(`${STATE_LEAF_DOMAIN}${JSON.stringify(key)}:${encodedValue}`)
}

/** Domain-separated SHA-256 internal node digest for two 64-hex children. */
export function hashStateNode(leftHex: string, rightHex: string): Promise<string> {
  return sha256Hex(`${STATE_NODE_DOMAIN}${leftHex}:${rightHex}`)
}

/**
 * Build a deterministic binary SHA-256 Merkle tree over `entries`.
 * Keys are sorted in canonical UTF-16 order; unpaired rightmost nodes at odd levels are promoted
 * without duplication (preventing duplicate-leaf second-preimage ambiguity).
 */
export async function buildStateMerkleTree(
  entries: Readonly<Record<string, unknown>>,
): Promise<StateMerkleTree> {
  const keys = Object.keys(entries)
    .filter(k => entries[k] !== undefined)
    .sort(compareUtf16)

  const canonicalEntries: Record<string, unknown> = {}
  for (const key of keys) {
    canonicalEntries[key] = entries[key]
  }
  Object.freeze(canonicalEntries)

  if (keys.length === 0) {
    const root = await emptyStateMerkleRoot()
    return {
      format: MERKLE_STATE_FORMAT,
      root,
      count: 0,
      entries: canonicalEntries,
      prove: () => null,
    }
  }

  const leaves = await Promise.all(keys.map(key => hashStateLeaf(key, canonicalEntries[key])))
  const levels: string[][] = [leaves]

  let current = leaves
  while (current.length > 1) {
    const next: string[] = []
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i]
      if (left === undefined) break
      const right = current[i + 1]
      if (right === undefined) {
        next.push(left)
      } else {
        next.push(await hashStateNode(left, right))
      }
    }
    levels.push(next)
    current = next
  }

  const root = current[0]
  if (root === undefined) {
    throw new Error('MERKLE_TREE_EMPTY_ROOT')
  }

  const keyIndex = new Map<string, number>()
  keys.forEach((key, idx) => keyIndex.set(key, idx))

  const prove = (key: string): StateMerkleProof | null => {
    const leafIdx = keyIndex.get(key)
    if (leafIdx === undefined) return null
    const leafHash = leaves[leafIdx]
    if (leafHash === undefined) return null

    const siblings: StateMerkleSibling[] = []
    let idx = leafIdx
    for (let lvl = 0; lvl < levels.length - 1; lvl++) {
      const level = levels[lvl]
      if (level === undefined) break
      const isLastOdd = level.length % 2 === 1 && idx === level.length - 1
      if (!isLastOdd) {
        const isRightChild = idx % 2 === 1
        const siblingIdx = isRightChild ? idx - 1 : idx + 1
        const siblingHash = level[siblingIdx]
        if (siblingHash !== undefined) {
          siblings.push({
            position: isRightChild ? 'left' : 'right',
            hash: siblingHash,
          })
        }
      }
      idx = Math.floor(idx / 2)
    }

    return {
      format: MERKLE_STATE_FORMAT,
      key,
      index: leafIdx,
      count: keys.length,
      leafHash,
      siblings,
    }
  }

  return {
    format: MERKLE_STATE_FORMAT,
    root,
    count: keys.length,
    entries: canonicalEntries,
    prove,
  }
}

/** Verify a single O(log N) Merkle state inclusion proof against `root`. */
export async function verifyStateInclusionProof(
  root: string,
  key: string,
  value: unknown,
  proof: StateMerkleProof,
): Promise<boolean> {
  if (!HEX_LOWER_64.test(root)) return false
  if (!proof || typeof proof !== 'object') return false
  if (proof.format !== MERKLE_STATE_FORMAT) return false
  if (proof.key !== key) return false
  if (!Number.isSafeInteger(proof.index) || proof.index < 0) return false
  if (!Number.isSafeInteger(proof.count) || proof.count <= proof.index) return false
  if (!HEX_LOWER_64.test(proof.leafHash)) return false
  if (!Array.isArray(proof.siblings)) return false

  const expectedLeaf = await hashStateLeaf(key, value)
  if (expectedLeaf !== proof.leafHash) return false

  // Verify the proof path shape matches the canonical tree shape for (index, count).
  let current = expectedLeaf
  let levelSize = proof.count
  let idx = proof.index
  let siblingCursor = 0

  while (levelSize > 1) {
    const isLastOdd = levelSize % 2 === 1 && idx === levelSize - 1
    if (!isLastOdd) {
      const step = proof.siblings[siblingCursor]
      siblingCursor += 1
      if (!step || !HEX_LOWER_64.test(step.hash)) return false
      const expectedPos: 'left' | 'right' = idx % 2 === 1 ? 'left' : 'right'
      if (step.position !== expectedPos) return false
      current = expectedPos === 'left'
        ? await hashStateNode(step.hash, current)
        : await hashStateNode(current, step.hash)
    }
    levelSize = Math.ceil(levelSize / 2)
    idx = Math.floor(idx / 2)
  }

  if (siblingCursor !== proof.siblings.length) return false
  return current === root
}

/**
 * Batch-verify every read observed by an OS job or ledger derivation against an authoritative
 * Merkle `stateRoot`.
 */
export async function verifyReadSetAgainstStateRoot(
  stateRoot: string,
  reads: readonly StateReadWitness[],
): Promise<ReadSetVerificationResult> {
  if (!HEX_LOWER_64.test(stateRoot)) {
    const first = reads[0]
    return first ? { ok: false, verifiedCount: 0, failedKey: first.key } : { ok: false, verifiedCount: 0 }
  }
  let verifiedCount = 0
  for (const read of reads) {
    const valid = await verifyStateInclusionProof(stateRoot, read.key, read.value, read.proof)
    if (!valid) {
      return { ok: false, verifiedCount, failedKey: read.key }
    }
    verifiedCount += 1
  }
  return { ok: true, verifiedCount }
}

// ---------------------------------------------------------------------------
// 2. ML-DSA-65 Quorum Attestation Certificates (`chronolog-quorum-cert/v1`)
// ---------------------------------------------------------------------------

export const QUORUM_CERT_FORMAT = 'chronolog-quorum-cert/v1' as const

export interface QuorumSigner {
  readonly publicKeyHex: string
  readonly privateKey: SigningPrivateKey
}

export interface QuorumSignatureEntry {
  readonly principalId: string
  readonly publicKeyHex: string
  readonly signatureHex: string
}

export interface QuorumCertificate {
  readonly format: typeof QUORUM_CERT_FORMAT
  readonly domain: string
  readonly statement: unknown
  readonly statementDigest: string
  readonly signatures: readonly QuorumSignatureEntry[]
}

export interface CreateQuorumCertificateInput {
  readonly domain: string
  readonly statement: unknown
  readonly signers: readonly QuorumSigner[]
}

export interface VerifyQuorumCertificateOptions {
  readonly expectedDomain?: string
  readonly expectedStatement?: unknown
  readonly trustedPrincipals: Iterable<string>
  readonly threshold: number
}

export interface QuorumVerificationResult {
  readonly ok: boolean
  readonly reason: string | null
  readonly validSigners: readonly string[]
  readonly invalidSigners: readonly string[]
  readonly statementDigest: string | null
}

/** Canonical signed byte payload for an ML-DSA-65 quorum attestation certificate. */
export function quorumMessage(domain: string, statement: unknown): Uint8Array {
  const encodedStatement = statement === undefined ? 'null' : canonicalJson(statement)
  return new TextEncoder().encode(`${QUORUM_SIGN_DOMAIN}${domain}:${encodedStatement}`)
}

/** SHA-256 digest (64 lowercase hex) of `quorumMessage(domain, statement)`. */
export function quorumStatementDigest(domain: string, statement: unknown): Promise<string> {
  return sha256Hex(quorumMessage(domain, statement))
}

/**
 * Create a post-quantum ML-DSA-65 threshold quorum attestation certificate over `(domain, statement)`.
 * Signers are deduplicated by principal ID.
 */
export async function createQuorumCertificate({
  domain,
  statement,
  signers,
}: CreateQuorumCertificateInput): Promise<QuorumCertificate> {
  if (typeof domain !== 'string' || domain.length === 0 || domain.includes('\0')) {
    throw new Error('QUORUM_DOMAIN_INVALID')
  }
  const message = quorumMessage(domain, statement)
  const statementDigest = await sha256Hex(message)
  const seen = new Set<string>()
  const signatures: QuorumSignatureEntry[] = []

  for (const signer of signers) {
    if (!isSigningPublicKeyHex(signer.publicKeyHex)) {
      throw new Error('QUORUM_PUBLIC_KEY_INVALID')
    }
    const principalId = principalOf(signer.publicKeyHex)
    if (seen.has(principalId)) continue
    seen.add(principalId)
    const sigBytes = await signMLDSA65(signer.privateKey, message)
    signatures.push({
      principalId,
      publicKeyHex: signer.publicKeyHex,
      signatureHex: bytesToHex(sigBytes),
    })
  }

  return {
    format: QUORUM_CERT_FORMAT,
    domain,
    statement,
    statementDigest,
    signatures,
  }
}

/**
 * Verify an ML-DSA-65 quorum attestation certificate:
 * - checks format, domain, statement digest, and optional `expectedStatement`
 * - normalizes `trustedPrincipals` (64-hex principal IDs or full 3904-hex ML-DSA-65 public keys)
 * - ignores untrusted signers
 * - rejects duplicate signers and verifies every trusted signature via `verifyMLDSA65`
 * - enforces `validSigners.length >= threshold`
 */
export async function verifyQuorumCertificate(
  cert: QuorumCertificate,
  {
    expectedDomain,
    expectedStatement,
    trustedPrincipals,
    threshold,
  }: VerifyQuorumCertificateOptions,
): Promise<QuorumVerificationResult> {
  if (!Number.isSafeInteger(threshold) || threshold < 1) {
    throw new Error('QUORUM_THRESHOLD_INVALID')
  }
  const fail = (
    reason: string,
    validSigners: readonly string[] = [],
    invalidSigners: readonly string[] = [],
    statementDigest: string | null = null,
  ): QuorumVerificationResult => ({
    ok: false,
    reason,
    validSigners,
    invalidSigners,
    statementDigest,
  })

  if (!cert || typeof cert !== 'object' || cert.format !== QUORUM_CERT_FORMAT) {
    return fail('format-invalid')
  }
  if (typeof cert.domain !== 'string' || cert.domain.length === 0) {
    return fail('domain-invalid')
  }
  if (!Array.isArray(cert.signatures)) {
    return fail('signatures-invalid')
  }
  if (expectedDomain !== undefined && cert.domain !== expectedDomain) {
    return fail('domain-mismatch')
  }

  const message = quorumMessage(cert.domain, cert.statement)
  const computedDigest = await sha256Hex(message)
  if (cert.statementDigest !== computedDigest) {
    return fail('statement-digest-mismatch', [], [], computedDigest)
  }

  if (expectedStatement !== undefined) {
    const expectedDigest = await quorumStatementDigest(cert.domain, expectedStatement)
    if (expectedDigest !== computedDigest) {
      return fail('statement-mismatch', [], [], computedDigest)
    }
  }

  const trustedSet = new Set<string>()
  for (const entry of trustedPrincipals) {
    if (!KEY_OR_ID_HEX.test(entry)) {
      throw new Error('QUORUM_TRUSTED_PRINCIPAL_INVALID')
    }
    trustedSet.add(principalOf(entry))
  }

  const seenPrincipals = new Set<string>()
  const validSigners: string[] = []
  const invalidSigners: string[] = []

  for (const entry of cert.signatures) {
    if (!entry || typeof entry !== 'object' || !isSigningPublicKeyHex(entry.publicKeyHex)) {
      invalidSigners.push(typeof entry?.principalId === 'string' ? entry.principalId : 'malformed')
      continue
    }
    const derivedPrincipal = principalOf(entry.publicKeyHex)
    if (!trustedSet.has(derivedPrincipal)) {
      // Untrusted co-signers are ignored without poisoning an otherwise valid quorum.
      continue
    }
    if (seenPrincipals.has(derivedPrincipal)) {
      return fail('duplicate-signer', validSigners, [...invalidSigners, derivedPrincipal], computedDigest)
    }
    seenPrincipals.add(derivedPrincipal)

    if (entry.principalId !== derivedPrincipal || !isSignatureHex(entry.signatureHex)) {
      invalidSigners.push(derivedPrincipal)
      continue
    }

    const ok = await verifyMLDSA65(
      hexToBytes(entry.publicKeyHex),
      message,
      hexToBytes(entry.signatureHex),
    )
    if (ok) {
      validSigners.push(derivedPrincipal)
    } else {
      invalidSigners.push(derivedPrincipal)
    }
  }

  if (validSigners.length < threshold) {
    return fail('threshold-not-met', validSigners, invalidSigners, computedDigest)
  }

  return {
    ok: true,
    reason: null,
    validSigners,
    invalidSigners,
    statementDigest: computedDigest,
  }
}

// ---------------------------------------------------------------------------
// 3. Plonky3 BLAKE3 STARK Anonymous Execution Authorization (`zk-seat` bridge)
// ---------------------------------------------------------------------------

export const ANON_EXEC_AUTH_FORMAT = 'chronolog-zk-seat-exec/v1' as const

export type AnonymousExecutionAction = 'vote' | 'allowance' | 'sign_in'

export interface AnonymousExecutionPurpose {
  readonly action: AnonymousExecutionAction
  readonly rollLogId: string
  readonly place: string
  readonly facetSlot: number
  readonly devicePublicKeyHash: string
  readonly capsHash: string
  readonly seasonEndMs: number
  /** Execution commitment bound into Fiat-Shamir (e.g. `drvHash`, `envRoot`, or `preStateRoot`). */
  readonly challengeNonce: string
  readonly targetDeviceKeyHash?: string
}

export interface ProveAnonymousExecutionRightInput {
  readonly mode: 'changing' | 'lasting'
  readonly seat: number
  readonly unnamed: ProveSeatInput['unnamed']
  readonly listWitness: SeatsListWitness
  readonly changingSecret: Uint8Array
  readonly lastingSecret: Uint8Array
  readonly cohortsMask: bigint
  readonly validAtMinute: number
  readonly secretBeforeMinute?: number
  readonly memberSinceMaxMinute?: number
  readonly purpose: AnonymousExecutionPurpose
  readonly runtime?: ZkSeatRuntime
}

export interface AnonymousExecutionProof {
  readonly format: typeof ANON_EXEC_AUTH_FORMAT
  readonly mode: 'changing' | 'lasting'
  readonly depth: number
  readonly seatsRootHex: string
  readonly markHex: string
  readonly pseudonymUuid: string
  readonly scopeHex: string
  readonly purposeHex: string
  readonly cohortsMask: string
  readonly validAtMinute: number
  readonly secretBeforeMinute: number
  readonly memberSinceMaxMinute: number
  readonly purposeFields: AnonymousExecutionPurpose
  readonly proofHex: string
}

export interface VerifyAnonymousExecutionRightExpected {
  readonly seatsRoot: Uint8Array | string
  readonly depth: number
  readonly mode?: 'changing' | 'lasting'
  readonly cohortsMask: bigint
  readonly validAtMinute: number
  readonly secretBeforeMinute?: number
  readonly memberSinceMaxMinute?: number
  readonly purpose: AnonymousExecutionPurpose
  readonly runtime?: ZkSeatRuntime
}

export interface AnonymousExecutionVerificationResult {
  readonly ok: boolean
  readonly reason: string | null
  readonly markHex: string | null
  readonly pseudonymUuid: string | null
  readonly scopeHex: string | null
  readonly purposeHex: string | null
}

function toFacetPurposeFields(purpose: AnonymousExecutionPurpose): FacetPurposeFields {
  return {
    action: purpose.action,
    place: purpose.place,
    facetSlot: purpose.facetSlot,
    devicePublicKeyHash: purpose.devicePublicKeyHash,
    capsHash: purpose.capsHash,
    seasonEndMs: purpose.seasonEndMs,
    challengeNonce: purpose.challengeNonce,
    ...(purpose.targetDeviceKeyHash !== undefined ? { targetDeviceKeyHash: purpose.targetDeviceKeyHash } : {}),
  }
}

/**
 * Generate a real browser-native Plonky3 BLAKE3 STARK proof binding a Chronolog authority seat to
 * an OS / ledger execution purpose (`drvHash`, `envRoot`, or state commitment via `challengeNonce`)
 * without disclosing which seat the prover holds.
 */
export async function proveAnonymousExecutionRight(
  input: ProveAnonymousExecutionRightInput,
): Promise<AnonymousExecutionProof> {
  if (typeof input.purpose.challengeNonce !== 'string' || input.purpose.challengeNonce.length === 0) {
    throw new Error('ANON_EXEC_CHALLENGE_NONCE_REQUIRED')
  }
  const scope = facetScopeHash(input.purpose.rollLogId, input.purpose.place, input.purpose.facetSlot)
  const purposeHash = facetPurposeHash(toFacetPurposeFields(input.purpose))
  const bundle: ZkSeatProofBundle = await proveSeat(
    {
      mode: input.mode,
      seat: input.seat,
      unnamed: input.unnamed,
      listWitness: input.listWitness,
      changingSecret: input.changingSecret,
      lastingSecret: input.lastingSecret,
      scope,
      cohortsMask: input.cohortsMask,
      validAtMinute: input.validAtMinute,
      ...(input.secretBeforeMinute !== undefined ? { secretBeforeMinute: input.secretBeforeMinute } : {}),
      ...(input.memberSinceMaxMinute !== undefined ? { memberSinceMaxMinute: input.memberSinceMaxMinute } : {}),
      purpose: purposeHash,
    },
    input.runtime,
  )

  return {
    format: ANON_EXEC_AUTH_FORMAT,
    mode: bundle.mode,
    depth: bundle.depth,
    seatsRootHex: bytesToHex(bundle.seatsRoot),
    markHex: bytesToHex(bundle.mark),
    pseudonymUuid: markToUuid(bundle.mark),
    scopeHex: bytesToHex(bundle.scope),
    purposeHex: bytesToHex(bundle.purpose),
    cohortsMask: bundle.cohortsMask.toString(10),
    validAtMinute: bundle.validAtMinute,
    secretBeforeMinute: bundle.secretBeforeMinute,
    memberSinceMaxMinute: bundle.memberSinceMaxMinute,
    purposeFields: { ...input.purpose },
    proofHex: bytesToHex(bundle.proof),
  }
}

/**
 * Verify a browser-native Plonky3 BLAKE3 STARK anonymous execution authorization proof against a
 * checker-constructed statement (`seatsRoot`, `depth`, `cohortsMask`, `validAtMinute`, and
 * `purpose` including `challengeNonce`).
 */
export async function verifyAnonymousExecutionRight(
  proof: AnonymousExecutionProof,
  expected: VerifyAnonymousExecutionRightExpected,
): Promise<AnonymousExecutionVerificationResult> {
  const fail = (
    reason: string,
    meta: Partial<Pick<AnonymousExecutionVerificationResult, 'markHex' | 'pseudonymUuid' | 'scopeHex' | 'purposeHex'>> = {},
  ): AnonymousExecutionVerificationResult => ({
    ok: false,
    reason,
    markHex: meta.markHex ?? null,
    pseudonymUuid: meta.pseudonymUuid ?? null,
    scopeHex: meta.scopeHex ?? null,
    purposeHex: meta.purposeHex ?? null,
  })

  if (!proof || typeof proof !== 'object' || proof.format !== ANON_EXEC_AUTH_FORMAT) {
    return fail('format-invalid')
  }
  if (proof.mode !== 'changing' && proof.mode !== 'lasting') {
    return fail('mode-invalid')
  }
  if (expected.mode !== undefined && proof.mode !== expected.mode) {
    return fail('mode-mismatch')
  }
  if (!HEX_LOWER_64.test(proof.markHex) || !HEX_LOWER_64.test(proof.seatsRootHex)) {
    return fail('hex-invalid')
  }
  if (!HEX_EVEN.test(proof.proofHex)) {
    return fail('proof-hex-invalid')
  }

  let expectedSeatsRootBytes: Uint8Array
  try {
    expectedSeatsRootBytes = typeof expected.seatsRoot === 'string'
      ? hexToBytes(expected.seatsRoot)
      : expected.seatsRoot
  } catch {
    return fail('expected-seats-root-invalid')
  }
  if (expectedSeatsRootBytes.length !== 32) {
    return fail('expected-seats-root-invalid')
  }

  const markBytes = hexToBytes(proof.markHex)
  const expectedUuid = markToUuid(markBytes)
  if (proof.pseudonymUuid !== expectedUuid) {
    return fail('pseudonym-uuid-mismatch', { markHex: proof.markHex, pseudonymUuid: expectedUuid })
  }

  const expectedScope = facetScopeHash(
    expected.purpose.rollLogId,
    expected.purpose.place,
    expected.purpose.facetSlot,
  )
  const expectedPurpose = facetPurposeHash(toFacetPurposeFields(expected.purpose))
  const expectedScopeHex = bytesToHex(expectedScope)
  const expectedPurposeHex = bytesToHex(expectedPurpose)
  const expectedSeatsRootHex = bytesToHex(expectedSeatsRootBytes)

  const meta = {
    markHex: proof.markHex,
    pseudonymUuid: expectedUuid,
    scopeHex: expectedScopeHex,
    purposeHex: expectedPurposeHex,
  }

  if (proof.depth !== expected.depth) return fail('depth-mismatch', meta)
  if (proof.seatsRootHex !== expectedSeatsRootHex) return fail('seats-root-mismatch', meta)
  if (proof.cohortsMask !== expected.cohortsMask.toString(10)) return fail('cohorts-mask-mismatch', meta)
  if (proof.validAtMinute !== expected.validAtMinute) return fail('valid-at-minute-mismatch', meta)
  if (proof.secretBeforeMinute !== (expected.secretBeforeMinute ?? NOT_ASKED)) {
    return fail('secret-before-minute-mismatch', meta)
  }
  if (proof.memberSinceMaxMinute !== (expected.memberSinceMaxMinute ?? NOT_ASKED)) {
    return fail('member-since-max-minute-mismatch', meta)
  }
  if (proof.scopeHex !== expectedScopeHex) return fail('scope-mismatch', meta)
  if (proof.purposeHex !== expectedPurposeHex) return fail('purpose-mismatch', meta)
  if (
    !proof.purposeFields ||
    proof.purposeFields.action !== expected.purpose.action ||
    proof.purposeFields.rollLogId !== expected.purpose.rollLogId ||
    proof.purposeFields.place !== expected.purpose.place ||
    proof.purposeFields.facetSlot !== expected.purpose.facetSlot ||
    proof.purposeFields.devicePublicKeyHash !== expected.purpose.devicePublicKeyHash ||
    proof.purposeFields.capsHash !== expected.purpose.capsHash ||
    proof.purposeFields.seasonEndMs !== expected.purpose.seasonEndMs ||
    proof.purposeFields.challengeNonce !== expected.purpose.challengeNonce ||
    (proof.purposeFields.targetDeviceKeyHash ?? undefined) !== (expected.purpose.targetDeviceKeyHash ?? undefined)
  ) {
    return fail('purpose-fields-mismatch', meta)
  }

  const proofBytes = hexToBytes(proof.proofHex)
  const valid = await verifySeatProof(
    {
      mode: expected.mode ?? proof.mode,
      depth: expected.depth,
      seatsRoot: expectedSeatsRootBytes,
      mark: markBytes,
      scope: expectedScope,
      cohortsMask: expected.cohortsMask,
      validAtMinute: expected.validAtMinute,
      ...(expected.secretBeforeMinute !== undefined ? { secretBeforeMinute: expected.secretBeforeMinute } : {}),
      ...(expected.memberSinceMaxMinute !== undefined ? { memberSinceMaxMinute: expected.memberSinceMaxMinute } : {}),
      purpose: expectedPurpose,
    },
    proofBytes,
    expected.runtime,
  )

  if (!valid) {
    return fail('stark-invalid', meta)
  }

  return {
    ok: true,
    reason: null,
    ...meta,
  }
}

// ---------------------------------------------------------------------------
// 4. Verifiable Double-Entry Ledger Transition (`chronolog-ledger-transition/v1`)
// ---------------------------------------------------------------------------

export const LEDGER_TRANSITION_FORMAT = 'chronolog-ledger-transition/v1' as const

export interface LedgerPosting {
  readonly account: string
  readonly asset: string
  /** Integer minor units (exact bigint or canonical decimal string). */
  readonly delta: bigint | string
}

export interface NormalizedLedgerPosting {
  readonly account: string
  readonly asset: string
  readonly delta: string
}

export type LedgerAccountBalancesInput = Readonly<Record<string, bigint | string>>
export type LedgerBalancesInput = Readonly<Record<string, LedgerAccountBalancesInput>>
export type LedgerAccountBalances = Readonly<Record<string, string>>

export interface LedgerAccountStateProof {
  readonly balances: LedgerAccountBalances
  readonly proof: StateMerkleProof
}

export interface LedgerAssetConservation {
  readonly netDelta: '0'
  readonly postingCount: number
  readonly totalVolume: string
}

export interface LedgerTransitionWitness {
  readonly format: typeof LEDGER_TRANSITION_FORMAT
  readonly preStateRoot: string
  readonly postStateRoot: string
  readonly postings: readonly NormalizedLedgerPosting[]
  readonly preProofs: Readonly<Record<string, LedgerAccountStateProof>>
  readonly postProofs: Readonly<Record<string, LedgerAccountStateProof>>
  readonly assetConservation: Readonly<Record<string, LedgerAssetConservation>>
  readonly commitmentDigest: string
  readonly saltHex: string
}

export interface ProveLedgerTransitionInput {
  readonly preBalances: LedgerBalancesInput
  readonly postings: readonly LedgerPosting[]
  readonly saltHex?: string
  readonly allowNegativeAccounts?: Iterable<string>
}

export interface VerifyLedgerTransitionOptions {
  readonly expectPreStateRoot?: string
  readonly allowNegativeAccounts?: Iterable<string>
}

export interface LedgerTransitionVerificationResult {
  readonly ok: boolean
  readonly reason: string | null
  readonly touchedAccounts: readonly string[]
  readonly verifiedAssets: readonly string[]
}

function normalizeAccountBalances(raw: LedgerAccountBalancesInput): Record<string, string> {
  const out: Record<string, string> = {}
  const assets = Object.keys(raw).sort(compareUtf16)
  for (const asset of assets) {
    const val = raw[asset]
    if (val === undefined) continue
    out[asset] = parseMinorUnits(val).toString(10)
  }
  return out
}

function computeLedgerCommitmentDigest(input: {
  readonly preStateRoot: string
  readonly postStateRoot: string
  readonly postings: readonly NormalizedLedgerPosting[]
  readonly assetConservation: Readonly<Record<string, LedgerAssetConservation>>
  readonly saltHex: string
}): Promise<string> {
  return sha256Hex(`${LEDGER_COMMIT_DOMAIN}${canonicalJson(input)}`)
}

/**
 * Recompute the unique post-state Merkle root determined by replacing ONLY the touched leaves
 * (`postLeavesByIndex`) inside the pre-state Merkle tree while preserving every untouched sibling
 * hash proven by `preProofs`. Rejects silent tampering with untouched accounts.
 */
async function computeFramedPostRoot(
  leafCount: number,
  preProofsByIndex: ReadonlyMap<number, StateMerkleProof>,
  postLeavesByIndex: ReadonlyMap<number, string>,
): Promise<string | null> {
  if (leafCount < 1) return null

  // Collect proven untouched sibling hashes at each tree level from every preProof.
  const siblingsByLevel = new Map<number, Map<number, string>>()
  for (const [leafIndex, proof] of preProofsByIndex) {
    let levelSize = leafCount
    let idx = leafIndex
    let cursor = 0
    let level = 0
    while (levelSize > 1) {
      const isLastOdd = levelSize % 2 === 1 && idx === levelSize - 1
      if (!isLastOdd) {
        const step = proof.siblings[cursor]
        cursor += 1
        if (!step) return null
        const sibIdx = idx % 2 === 1 ? idx - 1 : idx + 1
        let levelMap = siblingsByLevel.get(level)
        if (!levelMap) {
          levelMap = new Map<number, string>()
          siblingsByLevel.set(level, levelMap)
        }
        const existing = levelMap.get(sibIdx)
        if (existing !== undefined && existing !== step.hash) {
          return null
        }
        levelMap.set(sibIdx, step.hash)
      }
      levelSize = Math.ceil(levelSize / 2)
      idx = Math.floor(idx / 2)
      level += 1
    }
  }

  let currentNodes = new Map<number, string>(postLeavesByIndex)
  let levelSize = leafCount
  let level = 0

  while (levelSize > 1) {
    const nextNodes = new Map<number, string>()
    const levelSiblings = siblingsByLevel.get(level)
    const visitedParents = new Set<number>()

    for (const idx of currentNodes.keys()) {
      const parentIdx = Math.floor(idx / 2)
      if (visitedParents.has(parentIdx)) continue
      visitedParents.add(parentIdx)

      const isLastOdd = levelSize % 2 === 1 && idx === levelSize - 1
      if (isLastOdd) {
        const only = currentNodes.get(idx)
        if (only === undefined) return null
        nextNodes.set(parentIdx, only)
        continue
      }

      const leftIdx = parentIdx * 2
      const rightIdx = leftIdx + 1
      const leftHash = currentNodes.get(leftIdx) ?? levelSiblings?.get(leftIdx)
      const rightHash = currentNodes.get(rightIdx) ?? levelSiblings?.get(rightIdx)
      if (leftHash === undefined || rightHash === undefined) return null
      nextNodes.set(parentIdx, await hashStateNode(leftHash, rightHash))
    }

    currentNodes = nextNodes
    levelSize = Math.ceil(levelSize / 2)
    level += 1
  }

  return currentNodes.get(0) ?? null
}

/**
 * Produce a self-contained verifiable double-entry ledger state transition witness:
 * - enforces strict per-asset conservation (`sum(delta) === 0n`), else throws `LEDGER_UNBALANCED:<asset>`
 * - enforces non-negative post-balances outside `allowNegativeAccounts`, else throws `LEDGER_NEGATIVE_BALANCE:<account>:<asset>`
 * - commits `preBalances` and `postBalances` into binary SHA-256 Merkle state trees (`preStateRoot`, `postStateRoot`)
 * - bundles Merkle inclusion proofs for every touched account before and after, plus a salted `commitmentDigest`
 */
export async function proveLedgerTransition({
  preBalances,
  postings,
  saltHex,
  allowNegativeAccounts = [],
}: ProveLedgerTransitionInput): Promise<LedgerTransitionWitness> {
  if (!Array.isArray(postings) || postings.length === 0) {
    throw new Error('LEDGER_EMPTY_POSTINGS')
  }
  const effectiveSaltHex = saltHex ?? randomHex32()
  if (!HEX_EVEN.test(effectiveSaltHex)) {
    throw new Error('LEDGER_SALT_INVALID')
  }

  const allowNegative = new Set<string>(allowNegativeAccounts)
  const normalizedPre: Record<string, Record<string, string>> = {}
  const preAccounts = Object.keys(preBalances).sort(compareUtf16)
  for (const account of preAccounts) {
    const acctBalances = preBalances[account]
    if (acctBalances === undefined) continue
    normalizedPre[account] = normalizeAccountBalances(acctBalances)
  }

  // Validate postings and enforce strict per-asset double-entry conservation.
  const normalizedPostings: NormalizedLedgerPosting[] = []
  const assetSums = new Map<string, bigint>()
  const assetCounts = new Map<string, number>()
  const assetVolumes = new Map<string, bigint>()
  const netDeltas = new Map<string, Map<string, bigint>>()

  for (const posting of postings) {
    if (typeof posting.account !== 'string' || posting.account.length === 0) {
      throw new Error('LEDGER_ACCOUNT_INVALID')
    }
    if (typeof posting.asset !== 'string' || posting.asset.length === 0) {
      throw new Error('LEDGER_ASSET_INVALID')
    }
    if (normalizedPre[posting.account] === undefined) {
      throw new Error(`LEDGER_UNKNOWN_ACCOUNT:${posting.account}`)
    }
    const delta = parseMinorUnits(posting.delta)
    normalizedPostings.push({
      account: posting.account,
      asset: posting.asset,
      delta: delta.toString(10),
    })

    assetSums.set(posting.asset, (assetSums.get(posting.asset) ?? 0n) + delta)
    assetCounts.set(posting.asset, (assetCounts.get(posting.asset) ?? 0) + 1)
    if (delta > 0n) {
      assetVolumes.set(posting.asset, (assetVolumes.get(posting.asset) ?? 0n) + delta)
    }

    let acctMap = netDeltas.get(posting.account)
    if (!acctMap) {
      acctMap = new Map<string, bigint>()
      netDeltas.set(posting.account, acctMap)
    }
    acctMap.set(posting.asset, (acctMap.get(posting.asset) ?? 0n) + delta)
  }

  const sortedAssets = [...assetSums.keys()].sort(compareUtf16)
  const assetConservation: Record<string, LedgerAssetConservation> = {}
  for (const asset of sortedAssets) {
    const sum = assetSums.get(asset) ?? 0n
    if (sum !== 0n) {
      throw new Error(`LEDGER_UNBALANCED:${asset}`)
    }
    assetConservation[asset] = {
      netDelta: '0',
      postingCount: assetCounts.get(asset) ?? 0,
      totalVolume: (assetVolumes.get(asset) ?? 0n).toString(10),
    }
  }

  // Compute post-balances and enforce non-negativity.
  const normalizedPost: Record<string, Record<string, string>> = {}
  for (const account of preAccounts) {
    const prev = normalizedPre[account]
    if (prev === undefined) continue
    const acctDeltas = netDeltas.get(account)
    if (!acctDeltas) {
      normalizedPost[account] = { ...prev }
      continue
    }
    const nextAcct: Record<string, string> = { ...prev }
    const touchedAssets = [...acctDeltas.keys()].sort(compareUtf16)
    for (const asset of touchedAssets) {
      const prevVal = parseMinorUnits(prev[asset] ?? '0')
      const delta = acctDeltas.get(asset) ?? 0n
      const nextVal = prevVal + delta
      if (nextVal < 0n && !allowNegative.has(account)) {
        throw new Error(`LEDGER_NEGATIVE_BALANCE:${account}:${asset}`)
      }
      nextAcct[asset] = nextVal.toString(10)
    }
    // Canonicalize asset key order for deterministic hashing.
    const sortedNext: Record<string, string> = {}
    for (const asset of Object.keys(nextAcct).sort(compareUtf16)) {
      const v = nextAcct[asset]
      if (v !== undefined) sortedNext[asset] = v
    }
    normalizedPost[account] = sortedNext
  }

  const preTree = await buildStateMerkleTree(normalizedPre)
  const postTree = await buildStateMerkleTree(normalizedPost)

  const touchedAccounts = [...netDeltas.keys()].sort(compareUtf16)
  const preProofs: Record<string, LedgerAccountStateProof> = {}
  const postProofs: Record<string, LedgerAccountStateProof> = {}

  for (const account of touchedAccounts) {
    const preBal = normalizedPre[account]
    const postBal = normalizedPost[account]
    const preProof = preTree.prove(account)
    const postProof = postTree.prove(account)
    if (!preBal || !postBal || !preProof || !postProof) {
      throw new Error(`LEDGER_PROOF_MISSING:${account}`)
    }
    preProofs[account] = { balances: preBal, proof: preProof }
    postProofs[account] = { balances: postBal, proof: postProof }
  }

  const commitmentDigest = await computeLedgerCommitmentDigest({
    preStateRoot: preTree.root,
    postStateRoot: postTree.root,
    postings: normalizedPostings,
    assetConservation,
    saltHex: effectiveSaltHex,
  })

  return {
    format: LEDGER_TRANSITION_FORMAT,
    preStateRoot: preTree.root,
    postStateRoot: postTree.root,
    postings: normalizedPostings,
    preProofs,
    postProofs,
    assetConservation,
    commitmentDigest,
    saltHex: effectiveSaltHex,
  }
}

/**
 * Independently verify a self-contained `LedgerTransitionWitness`:
 * 1. Exact double-entry conservation (`sum(delta) === 0n` per asset) and `assetConservation` match
 * 2. Pre-balance Merkle inclusion proof for every touched account against `preStateRoot`
 * 3. Exact transition (`postBalance === preBalance + netDelta`), no untouched-asset drift, and non-negativity
 * 4. Post-balance Merkle inclusion proof against `postStateRoot` AND Merkle frame preservation
 *    (mathematically proving no untouched account in the ledger changed)
 * 5. Exact `commitmentDigest` recomputation
 */
export async function verifyLedgerTransition(
  witness: LedgerTransitionWitness,
  {
    expectPreStateRoot,
    allowNegativeAccounts = [],
  }: VerifyLedgerTransitionOptions = {},
): Promise<LedgerTransitionVerificationResult> {
  const fail = (
    reason: string,
    touchedAccounts: readonly string[] = [],
    verifiedAssets: readonly string[] = [],
  ): LedgerTransitionVerificationResult => ({
    ok: false,
    reason,
    touchedAccounts,
    verifiedAssets,
  })

  if (!witness || typeof witness !== 'object' || witness.format !== LEDGER_TRANSITION_FORMAT) {
    return fail('format-invalid')
  }
  if (!HEX_LOWER_64.test(witness.preStateRoot) || !HEX_LOWER_64.test(witness.postStateRoot)) {
    return fail('state-root-invalid')
  }
  if (!HEX_LOWER_64.test(witness.commitmentDigest) || !HEX_EVEN.test(witness.saltHex)) {
    return fail('commitment-or-salt-invalid')
  }
  if (expectPreStateRoot !== undefined && witness.preStateRoot !== expectPreStateRoot) {
    return fail('pre-state-root-mismatch')
  }
  if (!Array.isArray(witness.postings) || witness.postings.length === 0) {
    return fail('postings-empty')
  }
  if (!witness.preProofs || typeof witness.preProofs !== 'object' || !witness.postProofs || typeof witness.postProofs !== 'object') {
    return fail('proofs-invalid')
  }
  if (!witness.assetConservation || typeof witness.assetConservation !== 'object') {
    return fail('asset-conservation-invalid')
  }

  // 1. Independently verify double-entry conservation per asset.
  const assetSums = new Map<string, bigint>()
  const assetCounts = new Map<string, number>()
  const assetVolumes = new Map<string, bigint>()
  const netDeltas = new Map<string, Map<string, bigint>>()

  for (const posting of witness.postings) {
    if (
      !posting ||
      typeof posting.account !== 'string' ||
      posting.account.length === 0 ||
      typeof posting.asset !== 'string' ||
      posting.asset.length === 0 ||
      typeof posting.delta !== 'string' ||
      !DECIMAL_INT.test(posting.delta)
    ) {
      return fail('posting-malformed')
    }
    const delta = BigInt(posting.delta)
    assetSums.set(posting.asset, (assetSums.get(posting.asset) ?? 0n) + delta)
    assetCounts.set(posting.asset, (assetCounts.get(posting.asset) ?? 0) + 1)
    if (delta > 0n) {
      assetVolumes.set(posting.asset, (assetVolumes.get(posting.asset) ?? 0n) + delta)
    }
    let acctMap = netDeltas.get(posting.account)
    if (!acctMap) {
      acctMap = new Map<string, bigint>()
      netDeltas.set(posting.account, acctMap)
    }
    acctMap.set(posting.asset, (acctMap.get(posting.asset) ?? 0n) + delta)
  }

  const touchedAccounts = [...netDeltas.keys()].sort(compareUtf16)
  const verifiedAssets = [...assetSums.keys()].sort(compareUtf16)

  const claimedAssets = Object.keys(witness.assetConservation).sort(compareUtf16)
  if (claimedAssets.length !== verifiedAssets.length) {
    return fail('asset-conservation-mismatch', touchedAccounts, verifiedAssets)
  }
  for (let i = 0; i < verifiedAssets.length; i++) {
    const asset = verifiedAssets[i]
    if (asset === undefined || claimedAssets[i] !== asset) {
      return fail('asset-conservation-mismatch', touchedAccounts, verifiedAssets)
    }
    if ((assetSums.get(asset) ?? 0n) !== 0n) {
      return fail(`ledger-unbalanced:${asset}`, touchedAccounts, verifiedAssets)
    }
    const claimed = witness.assetConservation[asset]
    if (
      !claimed ||
      claimed.netDelta !== '0' ||
      claimed.postingCount !== (assetCounts.get(asset) ?? 0) ||
      claimed.totalVolume !== (assetVolumes.get(asset) ?? 0n).toString(10)
    ) {
      return fail('asset-conservation-mismatch', touchedAccounts, verifiedAssets)
    }
  }

  // Ensure proof maps cover exactly the touched accounts.
  const preProofKeys = Object.keys(witness.preProofs).sort(compareUtf16)
  const postProofKeys = Object.keys(witness.postProofs).sort(compareUtf16)
  if (
    preProofKeys.length !== touchedAccounts.length ||
    postProofKeys.length !== touchedAccounts.length ||
    touchedAccounts.some((acct, i) => preProofKeys[i] !== acct || postProofKeys[i] !== acct)
  ) {
    return fail('touched-accounts-mismatch', touchedAccounts, verifiedAssets)
  }

  const allowNegative = new Set<string>(allowNegativeAccounts)
  let expectedTreeCount: number | null = null
  const preProofsByIndex = new Map<number, StateMerkleProof>()
  const postLeavesByIndex = new Map<number, string>()

  // 2–4. Verify every touched account's pre-proof, arithmetic transition, non-negativity, and post-proof.
  for (const account of touchedAccounts) {
    const preEntry = witness.preProofs[account]
    const postEntry = witness.postProofs[account]
    if (
      !preEntry ||
      typeof preEntry !== 'object' ||
      Array.isArray(preEntry) ||
      !postEntry ||
      typeof postEntry !== 'object' ||
      Array.isArray(postEntry) ||
      typeof preEntry.balances !== 'object' ||
      preEntry.balances === null ||
      Array.isArray(preEntry.balances) ||
      typeof postEntry.balances !== 'object' ||
      postEntry.balances === null ||
      Array.isArray(postEntry.balances)
    ) {
      return fail(`proof-missing:${account}`, touchedAccounts, verifiedAssets)
    }

    const preOk = await verifyStateInclusionProof(
      witness.preStateRoot,
      account,
      preEntry.balances,
      preEntry.proof,
    )
    if (!preOk) {
      return fail(`pre-proof-invalid:${account}`, touchedAccounts, verifiedAssets)
    }

    const postOk = await verifyStateInclusionProof(
      witness.postStateRoot,
      account,
      postEntry.balances,
      postEntry.proof,
    )
    if (!postOk) {
      return fail(`post-proof-invalid:${account}`, touchedAccounts, verifiedAssets)
    }

    if (
      preEntry.proof.index !== postEntry.proof.index ||
      preEntry.proof.count !== postEntry.proof.count
    ) {
      return fail(`tree-shape-mismatch:${account}`, touchedAccounts, verifiedAssets)
    }
    if (expectedTreeCount === null) {
      expectedTreeCount = preEntry.proof.count
    } else if (expectedTreeCount !== preEntry.proof.count) {
      return fail(`tree-count-mismatch:${account}`, touchedAccounts, verifiedAssets)
    }

    const acctDeltas = netDeltas.get(account)
    if (!acctDeltas) {
      return fail(`delta-missing:${account}`, touchedAccounts, verifiedAssets)
    }

    const allAccountAssets = new Set<string>([
      ...Object.keys(preEntry.balances),
      ...Object.keys(postEntry.balances),
      ...acctDeltas.keys(),
    ])

    for (const asset of allAccountAssets) {
      const preStr = preEntry.balances[asset]
      const postStr = postEntry.balances[asset]
      if (preStr !== undefined && (typeof preStr !== 'string' || !DECIMAL_INT.test(preStr))) {
        return fail(`pre-balance-malformed:${account}:${asset}`, touchedAccounts, verifiedAssets)
      }
      if (postStr !== undefined && (typeof postStr !== 'string' || !DECIMAL_INT.test(postStr))) {
        return fail(`post-balance-malformed:${account}:${asset}`, touchedAccounts, verifiedAssets)
      }
      const preVal = preStr !== undefined ? BigInt(preStr) : 0n
      const delta = acctDeltas.get(asset) ?? 0n
      const expectedPost = preVal + delta
      if (acctDeltas.has(asset)) {
        if (postStr === undefined || BigInt(postStr) !== expectedPost) {
          return fail(`balance-transition-mismatch:${account}:${asset}`, touchedAccounts, verifiedAssets)
        }
        if (expectedPost < 0n && !allowNegative.has(account)) {
          return fail(`negative-balance:${account}:${asset}`, touchedAccounts, verifiedAssets)
        }
      } else if (preStr !== postStr) {
        // Untouched asset on a touched account must remain byte-for-byte unchanged.
        return fail(`untouched-asset-modified:${account}:${asset}`, touchedAccounts, verifiedAssets)
      }
    }

    preProofsByIndex.set(preEntry.proof.index, preEntry.proof)
    postLeavesByIndex.set(postEntry.proof.index, postEntry.proof.leafHash)
  }

  // 4b. Frame preservation: verify no untouched account in the Merkle tree changed.
  if (expectedTreeCount === null) {
    return fail('tree-count-missing', touchedAccounts, verifiedAssets)
  }
  const framedPostRoot = await computeFramedPostRoot(
    expectedTreeCount,
    preProofsByIndex,
    postLeavesByIndex,
  )
  if (framedPostRoot !== witness.postStateRoot) {
    return fail('frame-preservation-failed', touchedAccounts, verifiedAssets)
  }

  // 5. Recompute and compare salted commitment digest.
  const expectedDigest = await computeLedgerCommitmentDigest({
    preStateRoot: witness.preStateRoot,
    postStateRoot: witness.postStateRoot,
    postings: witness.postings,
    assetConservation: witness.assetConservation,
    saltHex: witness.saltHex,
  })
  if (expectedDigest !== witness.commitmentDigest) {
    return fail('commitment-digest-mismatch', touchedAccounts, verifiedAssets)
  }

  return {
    ok: true,
    reason: null,
    touchedAccounts,
    verifiedAssets,
  }
}
