// SPDX-License-Identifier: MIT
// Browser-safe First-Class OS <-> `chronolog-ledger` Interoperability Bridge
// (`chronolog-ledger-compute/v1`).
// Lets any `chronolog-ledger` consumer invoke deterministic Wasm OS compute and obtain
// a self-contained, cryptographically verifiable atomic posting envelope backed by:
// - Verifiable Environment manifests (`chronolog-verifiable-env/v1`)
// - Direct verifiable Wasm execution receipts (`chronolog-verifiable-receipt/v1`)
// - Merkle state read-set witnesses & double-entry ledger transitions (`chronolog-ledger-transition/v1`)
// - zkTLS / witness-attested HTTP oracle receipts (`chronolog-zktls-receipt/v1`)
// - Plonky3 BLAKE3 STARK anonymous execution authorization (`chronolog-zk-seat-exec/v1`)
// - ML-DSA-65 quorum certificates, TEE attestations (with quarantine overturn), ZK receipt hooks,
//   and O(log N) quantum bisection dispute escalation (`chronolog-quantum-dispute/v1`).

import {
  casRef,
  parseCasRef,
  putBlobDag,
  readBlobDag,
  tryParseCasRef,
  type CasPartition,
  type ContentAddressedStore,
  type JsonValue,
} from '@chronolog/peer-session/kernel'
import { canonicalJson, sha256Hex } from './internal/util.ts'
import {
  createQuorumCertificate,
  proveLedgerTransition,
  verifyAnonymousExecutionRight,
  verifyLedgerTransition,
  verifyQuorumCertificate,
  verifyReadSetAgainstStateRoot,
  type AnonymousExecutionProof,
  type LedgerBalancesInput,
  type LedgerPosting,
  type LedgerTransitionWitness,
  type NormalizedLedgerPosting,
  type QuorumCertificate,
  type QuorumSigner,
  type StateReadWitness,
} from './verifiable-circuits.ts'
import {
  openQuantumDispute,
  type QuantumDisputeState,
  type QuantumStepCommitment,
  type TraceStepProof,
} from './verifiable-dispute.ts'
import { verifyVerifiableEnv } from './verifiable-env.ts'
import {
  verifyHttpOriginReceipt,
  type HttpOriginTrustPolicy,
  type VerifiableHttpReceipt,
} from './verifiable-http.ts'
import {
  runVerifiableProgram,
  VERIFIABLE_RECEIPT_FORMAT,
  verifyVerifiableTranscript,
  type VerifiableExecutionReceipt,
} from './verifiable-lane.ts'
import {
  verifyTeeAttestation,
  type TeeQuoteEnvelope,
  type TeeReportBinding,
  type TeeTrustPolicy,
} from './verifiable-tee.ts'

export const LEDGER_COMPUTE_ENVELOPE_FORMAT = 'chronolog-ledger-compute/v1' as const
export const LEDGER_BRIDGE_POLICY_FORMAT = 'chronolog-ledger-verifiable-policy/v1' as const

const LEDGER_ENVELOPE_DIGEST_DOMAIN = 'chronolog/ledger-compute-envelope/v1:'
const HEX_LOWER_64 = /^[0-9a-f]{64}$/u

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

export const ASSURANCE_TIERS = Object.freeze([
  'unverified',
  'signed',
  'build-quorum',
  'tee-attested',
  'zk-proven',
] as const)

export type AssuranceTier = (typeof ASSURANCE_TIERS)[number]

const ASSURANCE_RANK: Readonly<Record<AssuranceTier, number>> = Object.freeze({
  unverified: 0,
  signed: 1,
  'build-quorum': 2,
  'tee-attested': 3,
  'zk-proven': 4,
})

/** Compare two assurance tiers (`< 0` if `a` is weaker than `b`, `0` if equal, `> 0` if stronger). */
export function compareAssuranceTier(a: AssuranceTier, b: AssuranceTier): number {
  return ASSURANCE_RANK[a] - ASSURANCE_RANK[b]
}

function maxAssuranceTier(a: AssuranceTier, b: AssuranceTier): AssuranceTier {
  return ASSURANCE_RANK[b] > ASSURANCE_RANK[a] ? b : a
}

function ledgerError(code: string, message: string, cause?: unknown): Error & { code: string } {
  return Object.assign(
    new Error(`${code}: ${message}`, cause === undefined ? undefined : { cause }),
    { code },
  )
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isAssuranceTier(value: unknown): value is AssuranceTier {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ASSURANCE_RANK, value)
}

// ============================================================================
// Core Envelope & Policy Types
// ============================================================================

export interface LedgerComputeEvidence {
  readonly zkReceiptRef?: string | null
  readonly zkBatchRef?: string | null
  readonly zkChainRef?: string | null
  readonly teeAttestation?: TeeQuoteEnvelope | null
  readonly quorumCert?: QuorumCertificate | null
  readonly quantumTraceRoot?: string | null
}

export interface LedgerComputeEnvelopeCore {
  readonly format: typeof LEDGER_COMPUTE_ENVELOPE_FORMAT
  readonly ledgerTopic: string
  readonly envRoot: string
  readonly moduleRef: string
  readonly executionReceipt: VerifiableExecutionReceipt
  readonly transitionWitness: LedgerTransitionWitness
  readonly stateReadWitnesses: readonly StateReadWitness[]
  readonly oracleReceipts?: readonly VerifiableHttpReceipt[]
  readonly authorization?: AnonymousExecutionProof | null
}

export interface LedgerComputeEnvelope extends LedgerComputeEnvelopeCore {
  readonly evidence: LedgerComputeEvidence
  readonly envelopeDigest: string
}

export type ZkReceiptVerifier = (
  receiptRef: string,
  envelope: LedgerComputeEnvelope,
) => Promise<boolean> | boolean

export interface LedgerQuorumPolicy {
  readonly trustedPrincipals: readonly string[]
  readonly threshold: number
}

export type LedgerZkSeatPolicy = Omit<Parameters<typeof verifyAnonymousExecutionRight>[1], 'purpose'> & {
  readonly purpose: Omit<Parameters<typeof verifyAnonymousExecutionRight>[1]['purpose'], 'challengeNonce'> & {
    readonly challengeNonce?: string
  }
}

export interface LedgerVerificationPolicy {
  readonly format?: typeof LEDGER_BRIDGE_POLICY_FORMAT
  readonly minAssurance: AssuranceTier
  readonly expectedLedgerTopic?: string
  readonly allowedEnvRoots?: readonly string[]
  readonly verifyEnv?: boolean
  readonly expectPreStateRoot?: string
  readonly allowNegativeAccounts?: readonly string[]
  readonly quorumPolicy?: LedgerQuorumPolicy
  readonly teePolicy?: TeeTrustPolicy
  readonly httpPolicy?: HttpOriginTrustPolicy
  readonly requireOracleProofs?: boolean
  readonly zkSeatPolicy?: LedgerZkSeatPolicy
  readonly verifyZkReceipt?: ZkReceiptVerifier
}

export interface LedgerEnvelopeVerificationResult {
  readonly ok: boolean
  readonly assuranceTier: AssuranceTier
  readonly envelopeDigest: string | null
  readonly preStateRoot: string | null
  readonly postStateRoot: string | null
  readonly postings: readonly NormalizedLedgerPosting[]
  readonly reasons: readonly string[]
}

export interface AtomicLedgerTopicUpdate {
  readonly topic: string
  readonly command: 'applyVerifiableCompute'
  readonly input: {
    readonly envelopeRef: string
    readonly envelopeDigest: string
    readonly envRoot: string
    readonly preStateRoot: string
    readonly postStateRoot: string
    readonly postings: readonly NormalizedLedgerPosting[]
    readonly resultDigest: string
  }
}

export interface ExecuteForLedgerInput {
  readonly wasmBytes: Uint8Array | BufferSource
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly stdin?: Uint8Array | string
  readonly timeMs?: number
  readonly intentId?: string
  readonly maxFuel?: number
  readonly maxMemoryBytes?: number
  readonly profile?: 'verifiable' | 'verifiable-sp1'
  readonly saltHex?: string
  readonly context?: JsonValue
  readonly preBalances: LedgerBalancesInput
  readonly postings:
    | readonly LedgerPosting[]
    | ((receipt: VerifiableExecutionReceipt) => readonly LedgerPosting[] | Promise<readonly LedgerPosting[]>)
  readonly allowNegativeAccounts?: readonly string[]
  readonly stateReadWitnesses?: readonly StateReadWitness[]
  readonly oracleReceipts?: readonly VerifiableHttpReceipt[]
  readonly authorization?: AnonymousExecutionProof | null
  readonly signers?: readonly QuorumSigner[]
  readonly evidence?: Partial<LedgerComputeEvidence>
  readonly partition?: CasPartition
}

export interface ExecuteForLedgerResult {
  readonly envelopeRef: string
  readonly envelope: LedgerComputeEnvelope
  readonly atomicTopicUpdate: AtomicLedgerTopicUpdate
}

export interface EscalateEnvelopeDisputeInput {
  readonly envelope: LedgerComputeEnvelope
  readonly challengerEnd: QuantumStepCommitment
  readonly defenderEnd: QuantumStepCommitment
  readonly startCommitment: QuantumStepCommitment
  readonly startStep?: number
  readonly endStep?: number
  readonly defenderId: string
  readonly challengerId: string
  readonly createdAtMs?: number
  readonly stepTimeoutMs?: number
  readonly defenderTraceRoot?: string | null
  readonly defenderStartProof?: TraceStepProof
  readonly defenderEndProof?: TraceStepProof
}

export interface CreateLedgerOsBridgeOptions {
  readonly cas: ContentAddressedStore
  readonly ledgerTopic: string
  readonly envRoot: string
  readonly policy?: Partial<LedgerVerificationPolicy>
  readonly partition?: CasPartition
  readonly verifyZkReceipt?: ZkReceiptVerifier
}

export interface LedgerOsBridge {
  readonly ledgerTopic: string
  readonly envRoot: string
  readonly policy: Readonly<LedgerVerificationPolicy>
  executeForLedger(input: ExecuteForLedgerInput): Promise<ExecuteForLedgerResult>
  verifyLedgerEnvelope(
    envelopeOrRef: LedgerComputeEnvelope | string,
    overridePolicy?: Partial<LedgerVerificationPolicy>,
  ): Promise<LedgerEnvelopeVerificationResult>
  escalateEnvelopeDispute(input: EscalateEnvelopeDisputeInput): Promise<QuantumDisputeState>
}

// ============================================================================
// Canonical Digest, Quorum Statement & TEE Binding Helpers
// ============================================================================

/**
 * Domain-separated SHA-256 digest over the canonical core fields of a `LedgerComputeEnvelope`.
 * Covers execution, ledger state transition, read witnesses, oracle receipts, and authorization,
 * allowing post-hoc attachment of `evidence` (quorum signatures, TEE quote, ZK receipt refs).
 */
export async function computeLedgerEnvelopeDigest(
  core: LedgerComputeEnvelopeCore,
): Promise<string> {
  const payload = {
    format: core.format,
    ledgerTopic: core.ledgerTopic,
    envRoot: core.envRoot,
    moduleRef: core.moduleRef,
    executionReceipt: core.executionReceipt,
    transitionWitness: core.transitionWitness,
    stateReadWitnesses: core.stateReadWitnesses,
    oracleReceipts: core.oracleReceipts ?? [],
    authorization: core.authorization ?? null,
  }
  return sha256Hex(LEDGER_ENVELOPE_DIGEST_DOMAIN + canonicalJson(payload))
}

/** Canonical ML-DSA-65 quorum statement bound to an envelope's digest and state/transcript roots. */
export function buildLedgerQuorumStatement(
  core: Pick<
    LedgerComputeEnvelopeCore,
    'ledgerTopic' | 'envRoot' | 'moduleRef' | 'executionReceipt' | 'transitionWitness'
  >,
  envelopeDigest: string,
): Readonly<Record<string, string>> {
  return {
    format: LEDGER_COMPUTE_ENVELOPE_FORMAT,
    envelopeDigest,
    ledgerTopic: core.ledgerTopic,
    envRoot: core.envRoot,
    moduleRef: core.moduleRef,
    preStateRoot: core.transitionWitness.preStateRoot,
    postStateRoot: core.transitionWitness.postStateRoot,
    transcriptDigest: core.executionReceipt.statement.transcriptDigest,
    commitmentDigest: core.transitionWitness.commitmentDigest,
  }
}

/** Construct the canonical hardware `TeeReportBinding` for a `LedgerComputeEnvelope`. */
export function buildLedgerTeeBinding(
  envelope: Pick<LedgerComputeEnvelope, 'envRoot' | 'moduleRef' | 'executionReceipt' | 'envelopeDigest'>,
  options: { readonly drvHash?: string; readonly nonce?: string } = {},
): TeeReportBinding {
  return {
    envRoot: envelope.envRoot,
    drvHash: options.drvHash ?? envelope.moduleRef,
    inputDigest: envelope.executionReceipt.statement.inputDigest,
    readsRoot: envelope.executionReceipt.statement.readsMerkleRoot,
    outputRoot: envelope.executionReceipt.statement.outputDigest,
    nonce: options.nonce ?? envelope.envelopeDigest,
  }
}

/**
 * Open an O(log N) `QuantumDisputeState` cleanly bound to `envelope.executionReceipt.statement.moduleRef`,
 * `envelope.envRoot`, and `envelope.envelopeDigest`.
 */
export async function escalateEnvelopeDispute(
  input: EscalateEnvelopeDisputeInput,
): Promise<QuantumDisputeState> {
  const { envelope } = input
  if (!isObjectRecord(envelope) || envelope.format !== LEDGER_COMPUTE_ENVELOPE_FORMAT) {
    throw ledgerError('LEDGER_DISPUTE_ENVELOPE_INVALID', 'envelope must be a valid chronolog-ledger-compute/v1 object')
  }
  if (!HEX_LOWER_64.test(envelope.envelopeDigest)) {
    throw ledgerError('LEDGER_DISPUTE_ENVELOPE_INVALID', 'envelopeDigest must be 64 lowercase hex characters')
  }
  const recomputedDigest = await computeLedgerEnvelopeDigest(envelope)
  if (recomputedDigest !== envelope.envelopeDigest) {
    throw ledgerError('LEDGER_DISPUTE_ENVELOPE_DIGEST_MISMATCH', 'envelopeDigest does not match canonical envelope core')
  }

  return openQuantumDispute({
    drvHash: envelope.envelopeDigest,
    envRoot: envelope.envRoot,
    moduleRef: envelope.executionReceipt.statement.moduleRef,
    defenderId: input.defenderId,
    challengerId: input.challengerId,
    agreedStart: input.startCommitment,
    defenderEnd: input.defenderEnd,
    challengerEnd: input.challengerEnd,
    ...(input.startStep !== undefined ? { startStep: input.startStep } : {}),
    ...(input.endStep !== undefined ? { endStep: input.endStep } : {}),
    defenderTraceRoot: input.defenderTraceRoot ?? envelope.evidence?.quantumTraceRoot ?? null,
    ...(input.defenderStartProof !== undefined ? { defenderStartProof: input.defenderStartProof } : {}),
    ...(input.defenderEndProof !== undefined ? { defenderEndProof: input.defenderEndProof } : {}),
    ...(input.stepTimeoutMs !== undefined ? { stepTimeoutMs: input.stepTimeoutMs } : {}),
    ...(input.createdAtMs !== undefined ? { nowMs: input.createdAtMs } : {}),
  })
}

// ============================================================================
// Verification Core
// ============================================================================

function mergePolicy(
  base: LedgerVerificationPolicy,
  override?: Partial<LedgerVerificationPolicy>,
): LedgerVerificationPolicy {
  if (!override) return base
  return {
    format: override.format ?? base.format ?? LEDGER_BRIDGE_POLICY_FORMAT,
    minAssurance: override.minAssurance ?? base.minAssurance,
    ...(override.expectedLedgerTopic !== undefined
      ? { expectedLedgerTopic: override.expectedLedgerTopic }
      : base.expectedLedgerTopic !== undefined
        ? { expectedLedgerTopic: base.expectedLedgerTopic }
        : {}),
    ...(override.allowedEnvRoots !== undefined
      ? { allowedEnvRoots: override.allowedEnvRoots }
      : base.allowedEnvRoots !== undefined
        ? { allowedEnvRoots: base.allowedEnvRoots }
        : {}),
    ...(override.verifyEnv !== undefined
      ? { verifyEnv: override.verifyEnv }
      : base.verifyEnv !== undefined
        ? { verifyEnv: base.verifyEnv }
        : {}),
    ...(override.expectPreStateRoot !== undefined
      ? { expectPreStateRoot: override.expectPreStateRoot }
      : base.expectPreStateRoot !== undefined
        ? { expectPreStateRoot: base.expectPreStateRoot }
        : {}),
    ...(override.allowNegativeAccounts !== undefined
      ? { allowNegativeAccounts: override.allowNegativeAccounts }
      : base.allowNegativeAccounts !== undefined
        ? { allowNegativeAccounts: base.allowNegativeAccounts }
        : {}),
    ...(override.quorumPolicy !== undefined
      ? { quorumPolicy: override.quorumPolicy }
      : base.quorumPolicy !== undefined
        ? { quorumPolicy: base.quorumPolicy }
        : {}),
    ...(override.teePolicy !== undefined
      ? { teePolicy: override.teePolicy }
      : base.teePolicy !== undefined
        ? { teePolicy: base.teePolicy }
        : {}),
    ...(override.httpPolicy !== undefined
      ? { httpPolicy: override.httpPolicy }
      : base.httpPolicy !== undefined
        ? { httpPolicy: base.httpPolicy }
        : {}),
    ...(override.requireOracleProofs !== undefined
      ? { requireOracleProofs: override.requireOracleProofs }
      : base.requireOracleProofs !== undefined
        ? { requireOracleProofs: base.requireOracleProofs }
        : {}),
    ...(override.zkSeatPolicy !== undefined
      ? { zkSeatPolicy: override.zkSeatPolicy }
      : base.zkSeatPolicy !== undefined
        ? { zkSeatPolicy: base.zkSeatPolicy }
        : {}),
    ...(override.verifyZkReceipt !== undefined
      ? { verifyZkReceipt: override.verifyZkReceipt }
      : base.verifyZkReceipt !== undefined
        ? { verifyZkReceipt: base.verifyZkReceipt }
        : {}),
  }
}

function validateEnvelopeShape(raw: unknown): raw is LedgerComputeEnvelope {
  if (!isObjectRecord(raw)) return false
  if (raw.format !== LEDGER_COMPUTE_ENVELOPE_FORMAT) return false
  if (typeof raw.ledgerTopic !== 'string' || raw.ledgerTopic.length === 0) return false
  if (typeof raw.envRoot !== 'string' || raw.envRoot.length === 0) return false
  if (typeof raw.moduleRef !== 'string' || raw.moduleRef.length === 0) return false
  if (typeof raw.envelopeDigest !== 'string' || !HEX_LOWER_64.test(raw.envelopeDigest)) return false
  if (!isObjectRecord(raw.executionReceipt)) return false
  if (!isObjectRecord(raw.executionReceipt.statement)) return false
  if (!isObjectRecord(raw.executionReceipt.transcript)) return false
  if (!isObjectRecord(raw.executionReceipt.output)) return false
  if (!isObjectRecord(raw.transitionWitness)) return false
  if (!Array.isArray(raw.stateReadWitnesses)) return false
  if (raw.oracleReceipts !== undefined && !Array.isArray(raw.oracleReceipts)) return false
  if (!isObjectRecord(raw.evidence)) return false
  return true
}

async function verifyEnvelopeInternal(
  cas: ContentAddressedStore | undefined,
  envelopeOrRef: LedgerComputeEnvelope | string,
  policy: LedgerVerificationPolicy,
): Promise<LedgerEnvelopeVerificationResult> {
  const failEarly = (reason: string): LedgerEnvelopeVerificationResult => ({
    ok: false,
    assuranceTier: 'unverified',
    envelopeDigest: null,
    preStateRoot: null,
    postStateRoot: null,
    postings: [],
    reasons: [reason],
  })

  if (!isAssuranceTier(policy.minAssurance)) {
    return failEarly('POLICY_MIN_ASSURANCE_INVALID')
  }

  let rawEnvelope: unknown = envelopeOrRef
  if (typeof envelopeOrRef === 'string') {
    const hash = tryParseCasRef(envelopeOrRef)
    if (hash === null) {
      return failEarly('ENVELOPE_REF_INVALID')
    }
    if (!cas) {
      return failEarly('ENVELOPE_CAS_REQUIRED')
    }
    const bytes = await readBlobDag(cas, parseCasRef(envelopeOrRef), 'any')
    if (bytes === null) {
      return failEarly('ENVELOPE_NOT_FOUND')
    }
    try {
      rawEnvelope = JSON.parse(textDecoder.decode(bytes))
    } catch {
      return failEarly('ENVELOPE_JSON_INVALID')
    }
  }

  if (!validateEnvelopeShape(rawEnvelope)) {
    return failEarly('ENVELOPE_SHAPE_INVALID')
  }

  const envelope = rawEnvelope
  const reasons: string[] = []
  let achievedTier: AssuranceTier = 'unverified'
  const promote = (tier: AssuranceTier) => {
    achievedTier = maxAssuranceTier(achievedTier, tier)
  }

  // 1. Canonical envelopeDigest recomputation & topic binding.
  const recomputedDigest = await computeLedgerEnvelopeDigest(envelope)
  if (recomputedDigest !== envelope.envelopeDigest) {
    reasons.push('ENVELOPE_DIGEST_MISMATCH')
  }
  if (
    policy.expectedLedgerTopic !== undefined &&
    envelope.ledgerTopic !== policy.expectedLedgerTopic
  ) {
    reasons.push('LEDGER_TOPIC_MISMATCH')
  }

  // 2. envRoot validation, allowlist & Verifiable Environment CAS verification.
  if (tryParseCasRef(envelope.envRoot) === null) {
    reasons.push('ENV_ROOT_INVALID')
  }
  if (tryParseCasRef(envelope.moduleRef) === null) {
    reasons.push('MODULE_REF_INVALID')
  }
  if (
    policy.allowedEnvRoots !== undefined &&
    !policy.allowedEnvRoots.includes(envelope.envRoot)
  ) {
    reasons.push('ENV_ROOT_NOT_ALLOWED')
  }

  const receipt = envelope.executionReceipt
  if (
    receipt.envRoot !== envelope.envRoot ||
    receipt.statement.envRoot !== envelope.envRoot ||
    receipt.transcript.envRoot !== envelope.envRoot
  ) {
    reasons.push('ENV_ROOT_RECEIPT_MISMATCH')
  }
  if (
    receipt.moduleRef !== envelope.moduleRef ||
    receipt.statement.moduleRef !== envelope.moduleRef ||
    receipt.transcript.moduleRef !== envelope.moduleRef
  ) {
    reasons.push('MODULE_REF_RECEIPT_MISMATCH')
  }

  const shouldVerifyEnv = policy.verifyEnv ?? cas !== undefined
  if (shouldVerifyEnv) {
    if (!cas) {
      reasons.push('ENV_VERIFY_CAS_REQUIRED')
    } else {
      const envVerdict = await verifyVerifiableEnv(cas, envelope.envRoot)
      if (!envVerdict.ok) {
        reasons.push(`ENV_VERIFICATION_FAILED:${envVerdict.code ?? 'INVALID'}`)
      }
    }
  }

  // 3. Execution receipt & Merkle read/write transcript verification.
  if (receipt.format !== VERIFIABLE_RECEIPT_FORMAT) {
    reasons.push('EXECUTION_RECEIPT_FORMAT_INVALID')
  }
  if (receipt.provableOutcome !== true) {
    reasons.push('EXECUTION_OUTCOME_NOT_PROVABLE')
  }
  if (
    receipt.output.stdout !== receipt.transcript.output.stdout ||
    receipt.output.stderr !== receipt.transcript.output.stderr ||
    (receipt.output.stdoutRef ?? undefined) !== (receipt.transcript.output.stdoutRef ?? undefined) ||
    (receipt.output.stderrRef ?? undefined) !== (receipt.transcript.output.stderrRef ?? undefined) ||
    receipt.output.exitCode !== receipt.transcript.output.exitCode ||
    receipt.output.signal !== receipt.transcript.output.signal ||
    receipt.output.rejected !== receipt.transcript.output.rejected ||
    !Array.isArray(receipt.output.commands) ||
    !isObjectRecord(receipt.output.writes) ||
    !isObjectRecord(receipt.transcript.stagedWrites) ||
    !Array.isArray(receipt.transcript.stagedWrites.commands) ||
    !isObjectRecord(receipt.transcript.stagedWrites.writes) ||
    canonicalJson(receipt.output.commands) !== canonicalJson(receipt.transcript.stagedWrites.commands) ||
    canonicalJson(receipt.output.writes) !== canonicalJson(receipt.transcript.stagedWrites.writes)
  ) {
    reasons.push('EXECUTION_OUTPUT_TRANSCRIPT_MISMATCH')
  }
  if (
    receipt.statement.transcriptDigest !== receipt.transcript.transcriptDigest ||
    receipt.statement.exitCode !== receipt.transcript.output.exitCode
  ) {
    reasons.push('EXECUTION_STATEMENT_TRANSCRIPT_MISMATCH')
  }

  const transcriptVerdict = await verifyVerifiableTranscript(receipt.transcript, {
    expectModuleRef: envelope.moduleRef,
    expectReadsRoot: receipt.statement.readsMerkleRoot,
    expectOutputDigest: receipt.statement.outputDigest,
    expectPostStateRoot: receipt.statement.postStateMerkleRoot,
    expectInputDigest: receipt.statement.inputDigest,
    expectPreStateDigest: receipt.statement.preStateDigest,
  })
  if (!transcriptVerdict.valid) {
    reasons.push(`TRANSCRIPT_INVALID:${transcriptVerdict.errors.join(',')}`)
  }

  // 4. Merkle state read-set witnesses bound to transitionWitness.preStateRoot.
  const readSetVerdict = await verifyReadSetAgainstStateRoot(
    envelope.transitionWitness.preStateRoot,
    envelope.stateReadWitnesses,
  )
  if (!readSetVerdict.ok) {
    reasons.push(`STATE_READ_WITNESS_INVALID:${readSetVerdict.failedKey ?? 'unknown'}`)
  }

  // 5. Double-entry ledger transition (conservation, non-negativity, Merkle frame preservation).
  const transitionVerdict = await verifyLedgerTransition(envelope.transitionWitness, {
    ...(policy.expectPreStateRoot !== undefined ? { expectPreStateRoot: policy.expectPreStateRoot } : {}),
    ...(policy.allowNegativeAccounts !== undefined ? { allowNegativeAccounts: policy.allowNegativeAccounts } : {}),
  })
  if (!transitionVerdict.ok) {
    reasons.push(`LEDGER_TRANSITION_INVALID:${transitionVerdict.reason ?? 'unknown'}`)
  }

  // 6. zkTLS / witness-attested HTTP oracle receipts.
  const oracleReceipts = envelope.oracleReceipts ?? []
  if (oracleReceipts.length > 0 && (policy.requireOracleProofs ?? true)) {
    if (!policy.httpPolicy) {
      reasons.push('ORACLE_HTTP_POLICY_MISSING')
    } else {
      for (let i = 0; i < oracleReceipts.length; i++) {
        const oracleReceipt = oracleReceipts[i]
        if (!oracleReceipt) {
          reasons.push(`ORACLE_RECEIPT_INVALID:${i}:MISSING`)
          continue
        }
        const oracleVerdict = await verifyHttpOriginReceipt(oracleReceipt, policy.httpPolicy)
        if (!oracleVerdict.ok) {
          reasons.push(`ORACLE_RECEIPT_INVALID:${i}:${oracleVerdict.code}`)
        }
      }
    }
  }

  // 7. Optional Plonky3 BLAKE3 STARK anonymous execution authorization (`zk-seat`).
  if (policy.zkSeatPolicy !== undefined) {
    if (!envelope.authorization) {
      reasons.push('ZK_SEAT_AUTHORIZATION_MISSING')
    } else {
      const boundZkSeatPolicy: Parameters<typeof verifyAnonymousExecutionRight>[1] = {
        ...policy.zkSeatPolicy,
        purpose: {
          ...policy.zkSeatPolicy.purpose,
          challengeNonce: policy.zkSeatPolicy.purpose.challengeNonce || envelope.envelopeDigest,
        },
      }
      const authVerdict = await verifyAnonymousExecutionRight(
        envelope.authorization,
        boundZkSeatPolicy,
      )
      if (!authVerdict.ok) {
        reasons.push(`ZK_SEAT_AUTHORIZATION_INVALID:${authVerdict.reason ?? 'unknown'}`)
      }
    }
  }

  // 8. Cryptographic assurance evidence (ML-DSA-65 quorum, TEE quote, ZK receipt).
  const { evidence } = envelope

  if (evidence.quantumTraceRoot !== undefined && evidence.quantumTraceRoot !== null) {
    if (typeof evidence.quantumTraceRoot !== 'string' || !HEX_LOWER_64.test(evidence.quantumTraceRoot)) {
      reasons.push('QUANTUM_TRACE_ROOT_INVALID')
    }
  }
  if (evidence.zkBatchRef !== undefined && evidence.zkBatchRef !== null) {
    if (typeof evidence.zkBatchRef !== 'string' || tryParseCasRef(evidence.zkBatchRef) === null) {
      reasons.push('ZK_BATCH_REF_INVALID')
    }
  }
  if (evidence.zkChainRef !== undefined && evidence.zkChainRef !== null) {
    if (typeof evidence.zkChainRef !== 'string' || tryParseCasRef(evidence.zkChainRef) === null) {
      reasons.push('ZK_CHAIN_REF_INVALID')
    }
  }

  // 8a. ML-DSA-65 Quorum Certificate
  if (evidence.quorumCert !== undefined && evidence.quorumCert !== null && policy.quorumPolicy) {
    const expectedStatement = buildLedgerQuorumStatement(envelope, envelope.envelopeDigest)
    let quorumVerdict: Awaited<ReturnType<typeof verifyQuorumCertificate>> | null = null
    try {
      quorumVerdict = await verifyQuorumCertificate(evidence.quorumCert, {
        expectedDomain: LEDGER_COMPUTE_ENVELOPE_FORMAT,
        expectedStatement,
        trustedPrincipals: policy.quorumPolicy.trustedPrincipals,
        threshold: policy.quorumPolicy.threshold,
      })
    } catch (err) {
      reasons.push(`QUORUM_CERT_INVALID:${err instanceof Error ? err.message : String(err)}`)
    }
    if (quorumVerdict !== null) {
      if (quorumVerdict.ok) {
        if (quorumVerdict.validSigners.length >= 2) {
          promote('build-quorum')
        } else if (quorumVerdict.validSigners.length >= 1) {
          promote('signed')
        }
      } else {
        reasons.push(`QUORUM_CERT_INVALID:${quorumVerdict.reason ?? 'unknown'}`)
      }
    }
  }

  // 8b. Hardware-rooted TEE Attestation (with quarantine registry enforcement)
  if (evidence.teeAttestation !== undefined && evidence.teeAttestation !== null && policy.teePolicy) {
    const teeVerdict = await verifyTeeAttestation(evidence.teeAttestation, policy.teePolicy, {
      envRoot: envelope.envRoot,
      drvHash: envelope.moduleRef,
      inputDigest: receipt.statement.inputDigest,
      readsRoot: receipt.statement.readsMerkleRoot,
      outputRoot: receipt.statement.outputDigest,
      nonce: envelope.envelopeDigest,
    })
    if (teeVerdict.ok) {
      promote('tee-attested')
    } else {
      reasons.push(`TEE_ATTESTATION_INVALID:${teeVerdict.code}`)
    }
  }

  // 8c. Pluggable ZK Receipt verification (SP1 / RISC Zero CAS receipt)
  if (evidence.zkReceiptRef !== undefined && evidence.zkReceiptRef !== null) {
    if (typeof evidence.zkReceiptRef !== 'string' || tryParseCasRef(evidence.zkReceiptRef) === null) {
      reasons.push('ZK_RECEIPT_REF_INVALID')
    } else if (policy.verifyZkReceipt) {
      let zkVerified = false
      try {
        zkVerified = await policy.verifyZkReceipt(evidence.zkReceiptRef, envelope)
      } catch {
        zkVerified = false
      }
      if (zkVerified) {
        promote('zk-proven')
      } else {
        reasons.push('ZK_RECEIPT_VERIFICATION_FAILED')
      }
    }
  }

  // 9. Enforce minimum assurance policy.
  if (compareAssuranceTier(achievedTier, policy.minAssurance) < 0) {
    reasons.push(
      `ASSURANCE_TIER_INSUFFICIENT:achieved=${achievedTier},required=${policy.minAssurance}`,
    )
  }

  return {
    ok: reasons.length === 0,
    assuranceTier: achievedTier,
    envelopeDigest: envelope.envelopeDigest,
    preStateRoot: envelope.transitionWitness.preStateRoot,
    postStateRoot: envelope.transitionWitness.postStateRoot,
    postings: envelope.transitionWitness.postings,
    reasons,
  }
}

// ============================================================================
// Bridge Factory
// ============================================================================

/**
 * Create a bidirectional OS <-> `chronolog-ledger` interoperability bridge bound to a CAS store,
 * target `ledgerTopic`, and pinned `envRoot`.
 */
export function createLedgerOsBridge(options: CreateLedgerOsBridgeOptions): LedgerOsBridge {
  const { cas, ledgerTopic, envRoot } = options
  if (typeof ledgerTopic !== 'string' || ledgerTopic.trim().length === 0) {
    throw ledgerError('LEDGER_BRIDGE_TOPIC_INVALID', 'ledgerTopic must be a non-empty string')
  }
  if (typeof envRoot !== 'string' || tryParseCasRef(envRoot) === null) {
    throw ledgerError('LEDGER_BRIDGE_ENV_ROOT_INVALID', `envRoot must be a valid cas:sha256-... reference, got "${String(envRoot)}"`)
  }

  const defaultPartition: CasPartition = options.partition ?? 'public'
  const basePolicy: LedgerVerificationPolicy = Object.freeze({
    format: LEDGER_BRIDGE_POLICY_FORMAT,
    minAssurance: options.policy?.minAssurance ?? 'build-quorum',
    expectedLedgerTopic: ledgerTopic,
    allowedEnvRoots: options.policy?.allowedEnvRoots ?? [envRoot],
    verifyEnv: options.policy?.verifyEnv ?? true,
    ...(options.policy?.expectPreStateRoot !== undefined ? { expectPreStateRoot: options.policy.expectPreStateRoot } : {}),
    ...(options.policy?.allowNegativeAccounts !== undefined ? { allowNegativeAccounts: options.policy.allowNegativeAccounts } : {}),
    ...(options.policy?.quorumPolicy !== undefined ? { quorumPolicy: options.policy.quorumPolicy } : {}),
    ...(options.policy?.teePolicy !== undefined ? { teePolicy: options.policy.teePolicy } : {}),
    ...(options.policy?.httpPolicy !== undefined ? { httpPolicy: options.policy.httpPolicy } : {}),
    requireOracleProofs: options.policy?.requireOracleProofs ?? true,
    ...(options.policy?.zkSeatPolicy !== undefined ? { zkSeatPolicy: options.policy.zkSeatPolicy } : {}),
    ...(options.policy?.verifyZkReceipt !== undefined
      ? { verifyZkReceipt: options.policy.verifyZkReceipt }
      : options.verifyZkReceipt !== undefined
        ? { verifyZkReceipt: options.verifyZkReceipt }
        : {}),
  })

  return {
    ledgerTopic,
    envRoot,
    policy: basePolicy,

    async executeForLedger(input: ExecuteForLedgerInput): Promise<ExecuteForLedgerResult> {
      const partition = input.partition ?? defaultPartition

      // 1. Direct verifiable Wasm execution (no shell wrapper, optional private-input saltHex).
      const executionReceipt = await runVerifiableProgram({
        cas,
        wasmBytes: input.wasmBytes,
        ...(input.args !== undefined ? { args: input.args } : {}),
        ...(input.env !== undefined ? { env: input.env } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
        ...(input.timeMs !== undefined ? { timeMs: input.timeMs } : {}),
        ...(input.intentId !== undefined ? { intentId: input.intentId } : {}),
        ...(input.maxFuel !== undefined ? { maxFuel: input.maxFuel } : {}),
        ...(input.maxMemoryBytes !== undefined ? { maxMemoryBytes: input.maxMemoryBytes } : {}),
        profile: input.profile ?? 'verifiable-sp1',
        ...(input.saltHex !== undefined ? { saltHex: input.saltHex } : {}),
        ...(input.context !== undefined ? { context: input.context } : {}),
        partition,
        envRoot,
      })

      // 2. Prove double-entry ledger state transition (conservation + non-negativity + Merkle roots).
      const resolvedPostings =
        typeof input.postings === 'function'
          ? await input.postings(executionReceipt)
          : input.postings

      const transitionWitness = await proveLedgerTransition({
        preBalances: input.preBalances,
        postings: resolvedPostings,
        ...(input.saltHex !== undefined ? { saltHex: input.saltHex } : {}),
        ...(input.allowNegativeAccounts !== undefined
          ? { allowNegativeAccounts: input.allowNegativeAccounts }
          : {}),
      })

      // 3. Fail fast if any supplied state read witness does not verify against preStateRoot.
      const stateReadWitnesses: readonly StateReadWitness[] = input.stateReadWitnesses ?? []
      if (stateReadWitnesses.length > 0) {
        const readSetCheck = await verifyReadSetAgainstStateRoot(
          transitionWitness.preStateRoot,
          stateReadWitnesses,
        )
        if (!readSetCheck.ok) {
          throw ledgerError(
            'LEDGER_READ_WITNESS_INVALID',
            `State read witness failed against preStateRoot for key "${readSetCheck.failedKey ?? 'unknown'}"`,
          )
        }
      }

      // 4. Compute canonical envelope digest and optionally sign ML-DSA-65 quorum certificate.
      const core: LedgerComputeEnvelopeCore = {
        format: LEDGER_COMPUTE_ENVELOPE_FORMAT,
        ledgerTopic,
        envRoot,
        moduleRef: executionReceipt.moduleRef,
        executionReceipt,
        transitionWitness,
        stateReadWitnesses,
        ...(input.oracleReceipts !== undefined ? { oracleReceipts: [...input.oracleReceipts] } : {}),
        ...(input.authorization !== undefined ? { authorization: input.authorization } : {}),
      }
      const envelopeDigest = await computeLedgerEnvelopeDigest(core)

      let quorumCert: QuorumCertificate | null = input.evidence?.quorumCert ?? null
      if (input.signers !== undefined && input.signers.length > 0) {
        quorumCert = await createQuorumCertificate({
          domain: LEDGER_COMPUTE_ENVELOPE_FORMAT,
          statement: buildLedgerQuorumStatement(core, envelopeDigest),
          signers: input.signers,
        })
      }

      const evidence: LedgerComputeEvidence = {
        zkReceiptRef: input.evidence?.zkReceiptRef ?? null,
        zkBatchRef: input.evidence?.zkBatchRef ?? null,
        zkChainRef: input.evidence?.zkChainRef ?? null,
        teeAttestation: input.evidence?.teeAttestation ?? null,
        quorumCert,
        quantumTraceRoot: input.evidence?.quantumTraceRoot ?? null,
      }

      const envelope: LedgerComputeEnvelope = {
        ...core,
        evidence,
        envelopeDigest,
      }

      // 5. Store canonical envelope in CAS.
      const envelopeBytes = textEncoder.encode(canonicalJson(envelope))
      const storedEnvelope = await putBlobDag(cas, envelopeBytes, partition)
      const envelopeRef = casRef(storedEnvelope.hash)

      // 6. Build atomic Chronolog topic update payload.
      const atomicTopicUpdate: AtomicLedgerTopicUpdate = {
        topic: ledgerTopic,
        command: 'applyVerifiableCompute',
        input: {
          envelopeRef,
          envelopeDigest,
          envRoot,
          preStateRoot: transitionWitness.preStateRoot,
          postStateRoot: transitionWitness.postStateRoot,
          postings: transitionWitness.postings,
          resultDigest: executionReceipt.statement.outputDigest,
        },
      }

      return {
        envelopeRef,
        envelope,
        atomicTopicUpdate,
      }
    },

    async verifyLedgerEnvelope(
      envelopeOrRef: LedgerComputeEnvelope | string,
      overridePolicy?: Partial<LedgerVerificationPolicy>,
    ): Promise<LedgerEnvelopeVerificationResult> {
      const effectivePolicy: LedgerVerificationPolicy = {
        ...mergePolicy(basePolicy, overridePolicy),
        expectedLedgerTopic: ledgerTopic,
      }
      return verifyEnvelopeInternal(cas, envelopeOrRef, effectivePolicy)
    },

    async escalateEnvelopeDispute(
      input: EscalateEnvelopeDisputeInput,
    ): Promise<QuantumDisputeState> {
      return escalateEnvelopeDispute(input)
    },
  }
}
