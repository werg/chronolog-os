// SPDX-License-Identifier: MIT
// Browser-safe O(log N) quantum-bisection "Optimistic + ZK-on-Dispute" settlement engine for
// Chronolog OS `chronolog/proc-tree` multi-quantum computations.

import {
  isSignatureHex,
  isSigningPublicKeyHex,
  signMLDSA65,
  signingPublicKey,
  verifyMLDSA65,
  type SigningPrivateKey,
} from '@chronolog/peer-session/signing'
import { canonicalJson, sha256Hex } from './internal/util.ts'
import { principalOf } from './principal.ts'

export const QUANTUM_TRACE_FORMAT = 'chronolog-quantum-trace/v1'
export const QUANTUM_DISPUTE_FORMAT = 'chronolog-quantum-dispute/v1'
export const DISPUTE_VERDICT_FORMAT = 'chronolog-dispute-verdict/v1'

const QUANTUM_STEP_DOMAIN = 'chronolog/quantum-step/v1:'
const TRACE_NODE_DOMAIN = 'chronolog/quantum-trace-node/v1:'
const TRACE_ROOT_DOMAIN = 'chronolog/quantum-trace-root/v1:'
const DISPUTE_ID_DOMAIN = 'chronolog/quantum-dispute-id/v1:'
const DISPUTE_MOVE_DOMAIN = 'chronolog/quantum-dispute-move/v1:'
export const DISPUTE_VERDICT_SIGNING_DOMAIN = 'chronolog/quantum-dispute-verdict/v1:'

const HEX_64 = /^[0-9a-f]{64}$/u
const DEFAULT_STEP_TIMEOUT_MS = 60_000

const textEncoder = new TextEncoder()

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0')
  }
  return out
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/iu.test(hex)) {
    throw new Error('DISPUTE_INVALID_HEX')
  }
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function assertNonEmptyString(value: unknown, code: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(code)
  }
}

function assertNonNegativeSafeInt(value: unknown, code: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(code)
  }
}

// ---------------------------------------------------------------------------
// 1. Canonical Quantum Commitment & Trace Merkle Tree
// ---------------------------------------------------------------------------

/** Deterministic commitment to a single quantum boundary in a `chronolog/proc-tree` run. */
export interface QuantumStepCommitment {
  readonly stepIndex: number
  readonly ramRoot: string        // cas:sha256-... or 64-hex
  readonly checkpointRoot: string // cas:sha256-... or 64-hex
  readonly inputDigest: string
  readonly outputDigest: string
  readonly fuelUsed: number
}

export interface TraceMerkleSibling {
  readonly hash: string
  readonly position: 'left' | 'right'
}

export interface TraceStepProof {
  readonly format?: typeof QUANTUM_TRACE_FORMAT
  readonly stepIndex?: number
  readonly startStep: number
  readonly count: number
  readonly leafHash: string
  readonly siblings: readonly TraceMerkleSibling[]
}

export interface TraceMerkleTree {
  readonly format: typeof QUANTUM_TRACE_FORMAT
  readonly traceRoot: string
  readonly startStep: number
  readonly count: number
  readonly leaves: readonly string[]
  prove(stepIndex: number): TraceStepProof
}

function normalizeCommitment(c: QuantumStepCommitment): QuantumStepCommitment {
  if (!c || typeof c !== 'object') {
    throw new Error('DISPUTE_INVALID_COMMITMENT')
  }
  assertNonNegativeSafeInt(c.stepIndex, 'DISPUTE_INVALID_STEP_INDEX')
  assertNonNegativeSafeInt(c.fuelUsed, 'DISPUTE_INVALID_FUEL')
  assertNonEmptyString(c.ramRoot, 'DISPUTE_INVALID_COMMITMENT')
  assertNonEmptyString(c.checkpointRoot, 'DISPUTE_INVALID_COMMITMENT')
  assertNonEmptyString(c.inputDigest, 'DISPUTE_INVALID_COMMITMENT')
  assertNonEmptyString(c.outputDigest, 'DISPUTE_INVALID_COMMITMENT')
  return {
    stepIndex: c.stepIndex,
    ramRoot: c.ramRoot,
    checkpointRoot: c.checkpointRoot,
    inputDigest: c.inputDigest,
    outputDigest: c.outputDigest,
    fuelUsed: c.fuelUsed,
  }
}

/** Exact equality check across all canonical fields of two quantum step commitments. */
export function commitmentsEqual(a: QuantumStepCommitment, b: QuantumStepCommitment): boolean {
  return (
    a.stepIndex === b.stepIndex &&
    a.ramRoot === b.ramRoot &&
    a.checkpointRoot === b.checkpointRoot &&
    a.inputDigest === b.inputDigest &&
    a.outputDigest === b.outputDigest &&
    a.fuelUsed === b.fuelUsed
  )
}

/** Domain-separated SHA-256 digest of a canonical quantum step commitment. */
export async function hashQuantumCommitment(c: QuantumStepCommitment): Promise<string> {
  const normalized = normalizeCommitment(c)
  return sha256Hex(QUANTUM_STEP_DOMAIN + canonicalJson(normalized))
}

async function hashMerkleNode(left: string, right: string): Promise<string> {
  return sha256Hex(`${TRACE_NODE_DOMAIN}${left}:${right}`)
}

/**
 * Build a deterministic SHA-256 binary Merkle tree over all step commitments in a trace.
 * Committing `traceRoot` up front prevents a defender from equivocating on intermediate
 * steps during O(log N) bisection.
 */
export async function buildTraceMerkleTree(
  commitments: readonly QuantumStepCommitment[],
): Promise<TraceMerkleTree> {
  if (!Array.isArray(commitments) || commitments.length === 0) {
    throw new Error('DISPUTE_EMPTY_TRACE')
  }

  const indexByStep = new Map<number, number>()
  const normalized: QuantumStepCommitment[] = []
  let previousStep = -1
  let startStep = 0
  for (let i = 0; i < commitments.length; i++) {
    const raw = commitments[i]
    if (raw === undefined) throw new Error('DISPUTE_INVALID_COMMITMENT')
    const item = normalizeCommitment(raw)
    if (i === 0) {
      startStep = item.stepIndex
    } else {
      if (item.stepIndex <= previousStep) {
        throw new Error('DISPUTE_UNSORTED_TRACE')
      }
      if (item.stepIndex !== startStep + i) {
        throw new Error('DISPUTE_NONCONTIGUOUS_TRACE')
      }
    }
    previousStep = item.stepIndex
    indexByStep.set(item.stepIndex, i)
    normalized.push(item)
  }

  const leaves = await Promise.all(normalized.map(hashQuantumCommitment))
  const levels: string[][] = [leaves]

  let current = leaves
  while (current.length > 1) {
    const next: string[] = []
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i]
      if (left === undefined) continue
      const right = current[i + 1]
      if (right === undefined) {
        next.push(left)
      } else {
        next.push(await hashMerkleNode(left, right))
      }
    }
    levels.push(next)
    current = next
  }

  const rawMerkleRoot = current[0]
  if (rawMerkleRoot === undefined) {
    throw new Error('DISPUTE_EMPTY_TRACE')
  }
  const count = leaves.length
  const traceRoot = await sha256Hex(`${TRACE_ROOT_DOMAIN}${startStep}:${count}:${rawMerkleRoot}`)

  return {
    format: QUANTUM_TRACE_FORMAT,
    traceRoot,
    startStep,
    count,
    leaves: Object.freeze([...leaves]),
    prove(stepIndex: number): TraceStepProof {
      const leafPos = indexByStep.get(stepIndex)
      if (leafPos === undefined) {
        throw new Error('DISPUTE_STEP_NOT_IN_TRACE')
      }
      const leafHash = leaves[leafPos]
      if (leafHash === undefined) {
        throw new Error('DISPUTE_STEP_NOT_IN_TRACE')
      }
      const siblings: TraceMerkleSibling[] = []
      let idx = leafPos
      for (let levelIndex = 0; levelIndex < levels.length - 1; levelIndex++) {
        const level = levels[levelIndex]
        if (level === undefined) break
        const isLastOdd = level.length % 2 === 1 && idx === level.length - 1
        if (!isLastOdd) {
          const isRight = idx % 2 === 1
          const siblingIdx = isRight ? idx - 1 : idx + 1
          const siblingHash = level[siblingIdx]
          if (siblingHash === undefined) {
            throw new Error('DISPUTE_INVALID_MERKLE_LEVEL')
          }
          siblings.push({
            hash: siblingHash,
            position: isRight ? 'left' : 'right',
          })
        }
        idx = Math.floor(idx / 2)
      }
      return {
        format: QUANTUM_TRACE_FORMAT,
        stepIndex,
        startStep,
        count,
        leafHash,
        siblings,
      }
    },
  }
}

/**
 * Verify that `commitment` belongs to a committed `traceRoot` via its Merkle inclusion proof.
 * Returns `false` on any mismatch, tampering, or malformed input.
 */
export async function verifyTraceStepProof(
  traceRoot: string,
  commitment: QuantumStepCommitment,
  proof: TraceStepProof | null | undefined,
): Promise<boolean> {
  if (typeof traceRoot !== 'string' || !HEX_64.test(traceRoot)) return false
  if (!proof || typeof proof !== 'object') return false
  if (proof.format !== undefined && proof.format !== QUANTUM_TRACE_FORMAT) return false
  if (typeof proof.leafHash !== 'string' || !HEX_64.test(proof.leafHash)) return false
  if (typeof proof.startStep !== 'number' || !Number.isSafeInteger(proof.startStep) || proof.startStep < 0) return false
  if (typeof proof.count !== 'number' || !Number.isSafeInteger(proof.count) || proof.count < 1) return false
  if (!Array.isArray(proof.siblings)) return false

  let normalized: QuantumStepCommitment
  let leafHash: string
  try {
    normalized = normalizeCommitment(commitment)
    if (proof.stepIndex !== undefined && proof.stepIndex !== normalized.stepIndex) return false
    leafHash = await hashQuantumCommitment(normalized)
  } catch {
    return false
  }

  const leafIndex = normalized.stepIndex - proof.startStep
  if (leafIndex < 0 || leafIndex >= proof.count) return false
  if (proof.leafHash !== leafHash) return false

  let acc = leafHash
  let levelSize = proof.count
  let idx = leafIndex
  let siblingCursor = 0

  while (levelSize > 1) {
    const isLastOdd = levelSize % 2 === 1 && idx === levelSize - 1
    if (!isLastOdd) {
      const sibling = proof.siblings[siblingCursor]
      siblingCursor += 1
      if (!sibling || typeof sibling !== 'object') return false
      if (typeof sibling.hash !== 'string' || !HEX_64.test(sibling.hash)) return false
      const expectedPosition: 'left' | 'right' = idx % 2 === 1 ? 'left' : 'right'
      if (sibling.position !== expectedPosition) return false
      acc = expectedPosition === 'left'
        ? await hashMerkleNode(sibling.hash, acc)
        : await hashMerkleNode(acc, sibling.hash)
    }
    levelSize = Math.ceil(levelSize / 2)
    idx = Math.floor(idx / 2)
  }

  if (siblingCursor !== proof.siblings.length) return false

  const expectedTraceRoot = await sha256Hex(`${TRACE_ROOT_DOMAIN}${proof.startStep}:${proof.count}:${acc}`)
  return expectedTraceRoot === traceRoot
}

// ---------------------------------------------------------------------------
// 2. Pure Deterministic Bisection State Machine
// ---------------------------------------------------------------------------

export type DisputeTurn = 'defender' | 'challenger' | 'leaf-resolution' | 'resolved'
export type BisectionSide = 'left' | 'right'
export type LeafProofKind = 'zk-quantum-step' | 'canonical-execution' | 'dual-engine'
export type DisputeVerdictProofKind = LeafProofKind | 'timeout'
export type DisputeWinner = 'defender' | 'challenger' | 'neither-both-faulty'
export type DisputeLoser = 'defender' | 'challenger' | 'both'
export type DisputeResolutionReason = 'leaf-verification' | 'timeout'

export interface PendingMidpoint {
  readonly stepIndex: number
  readonly defenderCommitment: QuantumStepCommitment
  readonly traceProof?: TraceStepProof
  readonly submittedAtMs: number
}

export type DisputeMoveRecord =
  | {
      readonly kind: 'open'
      readonly round: number
      readonly actorId: string
      readonly lo: number
      readonly hi: number
      readonly atMs: number
    }
  | {
      readonly kind: 'midpoint'
      readonly round: number
      readonly actorId: string
      readonly stepIndex: number
      readonly commitmentHash: string
      readonly traceProofVerified: boolean
      readonly atMs: number
      readonly signature?: string
    }
  | {
      readonly kind: 'bisect'
      readonly round: number
      readonly actorId: string
      readonly stepIndex: number
      readonly side: BisectionSide
      readonly nextLo: number
      readonly nextHi: number
      readonly challengerCommitmentHash: string
      readonly atMs: number
      readonly signature?: string
    }
  | {
      readonly kind: 'leaf-verdict'
      readonly round: number
      readonly faultyStep: number
      readonly winner: DisputeWinner
      readonly proofKind: LeafProofKind
      readonly atMs: number
    }
  | {
      readonly kind: 'timeout-verdict'
      readonly round: number
      readonly timedOutTurn: 'defender' | 'challenger'
      readonly winner: DisputeWinner
      readonly atMs: number
    }

export interface DisputeVerdict {
  readonly format: typeof DISPUTE_VERDICT_FORMAT
  readonly disputeId: string
  readonly drvHash: string
  readonly envRoot: string
  readonly moduleRef: string
  readonly defenderId: string
  readonly challengerId: string
  readonly faultyStep: number | null
  readonly roundsTaken: number
  readonly reason: DisputeResolutionReason
  readonly winner: DisputeWinner
  readonly loser: DisputeLoser
  readonly winnerId: string | null
  readonly loserIds: readonly string[]
  readonly authoritativeEnd: QuantumStepCommitment | null
  readonly proofKind: DisputeVerdictProofKind
  readonly proofRef: string | null
  readonly resolvedAtMs: number
}

export interface QuantumDisputeState {
  readonly format: typeof QUANTUM_DISPUTE_FORMAT
  readonly disputeId: string
  readonly drvHash: string
  readonly envRoot: string
  readonly moduleRef: string
  readonly defenderId: string
  readonly challengerId: string
  readonly defenderTraceRoot: string | null
  readonly requireSignatures: boolean
  readonly lo: number
  readonly hi: number
  readonly agreedLo: QuantumStepCommitment
  readonly defenderHi: QuantumStepCommitment
  readonly challengerHi: QuantumStepCommitment
  readonly pendingMidpoint: PendingMidpoint | null
  readonly turn: DisputeTurn
  readonly round: number
  readonly maxRounds: number
  readonly stepTimeoutMs: number
  readonly lastActionAtMs: number
  readonly history: readonly DisputeMoveRecord[]
  readonly verdict: DisputeVerdict | null
}

export interface ResolvedQuantumDisputeState extends QuantumDisputeState {
  readonly turn: 'resolved'
  readonly verdict: DisputeVerdict
}

export interface OpenQuantumDisputeParams {
  readonly drvHash: string
  readonly envRoot: string
  readonly moduleRef: string
  readonly defenderId: string
  readonly challengerId: string
  readonly startStep?: number
  readonly endStep?: number
  readonly agreedStart: QuantumStepCommitment
  readonly defenderEnd: QuantumStepCommitment
  readonly challengerEnd: QuantumStepCommitment
  readonly defenderTraceRoot?: string | null
  readonly defenderStartProof?: TraceStepProof
  readonly defenderEndProof?: TraceStepProof
  readonly requireSignatures?: boolean
  readonly stepTimeoutMs?: number
  readonly nowMs?: number
}

export interface SubmitMidpointCommitmentParams {
  readonly commitment: QuantumStepCommitment
  readonly traceProof?: TraceStepProof
  readonly nowMs: number
  readonly signerId: string
  readonly signature?: string
  readonly signerPublicKey?: string
}

export interface SubmitBisectionChoiceParams {
  readonly side: BisectionSide
  readonly challengerMidCommitment: QuantumStepCommitment
  readonly nowMs: number
  readonly signerId: string
  readonly signature?: string
  readonly signerPublicKey?: string
}

export interface LeafVerificationRequest {
  readonly drvHash: string
  readonly envRoot: string
  readonly moduleRef: string
  readonly fromStep: number
  readonly toStep: number
  readonly agreedStart: QuantumStepCommitment
  readonly defenderClaim: QuantumStepCommitment
  readonly challengerClaim: QuantumStepCommitment
}

export interface LeafVerificationResult {
  readonly authoritativeEnd: QuantumStepCommitment
  readonly proofKind: LeafProofKind
  readonly proofRef?: string
}

export type LeafStepVerifier = (
  req: LeafVerificationRequest,
) => LeafVerificationResult | Promise<LeafVerificationResult>

export interface ResolveLeafDisputeParams {
  readonly verifyStep: LeafStepVerifier
  readonly nowMs: number
}

export type DisputeMovePayload =
  | {
      readonly kind: 'midpoint'
      readonly disputeId: string
      readonly round: number
      readonly signerId: string
      readonly commitment: QuantumStepCommitment
    }
  | {
      readonly kind: 'bisect'
      readonly disputeId: string
      readonly round: number
      readonly signerId: string
      readonly side: BisectionSide
      readonly challengerMidCommitment: QuantumStepCommitment
    }

/** Compute the deterministic dispute identifier from its immutable boundary inputs. */
export async function computeDisputeId(params: {
  readonly drvHash: string
  readonly envRoot: string
  readonly moduleRef: string
  readonly startStep: number
  readonly endStep: number
  readonly defenderId: string
  readonly challengerId: string
  readonly startHash: string
  readonly defenderEndHash: string
  readonly challengerEndHash: string
  readonly defenderTraceRoot: string | null
}): Promise<string> {
  return sha256Hex(
    DISPUTE_ID_DOMAIN +
      canonicalJson({
        drvHash: params.drvHash,
        envRoot: params.envRoot,
        moduleRef: params.moduleRef,
        startStep: params.startStep,
        endStep: params.endStep,
        defenderId: params.defenderId,
        challengerId: params.challengerId,
        startHash: params.startHash,
        defenderEndHash: params.defenderEndHash,
        challengerEndHash: params.challengerEndHash,
        defenderTraceRoot: params.defenderTraceRoot,
      }),
  )
}

/** Canonical signed bytes for an optional ML-DSA-65 signed bisection move. */
export function disputeMoveMessage(payload: DisputeMovePayload): Uint8Array {
  return textEncoder.encode(DISPUTE_MOVE_DOMAIN + canonicalJson(payload))
}

/** Sign a bisection move with ML-DSA-65 for verifiable non-repudiation. */
export async function signDisputeMove(
  payload: DisputeMovePayload,
  privateKey: SigningPrivateKey,
): Promise<{ readonly signature: string; readonly signerPublicKey: string }> {
  const sigBytes = await signMLDSA65(privateKey, disputeMoveMessage(payload))
  return {
    signature: bytesToHex(sigBytes),
    signerPublicKey: bytesToHex(signingPublicKey(privateKey)),
  }
}

async function verifyOptionalMoveSignature(
  payload: DisputeMovePayload,
  signature: string | undefined,
  signerPublicKey: string | undefined,
  requireSignatures = false,
): Promise<void> {
  if (signature === undefined && signerPublicKey === undefined) {
    if (requireSignatures) {
      throw new Error('DISPUTE_INVALID_SIGNATURE')
    }
    return
  }
  if (!isSignatureHex(signature) || !isSigningPublicKeyHex(signerPublicKey)) {
    throw new Error('DISPUTE_INVALID_SIGNATURE')
  }
  if (isSigningPublicKeyHex(payload.signerId)) {
    if (payload.signerId !== signerPublicKey) {
      throw new Error('DISPUTE_INVALID_SIGNATURE')
    }
  } else if (HEX_64.test(payload.signerId)) {
    if (principalOf(signerPublicKey) !== payload.signerId) {
      throw new Error('DISPUTE_INVALID_SIGNATURE')
    }
  } else {
    throw new Error('DISPUTE_INVALID_SIGNATURE')
  }
  const ok = await verifyMLDSA65(
    hexToBytes(signerPublicKey),
    disputeMoveMessage(payload),
    hexToBytes(signature),
  )
  if (!ok) {
    throw new Error('DISPUTE_INVALID_SIGNATURE')
  }
}

/**
 * Open a new O(log N) quantum bisection dispute between a defender and a challenger who agree
 * at `startStep` and disagree at `endStep`.
 */
export async function openQuantumDispute(
  params: OpenQuantumDisputeParams,
): Promise<QuantumDisputeState> {
  assertNonEmptyString(params.drvHash, 'DISPUTE_INVALID_PARAMS')
  assertNonEmptyString(params.envRoot, 'DISPUTE_INVALID_PARAMS')
  assertNonEmptyString(params.moduleRef, 'DISPUTE_INVALID_PARAMS')
  assertNonEmptyString(params.defenderId, 'DISPUTE_INVALID_PARAMS')
  assertNonEmptyString(params.challengerId, 'DISPUTE_INVALID_PARAMS')

  if (params.defenderId === params.challengerId) {
    throw new Error('DISPUTE_SAME_PARTY')
  }

  const agreedLo = normalizeCommitment(params.agreedStart)
  const defenderHi = normalizeCommitment(params.defenderEnd)
  const challengerHi = normalizeCommitment(params.challengerEnd)

  const startStep = params.startStep ?? agreedLo.stepIndex
  const endStep = params.endStep ?? defenderHi.stepIndex
  assertNonNegativeSafeInt(startStep, 'DISPUTE_INVALID_RANGE')
  assertNonNegativeSafeInt(endStep, 'DISPUTE_INVALID_RANGE')
  if (startStep >= endStep) {
    throw new Error('DISPUTE_INVALID_RANGE')
  }
  if (
    agreedLo.stepIndex !== startStep ||
    defenderHi.stepIndex !== endStep ||
    challengerHi.stepIndex !== endStep
  ) {
    throw new Error('DISPUTE_STEP_MISMATCH')
  }

  if (commitmentsEqual(defenderHi, challengerHi)) {
    throw new Error('DISPUTE_NO_DISAGREEMENT')
  }

  const defenderTraceRoot = params.defenderTraceRoot ?? null
  if (defenderTraceRoot !== null) {
    if (typeof defenderTraceRoot !== 'string' || !HEX_64.test(defenderTraceRoot)) {
      throw new Error('DISPUTE_INVALID_TRACE_ROOT')
    }
    if (params.defenderStartProof === undefined || params.defenderEndProof === undefined) {
      throw new Error('DISPUTE_EQUIVOCATION')
    }
    const okStart = await verifyTraceStepProof(defenderTraceRoot, agreedLo, params.defenderStartProof)
    if (!okStart) throw new Error('DISPUTE_EQUIVOCATION')
    const okEnd = await verifyTraceStepProof(defenderTraceRoot, defenderHi, params.defenderEndProof)
    if (!okEnd) throw new Error('DISPUTE_EQUIVOCATION')
  }

  const requireSignatures = params.requireSignatures ?? false
  const stepTimeoutMs = params.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS
  if (typeof stepTimeoutMs !== 'number' || !Number.isSafeInteger(stepTimeoutMs) || stepTimeoutMs <= 0) {
    throw new Error('DISPUTE_INVALID_TIMEOUT')
  }

  const nowMs = params.nowMs ?? Date.now()
  assertNonNegativeSafeInt(nowMs, 'DISPUTE_INVALID_TIMESTAMP')

  const [startHash, defenderEndHash, challengerEndHash] = await Promise.all([
    hashQuantumCommitment(agreedLo),
    hashQuantumCommitment(defenderHi),
    hashQuantumCommitment(challengerHi),
  ])

  const disputeId = await computeDisputeId({
    drvHash: params.drvHash,
    envRoot: params.envRoot,
    moduleRef: params.moduleRef,
    startStep,
    endStep,
    defenderId: params.defenderId,
    challengerId: params.challengerId,
    startHash,
    defenderEndHash,
    challengerEndHash,
    defenderTraceRoot,
  })

  const span = endStep - startStep
  const maxRounds = Math.ceil(Math.log2(span))
  const turn: DisputeTurn = span === 1 ? 'leaf-resolution' : 'defender'

  return {
    format: QUANTUM_DISPUTE_FORMAT,
    disputeId,
    drvHash: params.drvHash,
    envRoot: params.envRoot,
    moduleRef: params.moduleRef,
    defenderId: params.defenderId,
    challengerId: params.challengerId,
    defenderTraceRoot,
    requireSignatures,
    lo: startStep,
    hi: endStep,
    agreedLo,
    defenderHi,
    challengerHi,
    pendingMidpoint: null,
    turn,
    round: 0,
    maxRounds,
    stepTimeoutMs,
    lastActionAtMs: nowMs,
    history: [
      {
        kind: 'open',
        round: 0,
        actorId: params.challengerId,
        lo: startStep,
        hi: endStep,
        atMs: nowMs,
      },
    ],
    verdict: null,
  }
}

/**
 * Defender move: commit the state at `mid = Math.floor((lo + hi) / 2)`.
 * If `defenderTraceRoot` was committed up front, a valid Merkle inclusion proof is required;
 * any mismatch immediately rejects with `DISPUTE_EQUIVOCATION`.
 */
export async function submitMidpointCommitment(
  state: QuantumDisputeState,
  params: SubmitMidpointCommitmentParams,
): Promise<QuantumDisputeState> {
  if (state.turn !== 'defender') {
    throw new Error('DISPUTE_WRONG_TURN')
  }
  if (params.signerId !== state.defenderId) {
    throw new Error('DISPUTE_WRONG_SIGNER')
  }
  if (state.pendingMidpoint !== null) {
    throw new Error('DISPUTE_MIDPOINT_ALREADY_PENDING')
  }
  if (state.hi - state.lo < 2) {
    throw new Error('DISPUTE_INVALID_RANGE')
  }
  assertNonNegativeSafeInt(params.nowMs, 'DISPUTE_INVALID_TIMESTAMP')
  if (params.nowMs < state.lastActionAtMs) {
    throw new Error('DISPUTE_TIMESTAMP_REGRESSION')
  }
  if (params.nowMs - state.lastActionAtMs > state.stepTimeoutMs) {
    throw new Error('DISPUTE_STEP_TIMED_OUT')
  }

  const commitment = normalizeCommitment(params.commitment)
  const expectedMid = state.lo + Math.floor((state.hi - state.lo) / 2)
  if (commitment.stepIndex !== expectedMid) {
    throw new Error('DISPUTE_INVALID_MIDPOINT_STEP')
  }

  let traceProofVerified = false
  if (state.defenderTraceRoot !== null) {
    if (params.traceProof === undefined) {
      throw new Error('DISPUTE_EQUIVOCATION')
    }
    const ok = await verifyTraceStepProof(state.defenderTraceRoot, commitment, params.traceProof)
    if (!ok) {
      throw new Error('DISPUTE_EQUIVOCATION')
    }
    traceProofVerified = true
  }

  await verifyOptionalMoveSignature(
    {
      kind: 'midpoint',
      disputeId: state.disputeId,
      round: state.round,
      signerId: params.signerId,
      commitment,
    },
    params.signature,
    params.signerPublicKey,
    state.requireSignatures,
  )

  const commitmentHash = await hashQuantumCommitment(commitment)
  const pendingMidpoint: PendingMidpoint = {
    stepIndex: expectedMid,
    defenderCommitment: commitment,
    ...(params.traceProof !== undefined ? { traceProof: params.traceProof } : {}),
    submittedAtMs: params.nowMs,
  }

  const record: DisputeMoveRecord = {
    kind: 'midpoint',
    round: state.round,
    actorId: params.signerId,
    stepIndex: expectedMid,
    commitmentHash,
    traceProofVerified,
    atMs: params.nowMs,
    ...(params.signature !== undefined ? { signature: params.signature } : {}),
  }

  return {
    ...state,
    pendingMidpoint,
    turn: 'challenger',
    lastActionAtMs: params.nowMs,
    history: [...state.history, record],
  }
}

/**
 * Challenger move: narrow the disagreement window to `[lo, mid]` (`'left'`, requiring
 * disagreement at `mid`) or `[mid, hi]` (`'right'`, requiring agreement at `mid`).
 */
export async function submitBisectionChoice(
  state: QuantumDisputeState,
  params: SubmitBisectionChoiceParams,
): Promise<QuantumDisputeState> {
  if (state.turn !== 'challenger') {
    throw new Error('DISPUTE_WRONG_TURN')
  }
  if (params.signerId !== state.challengerId) {
    throw new Error('DISPUTE_WRONG_SIGNER')
  }
  if (state.pendingMidpoint === null) {
    throw new Error('DISPUTE_NO_PENDING_MIDPOINT')
  }
  if (params.side !== 'left' && params.side !== 'right') {
    throw new Error('DISPUTE_INVALID_BISECTION_CHOICE')
  }
  assertNonNegativeSafeInt(params.nowMs, 'DISPUTE_INVALID_TIMESTAMP')
  if (params.nowMs < state.lastActionAtMs) {
    throw new Error('DISPUTE_TIMESTAMP_REGRESSION')
  }
  if (params.nowMs - state.lastActionAtMs > state.stepTimeoutMs) {
    throw new Error('DISPUTE_STEP_TIMED_OUT')
  }

  const challengerMid = normalizeCommitment(params.challengerMidCommitment)
  const mid = state.pendingMidpoint.stepIndex
  if (challengerMid.stepIndex !== mid) {
    throw new Error('DISPUTE_INVALID_MIDPOINT_STEP')
  }

  await verifyOptionalMoveSignature(
    {
      kind: 'bisect',
      disputeId: state.disputeId,
      round: state.round,
      signerId: params.signerId,
      side: params.side,
      challengerMidCommitment: challengerMid,
    },
    params.signature,
    params.signerPublicKey,
    state.requireSignatures,
  )

  const agreesAtMid = commitmentsEqual(challengerMid, state.pendingMidpoint.defenderCommitment)

  let nextLo: number
  let nextHi: number
  let nextAgreedLo: QuantumStepCommitment
  let nextDefenderHi: QuantumStepCommitment
  let nextChallengerHi: QuantumStepCommitment

  if (params.side === 'left') {
    if (agreesAtMid) {
      throw new Error('DISPUTE_INVALID_BISECTION_CHOICE')
    }
    nextLo = state.lo
    nextHi = mid
    nextAgreedLo = state.agreedLo
    nextDefenderHi = state.pendingMidpoint.defenderCommitment
    nextChallengerHi = challengerMid
  } else {
    if (!agreesAtMid) {
      throw new Error('DISPUTE_INVALID_BISECTION_CHOICE')
    }
    nextLo = mid
    nextHi = state.hi
    nextAgreedLo = state.pendingMidpoint.defenderCommitment
    nextDefenderHi = state.defenderHi
    nextChallengerHi = state.challengerHi
  }

  const nextRound = state.round + 1
  const nextTurn: DisputeTurn = nextHi - nextLo === 1 ? 'leaf-resolution' : 'defender'
  const challengerCommitmentHash = await hashQuantumCommitment(challengerMid)

  const record: DisputeMoveRecord = {
    kind: 'bisect',
    round: nextRound,
    actorId: params.signerId,
    stepIndex: mid,
    side: params.side,
    nextLo,
    nextHi,
    challengerCommitmentHash,
    atMs: params.nowMs,
    ...(params.signature !== undefined ? { signature: params.signature } : {}),
  }

  return {
    ...state,
    lo: nextLo,
    hi: nextHi,
    agreedLo: nextAgreedLo,
    defenderHi: nextDefenderHi,
    challengerHi: nextChallengerHi,
    pendingMidpoint: null,
    turn: nextTurn,
    round: nextRound,
    lastActionAtMs: params.nowMs,
    history: [...state.history, record],
  }
}

function isValidLeafProofKind(value: unknown): value is LeafProofKind {
  return value === 'zk-quantum-step' || value === 'canonical-execution' || value === 'dual-engine'
}

/**
 * Leaf settlement: once bisection narrows the dispute to a single quantum (`hi - lo === 1`),
 * execute or ZK-prove that one quantum and adjudicate defender vs. challenger (or both faulty).
 */
export async function resolveLeafDispute(
  state: QuantumDisputeState,
  params: ResolveLeafDisputeParams,
): Promise<ResolvedQuantumDisputeState> {
  if (state.turn !== 'leaf-resolution' || state.hi - state.lo !== 1) {
    throw new Error('DISPUTE_NOT_AT_LEAF')
  }
  assertNonNegativeSafeInt(params.nowMs, 'DISPUTE_INVALID_TIMESTAMP')
  if (params.nowMs < state.lastActionAtMs) {
    throw new Error('DISPUTE_TIMESTAMP_REGRESSION')
  }

  const verification = await params.verifyStep({
    drvHash: state.drvHash,
    envRoot: state.envRoot,
    moduleRef: state.moduleRef,
    fromStep: state.lo,
    toStep: state.hi,
    agreedStart: state.agreedLo,
    defenderClaim: state.defenderHi,
    challengerClaim: state.challengerHi,
  })

  if (!verification || !isValidLeafProofKind(verification.proofKind)) {
    throw new Error('DISPUTE_INVALID_LEAF_VERIFICATION')
  }

  const authoritativeEnd = normalizeCommitment(verification.authoritativeEnd)
  if (authoritativeEnd.stepIndex !== state.hi) {
    throw new Error('DISPUTE_INVALID_AUTHORITATIVE_STEP')
  }

  const defenderMatches = commitmentsEqual(authoritativeEnd, state.defenderHi)
  const challengerMatches = commitmentsEqual(authoritativeEnd, state.challengerHi)

  let winner: DisputeWinner
  let loser: DisputeLoser
  let winnerId: string | null
  let loserIds: readonly string[]

  if (defenderMatches) {
    winner = 'defender'
    loser = 'challenger'
    winnerId = state.defenderId
    loserIds = [state.challengerId]
  } else if (challengerMatches) {
    winner = 'challenger'
    loser = 'defender'
    winnerId = state.challengerId
    loserIds = [state.defenderId]
  } else {
    winner = 'neither-both-faulty'
    loser = 'both'
    winnerId = null
    loserIds = [state.defenderId, state.challengerId]
  }

  const verdict: DisputeVerdict = {
    format: DISPUTE_VERDICT_FORMAT,
    disputeId: state.disputeId,
    drvHash: state.drvHash,
    envRoot: state.envRoot,
    moduleRef: state.moduleRef,
    defenderId: state.defenderId,
    challengerId: state.challengerId,
    faultyStep: state.hi,
    roundsTaken: state.round,
    reason: 'leaf-verification',
    winner,
    loser,
    winnerId,
    loserIds,
    authoritativeEnd,
    proofKind: verification.proofKind,
    proofRef: verification.proofRef ?? null,
    resolvedAtMs: params.nowMs,
  }

  const record: DisputeMoveRecord = {
    kind: 'leaf-verdict',
    round: state.round,
    faultyStep: state.hi,
    winner,
    proofKind: verification.proofKind,
    atMs: params.nowMs,
  }

  return {
    ...state,
    pendingMidpoint: null,
    turn: 'resolved',
    lastActionAtMs: params.nowMs,
    history: [...state.history, record],
    verdict,
  }
}

/**
 * Award default victory if the party whose turn it is has exceeded `stepTimeoutMs`.
 * Rejects with `DISPUTE_TIMEOUT_NOT_REACHED` if the deadline has not yet passed.
 */
export function resolveDisputeTimeout(
  state: QuantumDisputeState,
  nowMs: number,
): ResolvedQuantumDisputeState {
  if (state.turn !== 'defender' && state.turn !== 'challenger') {
    throw new Error('DISPUTE_NOT_AWAITING_PARTY')
  }
  assertNonNegativeSafeInt(nowMs, 'DISPUTE_INVALID_TIMESTAMP')
  if (nowMs - state.lastActionAtMs <= state.stepTimeoutMs) {
    throw new Error('DISPUTE_TIMEOUT_NOT_REACHED')
  }

  const timedOutTurn = state.turn
  const winner: DisputeWinner = timedOutTurn === 'defender' ? 'challenger' : 'defender'
  const loser: DisputeLoser = timedOutTurn === 'defender' ? 'defender' : 'challenger'
  const winnerId = winner === 'defender' ? state.defenderId : state.challengerId
  const loserIds = [loser === 'defender' ? state.defenderId : state.challengerId]

  const verdict: DisputeVerdict = {
    format: DISPUTE_VERDICT_FORMAT,
    disputeId: state.disputeId,
    drvHash: state.drvHash,
    envRoot: state.envRoot,
    moduleRef: state.moduleRef,
    defenderId: state.defenderId,
    challengerId: state.challengerId,
    faultyStep: null,
    roundsTaken: state.round,
    reason: 'timeout',
    winner,
    loser,
    winnerId,
    loserIds,
    authoritativeEnd: null,
    proofKind: 'timeout',
    proofRef: null,
    resolvedAtMs: nowMs,
  }

  const record: DisputeMoveRecord = {
    kind: 'timeout-verdict',
    round: state.round,
    timedOutTurn,
    winner,
    atMs: nowMs,
  }

  return {
    ...state,
    pendingMidpoint: null,
    turn: 'resolved',
    lastActionAtMs: nowMs,
    history: [...state.history, record],
    verdict,
  }
}

// ---------------------------------------------------------------------------
// 3. ML-DSA-65 Signed Dispute Verdicts
// ---------------------------------------------------------------------------

export interface SignedDisputeVerdict {
  readonly verdict: DisputeVerdict
  readonly signer: string
  readonly signerId: string
  readonly signature: string
}

/** Canonical domain-separated bytes signed for a `DisputeVerdict`. */
export function disputeVerdictMessage(verdict: DisputeVerdict): Uint8Array {
  return textEncoder.encode(DISPUTE_VERDICT_SIGNING_DOMAIN + canonicalJson(verdict))
}

/** Sign a settled `DisputeVerdict` using ML-DSA-65. */
export async function signDisputeVerdict(
  verdict: DisputeVerdict,
  privateKey: SigningPrivateKey,
): Promise<SignedDisputeVerdict> {
  if (!verdict || verdict.format !== DISPUTE_VERDICT_FORMAT) {
    throw new Error('DISPUTE_INVALID_VERDICT')
  }
  const message = disputeVerdictMessage(verdict)
  const signatureBytes = await signMLDSA65(privateKey, message)
  const signer = bytesToHex(signingPublicKey(privateKey))
  return {
    verdict,
    signer,
    signerId: principalOf(signer),
    signature: bytesToHex(signatureBytes),
  }
}

/**
 * Verify an ML-DSA-65 signed `DisputeVerdict`.
 * If `expectedSigner` is given, it may be either the full ML-DSA-65 public key hex
 * or its 64-hex principal id (`principalOf(signer)`).
 */
export async function verifyDisputeVerdict(
  signed: SignedDisputeVerdict,
  expectedSigner?: string,
): Promise<boolean> {
  if (!signed || typeof signed !== 'object') return false
  if (!signed.verdict || signed.verdict.format !== DISPUTE_VERDICT_FORMAT) return false
  if (!isSigningPublicKeyHex(signed.signer) || !isSignatureHex(signed.signature)) return false

  const derivedId = principalOf(signed.signer)
  if (signed.signerId !== derivedId) return false

  if (expectedSigner !== undefined) {
    if (isSigningPublicKeyHex(expectedSigner)) {
      if (signed.signer !== expectedSigner) return false
    } else if (HEX_64.test(expectedSigner)) {
      if (derivedId !== expectedSigner) return false
    } else {
      return false
    }
  }

  return verifyMLDSA65(
    hexToBytes(signed.signer),
    disputeVerdictMessage(signed.verdict),
    hexToBytes(signed.signature),
  )
}

// ---------------------------------------------------------------------------
// 4. Automatic End-to-End Bisection Driver
// ---------------------------------------------------------------------------

export type TraceProvider =
  | readonly QuantumStepCommitment[]
  | ((stepIndex: number) => QuantumStepCommitment | Promise<QuantumStepCommitment>)

export type TraceProofProvider = (
  stepIndex: number,
) => TraceStepProof | Promise<TraceStepProof>

export interface RunInteractiveBisectionParams {
  readonly drvHash: string
  readonly envRoot: string
  readonly moduleRef: string
  readonly defenderId: string
  readonly challengerId: string
  readonly startStep?: number
  readonly endStep?: number
  readonly defenderTrace: TraceProvider
  readonly challengerTrace: TraceProvider
  readonly verifyStep: LeafStepVerifier
  readonly defenderTraceRoot?: string | null
  readonly proveDefenderStep?: TraceProofProvider
  readonly stepTimeoutMs?: number
  readonly startTimeMs?: number
  readonly stepDurationMs?: number
}

async function resolveTraceStep(
  provider: TraceProvider,
  stepIndex: number,
): Promise<QuantumStepCommitment> {
  if (typeof provider === 'function') {
    return provider(stepIndex)
  }
  const direct = provider[stepIndex]
  if (direct !== undefined && direct.stepIndex === stepIndex) {
    return direct
  }
  const found = provider.find(entry => entry.stepIndex === stepIndex)
  if (found === undefined) {
    throw new Error('DISPUTE_MISSING_TRACE_STEP')
  }
  return found
}

/**
 * Drive an interactive O(log N) bisection game automatically from `[startStep, endStep]`
 * down to a single quantum and settle the leaf with `verifyStep`.
 */
export async function runInteractiveBisection(
  params: RunInteractiveBisectionParams,
): Promise<ResolvedQuantumDisputeState> {
  const startStep =
    params.startStep ??
    (Array.isArray(params.defenderTrace) ? params.defenderTrace[0]?.stepIndex : undefined) ??
    0
  const endStep =
    params.endStep ??
    (Array.isArray(params.defenderTrace)
      ? params.defenderTrace[params.defenderTrace.length - 1]?.stepIndex
      : undefined)

  if (endStep === undefined) {
    throw new Error('DISPUTE_INVALID_RANGE')
  }

  const stepDurationMs = params.stepDurationMs ?? 100
  assertNonNegativeSafeInt(stepDurationMs, 'DISPUTE_INVALID_TIMESTAMP')
  let nowMs = params.startTimeMs ?? 1_000
  assertNonNegativeSafeInt(nowMs, 'DISPUTE_INVALID_TIMESTAMP')

  const [defenderStart, challengerStart, defenderEnd, challengerEnd] = await Promise.all([
    resolveTraceStep(params.defenderTrace, startStep),
    resolveTraceStep(params.challengerTrace, startStep),
    resolveTraceStep(params.defenderTrace, endStep),
    resolveTraceStep(params.challengerTrace, endStep),
  ])

  if (!commitmentsEqual(defenderStart, challengerStart)) {
    throw new Error('DISPUTE_START_MISMATCH')
  }

  const [defenderStartProof, defenderEndProof] =
    params.defenderTraceRoot != null && params.proveDefenderStep
      ? await Promise.all([
          params.proveDefenderStep(startStep),
          params.proveDefenderStep(endStep),
        ])
      : [undefined, undefined]

  let state = await openQuantumDispute({
    drvHash: params.drvHash,
    envRoot: params.envRoot,
    moduleRef: params.moduleRef,
    defenderId: params.defenderId,
    challengerId: params.challengerId,
    startStep,
    endStep,
    agreedStart: defenderStart,
    defenderEnd,
    challengerEnd,
    defenderTraceRoot: params.defenderTraceRoot ?? null,
    ...(defenderStartProof !== undefined ? { defenderStartProof } : {}),
    ...(defenderEndProof !== undefined ? { defenderEndProof } : {}),
    ...(params.stepTimeoutMs !== undefined ? { stepTimeoutMs: params.stepTimeoutMs } : {}),
    nowMs,
  })

  while (state.turn === 'defender' || state.turn === 'challenger') {
    const mid = state.lo + Math.floor((state.hi - state.lo) / 2)
    const defMid = await resolveTraceStep(params.defenderTrace, mid)
    const traceProof = params.proveDefenderStep
      ? await params.proveDefenderStep(mid)
      : undefined

    nowMs += stepDurationMs
    state = await submitMidpointCommitment(state, {
      commitment: defMid,
      ...(traceProof !== undefined ? { traceProof } : {}),
      nowMs,
      signerId: state.defenderId,
    })

    const chalMid = await resolveTraceStep(params.challengerTrace, mid)
    const side: BisectionSide = commitmentsEqual(chalMid, defMid) ? 'right' : 'left'

    nowMs += stepDurationMs
    state = await submitBisectionChoice(state, {
      side,
      challengerMidCommitment: chalMid,
      nowMs,
      signerId: state.challengerId,
    })
  }

  nowMs += stepDurationMs
  return resolveLeafDispute(state, {
    verifyStep: params.verifyStep,
    nowMs,
  })
}
