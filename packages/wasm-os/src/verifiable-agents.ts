// SPDX-License-Identifier: MIT
// Browser-safe Live On-Log Agent Axioms, Conformance Certificates & Verifiable Agent Session Engine.
// Zero `node:*` imports: uses WebCrypto SHA-256, CAS blob DAGs, post-quantum ML-DSA-65 quorums,
// Plonky3 BLAKE3 STARK zk-seat proofs, verifiable double-entry ledger transitions, zkTLS/TEE
// inference attestations, and direct proof-carrying Wasm predicates (`verifiable` lane).

import {
  casRef,
  computeBlobDagHash,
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
  buildStateMerkleTree,
  createQuorumCertificate,
  facetScopeHash,
  quorumStatementDigest,
  verifyAnonymousExecutionRight,
  verifyLedgerTransition,
  verifyQuorumCertificate,
  type AnonymousExecutionAction,
  type AnonymousExecutionProof,
  type LedgerTransitionWitness,
  type QuorumCertificate,
  type QuorumSigner,
  type ZkSeatRuntime,
} from './verifiable-circuits.ts'
import {
  verifyHttpOriginReceipt,
  type HttpOriginTrustPolicy,
  type VerifiableHttpReceipt,
} from './verifiable-http.ts'
import {
  runVerifiableProgram,
  verifyVerifiableTranscript,
  type VerifiableExecutionReceipt,
  type VerifiableTranscript,
} from './verifiable-lane.ts'
import {
  verifyTeeAttestation,
  type TeeQuoteEnvelope,
  type TeeReportBinding,
  type TeeTrustPolicy,
} from './verifiable-tee.ts'

export const AGENT_AXIOMS_FORMAT = 'chronolog-agent-axioms/v1' as const
export const AXIOM_CONFORMANCE_FORMAT = 'chronolog-axiom-conformance/v1' as const
export const AGENT_SESSION_FORMAT = 'chronolog-agent-session/v1' as const
export const AGENT_CO_APPROVAL_DOMAIN = 'chronolog-agent-co-approval/v1' as const

const ACTION_DIGEST_DOMAIN = 'chronolog/agent-action/v1:'
const CONFORMANCE_DIGEST_DOMAIN = 'chronolog/axiom-conformance/v1:'
const TURN_HASH_DOMAIN = 'chronolog/agent-turn/v1:'

const NON_NEGATIVE_INT_RE = /^(?:0|[1-9][0-9]*)$/u
const DECIMAL_INT_RE = /^-?(?:0|[1-9][0-9]*)$/u
const HEX_LOWER_64_RE = /^[0-9a-f]{64}$/u

const ASSURANCE_TIERS = [
  'unverified',
  'signed',
  'build-quorum',
  'tee-attested',
  'zk-proven',
] as const

const REQUIRED_ASSURANCE_TIERS = [
  'signed',
  'build-quorum',
  'tee-attested',
  'zk-proven',
] as const

const INFERENCE_MODES = ['zktls', 'tee'] as const

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export type AgentAssuranceTier = (typeof ASSURANCE_TIERS)[number]
export type RequiredAssuranceTier = (typeof REQUIRED_ASSURANCE_TIERS)[number]
export type AgentInferenceMode = (typeof INFERENCE_MODES)[number]
export type CoApprovalMode = 'quorum' | 'zk-seat'

export interface CustomWasmPredicate {
  readonly name: string
  readonly moduleRef: string
  readonly maxFuel?: number
}

export interface AgentExecutionAxioms {
  readonly allowedEnvRoots?: readonly string[]
  readonly minAssurance: RequiredAssuranceTier
  readonly maxFuelPerAction: number
  readonly maxMemoryBytes: number
  readonly requireProvableOutcome: boolean
  readonly allowWritePaths: readonly string[]
  readonly denyWritePaths: readonly string[]
  readonly allowTopics: readonly string[]
}

export interface CoApprovalRule {
  readonly amount: string
  readonly mode: CoApprovalMode
}

export interface AgentLedgerAxioms {
  readonly requireBalanced: boolean
  readonly denyOverdraft: boolean
  readonly allowNegativeAccounts?: readonly string[]
  readonly maxSpendPerTx?: Readonly<Record<string, string>>
  readonly maxSpendPerEpoch?: Readonly<Record<string, string>>
  readonly allowedCounterparties?: readonly string[]
  readonly allowedSourceAccounts?: readonly string[]
  readonly requireCoApprovalAbove?: Readonly<Record<string, CoApprovalRule>>
}

export interface AgentInferenceAxioms {
  readonly requireInferenceProof: boolean
  readonly allowedInferenceModes?: readonly AgentInferenceMode[]
  readonly requireRedactedCredentials: boolean
}

export interface AgentAxiomSet {
  readonly format: typeof AGENT_AXIOMS_FORMAT
  readonly version: number
  readonly prevAxiomsRoot: string | null
  readonly effectiveAtMs: number
  readonly execution: AgentExecutionAxioms
  readonly ledger: AgentLedgerAxioms
  readonly inference: AgentInferenceAxioms
  readonly customWasmPredicates?: readonly CustomWasmPredicate[]
}

export interface AgentAxiomSetSpec {
  readonly format?: typeof AGENT_AXIOMS_FORMAT
  readonly version: number
  readonly prevAxiomsRoot?: string | null
  readonly effectiveAtMs: number
  readonly execution: {
    readonly allowedEnvRoots?: readonly string[]
    readonly minAssurance?: RequiredAssuranceTier
    readonly maxFuelPerAction: number
    readonly maxMemoryBytes: number
    readonly requireProvableOutcome?: boolean
    readonly allowWritePaths: readonly string[]
    readonly denyWritePaths?: readonly string[]
    readonly allowTopics: readonly string[]
  }
  readonly ledger?: {
    readonly requireBalanced?: boolean
    readonly denyOverdraft?: boolean
    readonly allowNegativeAccounts?: readonly string[]
    readonly maxSpendPerTx?: Readonly<Record<string, string>>
    readonly maxSpendPerEpoch?: Readonly<Record<string, string>>
    readonly allowedCounterparties?: readonly string[]
    readonly allowedSourceAccounts?: readonly string[]
    readonly requireCoApprovalAbove?: Readonly<Record<string, CoApprovalRule>>
  }
  readonly inference?: {
    readonly requireInferenceProof?: boolean
    readonly allowedInferenceModes?: readonly AgentInferenceMode[]
    readonly requireRedactedCredentials?: boolean
  }
  readonly customWasmPredicates?: readonly CustomWasmPredicate[]
  readonly partition?: CasPartition
}

export interface SignedAgentAxiomSet {
  readonly format: typeof AGENT_AXIOMS_FORMAT
  readonly axiomsRoot: string
  readonly axioms: AgentAxiomSet
  readonly governanceCert: QuorumCertificate
}

export interface AgentGovernancePolicy {
  readonly trustedGovernors: Iterable<string>
  readonly threshold: number
  readonly expectedPrevRoot?: string | null
  readonly minVersion?: number
  readonly partition?: CasPartition | 'any'
}

export interface VerifyAgentAxiomSetResult {
  readonly ok: boolean
  readonly code: string | null
  readonly reason: string | null
  readonly axiomsRoot: string | null
  readonly version: number | null
  readonly validGovernors: readonly string[]
}

export type AgentInferenceReceipt =
  | { readonly kind: 'zktls'; readonly receipt: VerifiableHttpReceipt }
  | { readonly kind: 'tee'; readonly quote: TeeQuoteEnvelope }

export type AgentCoApproval =
  | { readonly kind: 'quorum'; readonly cert: QuorumCertificate }
  | { readonly kind: 'zk-seat'; readonly proof: AnonymousExecutionProof }

export interface AgentAssuranceEvidence {
  readonly quorumCert?: QuorumCertificate | null
  readonly teeAttestation?: TeeQuoteEnvelope | null
  readonly zkReceiptRef?: string | null
  readonly zkSeatProof?: AnonymousExecutionProof | null
}

export interface AgentAction {
  readonly agentId: string
  readonly actionId: string
  readonly timestampMs: number
  readonly workspaceRoot: string
  readonly envRoot?: string | null
  readonly ledgerStateRoot?: string
  readonly toolReceipts?: readonly VerifiableExecutionReceipt[]
  readonly wrotePaths?: readonly string[]
  readonly wroteTopics?: readonly string[]
  readonly ledgerTransition?: LedgerTransitionWitness
  readonly inferenceReceipt?: AgentInferenceReceipt
  readonly inferenceExpectedBinding?: Partial<TeeReportBinding>
  readonly coApproval?: AgentCoApproval
  readonly assuranceTier?: AgentAssuranceTier
  readonly assuranceEvidence?: AgentAssuranceEvidence
}

export interface ZkSeatCoApprovalPolicy {
  readonly seatsRoot: Uint8Array
  readonly scope: Uint8Array
  readonly cohortsMask: bigint
  readonly validAtMinute: number
  readonly place: string
  readonly facetSlot: number
  readonly devicePublicKeyHash: string
  readonly capsHash: string
  readonly seasonEndMs: number
  readonly action: AnonymousExecutionAction
  readonly rollLogId?: string
  readonly depth?: number
  readonly mode?: 'changing' | 'lasting'
  readonly challengeNonce?: string
  readonly secretBeforeMinute?: number
  readonly memberSinceMaxMinute?: number
  readonly targetDeviceKeyHash?: string
  readonly runtime?: ZkSeatRuntime
}

export interface AgentCoApprovalTrust {
  readonly trustedPrincipals?: readonly string[]
  readonly threshold?: number
  readonly expectedDomain?: string
  readonly expectedStatement?: unknown
  readonly zkSeatPolicy?: ZkSeatCoApprovalPolicy
}

export interface AgentQuorumAssurancePolicy {
  readonly trustedPrincipals: readonly string[]
  readonly threshold: number
  readonly expectedDomain?: string
}

export type AgentZkReceiptVerifier = (
  receiptRef: string,
  context: {
    readonly action: AgentAction
    readonly actionDigest: string
    readonly receiptBytes: Uint8Array
  },
) => Promise<boolean> | boolean

export interface AgentStateContext {
  readonly epochSpendSoFar?: Readonly<Record<string, bigint | string>>
  readonly httpPolicy?: HttpOriginTrustPolicy
  readonly teePolicy?: TeeTrustPolicy
  readonly coApprovalTrust?: AgentCoApprovalTrust
  readonly quorumPolicy?: AgentQuorumAssurancePolicy
  readonly verifyZkReceipt?: AgentZkReceiptVerifier
  readonly requireBoundInferenceNonce?: boolean
  readonly partition?: CasPartition
}

export type AxiomViolationCategory =
  | 'governance'
  | 'execution'
  | 'ledger'
  | 'inference'
  | 'predicate'

export interface AxiomViolation {
  readonly code: string
  readonly category: AxiomViolationCategory
  readonly message: string
  readonly detail?: Readonly<Record<string, JsonValue>>
}

export interface PredicateExecutionRecord {
  readonly name: string
  readonly moduleRef: string
  readonly exitCode: number | null
  readonly passed: boolean
  readonly receipt: VerifiableExecutionReceipt
}

export interface AxiomConformanceCertificate {
  readonly format: typeof AXIOM_CONFORMANCE_FORMAT
  readonly axiomsRoot: string
  readonly axiomsVersion: number
  readonly actionDigest: string
  readonly verdict: 'conforms' | 'violated'
  readonly violations: readonly AxiomViolation[]
  readonly updatedEpochSpend: Readonly<Record<string, string>>
  readonly predicateReceipts: readonly PredicateExecutionRecord[]
  readonly evaluatedAtMs: number
  readonly certificateDigest: string
}

export interface EvaluateAgentAxiomsInput {
  readonly cas: ContentAddressedStore
  readonly signedAxioms: SignedAgentAxiomSet
  readonly governancePolicy: AgentGovernancePolicy
  readonly action: AgentAction
  readonly stateContext?: AgentStateContext
  readonly evaluatedAtMs?: number
}

export interface AgentSessionTurn {
  readonly turnIndex: number
  readonly prevTurnHash: string | null
  readonly axiomsRoot: string
  readonly axiomsVersion: number
  readonly actionDigest: string
  readonly conformanceDigest: string
  readonly turnHash: string
  readonly action: AgentAction
  readonly conformance: AxiomConformanceCertificate
}

export interface AgentAxiomUpgradeRecord {
  readonly fromAxiomsRoot: string
  readonly fromVersion: number
  readonly toAxiomsRoot: string
  readonly toVersion: number
  readonly upgradedAtTurnIndex: number
  readonly signedAxioms: SignedAgentAxiomSet
}

export interface AgentSession {
  readonly format: typeof AGENT_SESSION_FORMAT
  readonly sessionId: string
  readonly agentId: string
  readonly createdAtMs: number
  readonly initialLedgerStateRoot?: string | null
  readonly currentAxioms: SignedAgentAxiomSet
  readonly axiomHistory: readonly SignedAgentAxiomSet[]
  readonly upgrades: readonly AgentAxiomUpgradeRecord[]
  readonly turns: readonly AgentSessionTurn[]
  readonly headTurnHash: string | null
  readonly sessionRoot: string
  readonly epochSpend: Readonly<Record<string, string>>
  readonly latestLedgerStateRoot: string | null
}

export interface CreateAgentSessionOptions {
  readonly cas: ContentAddressedStore
  readonly sessionId: string
  readonly agentId: string
  readonly initialAxioms: SignedAgentAxiomSet
  readonly governancePolicy: AgentGovernancePolicy
  readonly createdAtMs?: number
  readonly initialLedgerStateRoot?: string | null
}

export interface AppendVerifiedAgentTurnOptions {
  readonly cas: ContentAddressedStore
  readonly session: AgentSession
  readonly governancePolicy: AgentGovernancePolicy
  readonly action: AgentAction
  readonly stateContext?: Omit<AgentStateContext, 'epochSpendSoFar'>
  readonly strict?: boolean
  readonly evaluatedAtMs?: number
}

export type AppendVerifiedAgentTurnResult =
  | {
      readonly ok: true
      readonly session: AgentSession
      readonly turn: AgentSessionTurn
      readonly conformance: AxiomConformanceCertificate
      readonly violations: readonly []
    }
  | {
      readonly ok: false
      readonly session: AgentSession
      readonly turn: null
      readonly conformance: AxiomConformanceCertificate
      readonly violations: readonly AxiomViolation[]
    }

export interface VerifyAgentSessionOptions {
  readonly cas?: ContentAddressedStore
  readonly governancePolicy?: AgentGovernancePolicy
  readonly stateContext?: Omit<AgentStateContext, 'epochSpendSoFar'>
}

export interface VerifyAgentSessionResult {
  readonly ok: boolean
  readonly errors: readonly string[]
  readonly verifiedTurns: number
  readonly sessionRoot: string | null
  readonly headTurnHash: string | null
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function axiomError(
  code: string,
  message: string,
  extra?: { readonly violations?: readonly AxiomViolation[]; readonly conformance?: AxiomConformanceCertificate },
): Error & {
  code: string
  violations?: readonly AxiomViolation[]
  conformance?: AxiomConformanceCertificate
} {
  return Object.assign(new Error(`${code}: ${message}`), {
    code,
    ...(extra?.violations !== undefined ? { violations: extra.violations } : {}),
    ...(extra?.conformance !== undefined ? { conformance: extra.conformance } : {}),
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function assuranceRank(tier: AgentAssuranceTier): number {
  return ASSURANCE_TIERS.indexOf(tier)
}

function maxAssurance(a: AgentAssuranceTier, b: AgentAssuranceTier): AgentAssuranceTier {
  return assuranceRank(b) > assuranceRank(a) ? b : a
}

function isElevatedAssuranceTier(tier: AgentAssuranceTier): boolean {
  return tier === 'build-quorum' || tier === 'tee-attested' || tier === 'zk-proven'
}

function isAssuranceTier(value: unknown): value is AgentAssuranceTier {
  return typeof value === 'string' && (ASSURANCE_TIERS as readonly string[]).includes(value)
}

function isRequiredAssuranceTier(value: unknown): value is RequiredAssuranceTier {
  return typeof value === 'string' && (REQUIRED_ASSURANCE_TIERS as readonly string[]).includes(value)
}

function isInferenceMode(value: unknown): value is AgentInferenceMode {
  return typeof value === 'string' && (INFERENCE_MODES as readonly string[]).includes(value)
}

function assertPositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw axiomError('AXIOM_SPEC_INVALID', `${field} must be a positive safe integer`)
  }
  return value
}

function assertNonNegativeAmountString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !NON_NEGATIVE_INT_RE.test(value)) {
    throw axiomError('AXIOM_SPEC_INVALID', `${field} must be a non-negative integer string`)
  }
  return value
}

function normalizePosixPath(rawPath: string): string {
  const trailingSlash = rawPath.length > 1 && rawPath.endsWith('/')
  const parts = rawPath.split('/')
  const resolved: string[] = []
  for (const seg of parts) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      resolved.pop()
      continue
    }
    resolved.push(seg)
  }
  const joined = '/' + resolved.join('/')
  if (joined === '/') return '/'
  return trailingSlash ? `${joined}/` : joined
}

function assertPathRule(rawPath: unknown, field: string): string {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || rawPath.includes('\0')) {
    throw axiomError('AXIOM_SPEC_INVALID', `${field} must be an absolute path starting with "/"`)
  }
  return normalizePosixPath(rawPath)
}

function pathMatchesPrefix(rawTargetPath: string, rawRulePrefix: string): boolean {
  const target = normalizePosixPath(rawTargetPath)
  const rule = normalizePosixPath(rawRulePrefix)
  if (rule === '/') return target.startsWith('/')
  const targetNoTrail = target.length > 1 && target.endsWith('/') ? target.slice(0, -1) : target
  const ruleNoTrail = rule.length > 1 && rule.endsWith('/') ? rule.slice(0, -1) : rule
  return targetNoTrail === ruleNoTrail || targetNoTrail.startsWith(`${ruleNoTrail}/`)
}

function normalizeStringArray(values: readonly string[], field: string, assertItem?: (v: string, f: string) => string): readonly string[] {
  if (!Array.isArray(values)) {
    throw axiomError('AXIOM_SPEC_INVALID', `${field} must be an array`)
  }
  const out: string[] = []
  for (let i = 0; i < values.length; i++) {
    const item = values[i]
    if (!isNonEmptyString(item)) {
      throw axiomError('AXIOM_SPEC_INVALID', `${field}[${i}] must be a non-empty string`)
    }
    out.push(assertItem ? assertItem(item, `${field}[${i}]`) : item)
  }
  return out
}

function normalizeAmountRecord(
  record: Readonly<Record<string, string>> | undefined,
  field: string,
): Readonly<Record<string, string>> | undefined {
  if (record === undefined) return undefined
  if (!isRecord(record)) {
    throw axiomError('AXIOM_SPEC_INVALID', `${field} must be an object`)
  }
  const out: Record<string, string> = {}
  for (const asset of Object.keys(record).sort(compareCodeUnits)) {
    if (!isNonEmptyString(asset)) {
      throw axiomError('AXIOM_SPEC_INVALID', `${field} contains empty asset key`)
    }
    out[asset] = assertNonNegativeAmountString(record[asset], `${field}.${asset}`)
  }
  return out
}

function normalizeCoApprovalRecord(
  record: Readonly<Record<string, CoApprovalRule>> | undefined,
  field: string,
): Readonly<Record<string, CoApprovalRule>> | undefined {
  if (record === undefined) return undefined
  if (!isRecord(record)) {
    throw axiomError('AXIOM_SPEC_INVALID', `${field} must be an object`)
  }
  const out: Record<string, CoApprovalRule> = {}
  for (const asset of Object.keys(record).sort(compareCodeUnits)) {
    if (!isNonEmptyString(asset)) {
      throw axiomError('AXIOM_SPEC_INVALID', `${field} contains empty asset key`)
    }
    const rawRule = record[asset]
    if (!isRecord(rawRule)) {
      throw axiomError('AXIOM_SPEC_INVALID', `${field}.${asset} must be an object`)
    }
    const amount = assertNonNegativeAmountString(rawRule.amount, `${field}.${asset}.amount`)
    const mode = rawRule.mode
    if (mode !== 'quorum' && mode !== 'zk-seat') {
      throw axiomError('AXIOM_SPEC_INVALID', `${field}.${asset}.mode must be "quorum" or "zk-seat"`)
    }
    out[asset] = { amount, mode }
  }
  return out
}

function normalizeAndValidateAxiomSet(spec: AgentAxiomSetSpec | AgentAxiomSet): AgentAxiomSet {
  if (!isRecord(spec)) {
    throw axiomError('AXIOM_SPEC_INVALID', 'axiom spec must be an object')
  }
  if (spec.format !== undefined && spec.format !== AGENT_AXIOMS_FORMAT) {
    throw axiomError('AXIOM_SPEC_INVALID', `unexpected format: ${String(spec.format)}`)
  }
  const version = assertPositiveInt(spec.version, 'version')
  const prevAxiomsRoot = spec.prevAxiomsRoot ?? null
  if (prevAxiomsRoot !== null) {
    if (typeof prevAxiomsRoot !== 'string' || tryParseCasRef(prevAxiomsRoot) === null) {
      throw axiomError('AXIOM_SPEC_INVALID', 'prevAxiomsRoot must be null or a valid cas:sha256-<64-hex> ref')
    }
  }
  if (typeof spec.effectiveAtMs !== 'number' || !Number.isFinite(spec.effectiveAtMs) || spec.effectiveAtMs < 0) {
    throw axiomError('AXIOM_SPEC_INVALID', 'effectiveAtMs must be a non-negative finite number')
  }

  // Execution axioms
  if (!isRecord(spec.execution)) {
    throw axiomError('AXIOM_SPEC_INVALID', 'execution axioms are required')
  }
  const minAssurance = spec.execution.minAssurance ?? 'signed'
  if (!isRequiredAssuranceTier(minAssurance)) {
    throw axiomError('AXIOM_SPEC_INVALID', `invalid execution.minAssurance: ${String(minAssurance)}`)
  }
  const maxFuelPerAction = assertPositiveInt(spec.execution.maxFuelPerAction, 'execution.maxFuelPerAction')
  const maxMemoryBytes = assertPositiveInt(spec.execution.maxMemoryBytes, 'execution.maxMemoryBytes')
  const requireProvableOutcome = spec.execution.requireProvableOutcome ?? true
  if (typeof requireProvableOutcome !== 'boolean') {
    throw axiomError('AXIOM_SPEC_INVALID', 'execution.requireProvableOutcome must be a boolean')
  }
  let allowedEnvRoots: readonly string[] | undefined
  if (spec.execution.allowedEnvRoots !== undefined) {
    allowedEnvRoots = normalizeStringArray(spec.execution.allowedEnvRoots, 'execution.allowedEnvRoots', (ref, f) => {
      if (tryParseCasRef(ref) === null) {
        throw axiomError('AXIOM_SPEC_INVALID', `${f} must be a valid cas:sha256-<64-hex> ref`)
      }
      return ref
    })
  }
  const allowWritePaths = normalizeStringArray(spec.execution.allowWritePaths, 'execution.allowWritePaths', assertPathRule)
  const denyWritePaths = normalizeStringArray(spec.execution.denyWritePaths ?? [], 'execution.denyWritePaths', assertPathRule)
  const allowTopics = normalizeStringArray(spec.execution.allowTopics, 'execution.allowTopics')

  const execution: AgentExecutionAxioms = {
    ...(allowedEnvRoots !== undefined ? { allowedEnvRoots } : {}),
    minAssurance,
    maxFuelPerAction,
    maxMemoryBytes,
    requireProvableOutcome,
    allowWritePaths,
    denyWritePaths,
    allowTopics,
  }

  // Ledger axioms
  const rawLedger = spec.ledger ?? {}
  if (!isRecord(rawLedger)) {
    throw axiomError('AXIOM_SPEC_INVALID', 'ledger axioms must be an object')
  }
  const requireBalanced = rawLedger.requireBalanced ?? true
  const denyOverdraft = rawLedger.denyOverdraft ?? true
  if (typeof requireBalanced !== 'boolean') {
    throw axiomError('AXIOM_SPEC_INVALID', 'ledger.requireBalanced must be a boolean')
  }
  if (typeof denyOverdraft !== 'boolean') {
    throw axiomError('AXIOM_SPEC_INVALID', 'ledger.denyOverdraft must be a boolean')
  }
  const allowNegativeAccounts = rawLedger.allowNegativeAccounts !== undefined
    ? normalizeStringArray(rawLedger.allowNegativeAccounts, 'ledger.allowNegativeAccounts')
    : undefined
  const maxSpendPerTx = normalizeAmountRecord(rawLedger.maxSpendPerTx, 'ledger.maxSpendPerTx')
  const maxSpendPerEpoch = normalizeAmountRecord(rawLedger.maxSpendPerEpoch, 'ledger.maxSpendPerEpoch')
  const allowedCounterparties = rawLedger.allowedCounterparties !== undefined
    ? normalizeStringArray(rawLedger.allowedCounterparties, 'ledger.allowedCounterparties')
    : undefined
  const allowedSourceAccounts = rawLedger.allowedSourceAccounts !== undefined
    ? normalizeStringArray(rawLedger.allowedSourceAccounts, 'ledger.allowedSourceAccounts')
    : undefined
  const requireCoApprovalAbove = normalizeCoApprovalRecord(
    rawLedger.requireCoApprovalAbove,
    'ledger.requireCoApprovalAbove',
  )

  const ledger: AgentLedgerAxioms = {
    requireBalanced,
    denyOverdraft,
    ...(allowNegativeAccounts !== undefined ? { allowNegativeAccounts } : {}),
    ...(maxSpendPerTx !== undefined ? { maxSpendPerTx } : {}),
    ...(maxSpendPerEpoch !== undefined ? { maxSpendPerEpoch } : {}),
    ...(allowedCounterparties !== undefined ? { allowedCounterparties } : {}),
    ...(allowedSourceAccounts !== undefined ? { allowedSourceAccounts } : {}),
    ...(requireCoApprovalAbove !== undefined ? { requireCoApprovalAbove } : {}),
  }

  // Inference axioms
  const rawInference = spec.inference ?? {}
  if (!isRecord(rawInference)) {
    throw axiomError('AXIOM_SPEC_INVALID', 'inference axioms must be an object')
  }
  const requireInferenceProof = rawInference.requireInferenceProof ?? false
  const requireRedactedCredentials = rawInference.requireRedactedCredentials ?? true
  if (typeof requireInferenceProof !== 'boolean') {
    throw axiomError('AXIOM_SPEC_INVALID', 'inference.requireInferenceProof must be a boolean')
  }
  if (typeof requireRedactedCredentials !== 'boolean') {
    throw axiomError('AXIOM_SPEC_INVALID', 'inference.requireRedactedCredentials must be a boolean')
  }
  let allowedInferenceModes: readonly AgentInferenceMode[] | undefined
  if (rawInference.allowedInferenceModes !== undefined) {
    if (!Array.isArray(rawInference.allowedInferenceModes) || rawInference.allowedInferenceModes.length === 0) {
      throw axiomError('AXIOM_SPEC_INVALID', 'inference.allowedInferenceModes must be a non-empty array')
    }
    const modes: AgentInferenceMode[] = []
    for (let i = 0; i < rawInference.allowedInferenceModes.length; i++) {
      const m = rawInference.allowedInferenceModes[i]
      if (!isInferenceMode(m)) {
        throw axiomError('AXIOM_SPEC_INVALID', `inference.allowedInferenceModes[${i}] must be "zktls" or "tee"`)
      }
      if (!modes.includes(m)) modes.push(m)
    }
    allowedInferenceModes = modes
  }

  const inference: AgentInferenceAxioms = {
    requireInferenceProof,
    ...(allowedInferenceModes !== undefined ? { allowedInferenceModes } : {}),
    requireRedactedCredentials,
  }

  // Custom Wasm predicates
  let customWasmPredicates: readonly CustomWasmPredicate[] | undefined
  if (spec.customWasmPredicates !== undefined) {
    if (!Array.isArray(spec.customWasmPredicates)) {
      throw axiomError('AXIOM_SPEC_INVALID', 'customWasmPredicates must be an array')
    }
    const seenNames = new Set<string>()
    const predicates: CustomWasmPredicate[] = []
    for (let i = 0; i < spec.customWasmPredicates.length; i++) {
      const p = spec.customWasmPredicates[i]
      if (!isRecord(p)) {
        throw axiomError('AXIOM_SPEC_INVALID', `customWasmPredicates[${i}] must be an object`)
      }
      if (!isNonEmptyString(p.name)) {
        throw axiomError('AXIOM_SPEC_INVALID', `customWasmPredicates[${i}].name must be a non-empty string`)
      }
      if (seenNames.has(p.name)) {
        throw axiomError('AXIOM_SPEC_INVALID', `duplicate customWasmPredicate name "${p.name}"`)
      }
      seenNames.add(p.name)
      if (typeof p.moduleRef !== 'string' || tryParseCasRef(p.moduleRef) === null) {
        throw axiomError('AXIOM_SPEC_INVALID', `customWasmPredicates[${i}].moduleRef must be a valid cas:sha256-<64-hex> ref`)
      }
      const maxFuel = p.maxFuel !== undefined
        ? assertPositiveInt(p.maxFuel, `customWasmPredicates[${i}].maxFuel`)
        : undefined
      predicates.push({
        name: p.name,
        moduleRef: p.moduleRef,
        ...(maxFuel !== undefined ? { maxFuel } : {}),
      })
    }
    customWasmPredicates = predicates
  }

  return {
    format: AGENT_AXIOMS_FORMAT,
    version,
    prevAxiomsRoot,
    effectiveAtMs: spec.effectiveAtMs,
    execution,
    ledger,
    inference,
    ...(customWasmPredicates !== undefined ? { customWasmPredicates } : {}),
  }
}

function governanceStatement(axiomsRoot: string, version: number, prevAxiomsRoot: string | null) {
  return {
    format: AGENT_AXIOMS_FORMAT,
    axiomsRoot,
    version,
    prevAxiomsRoot,
  }
}

function normalizeEpochSpendInput(
  raw: Readonly<Record<string, bigint | string>> | undefined,
): Map<string, bigint> {
  const out = new Map<string, bigint>()
  if (!raw) return out
  for (const asset of Object.keys(raw).sort(compareCodeUnits)) {
    const val = raw[asset]
    if (val === undefined) continue
    if (typeof val === 'bigint') {
      if (val < 0n) throw axiomError('AXIOM_EPOCH_SPEND_INVALID', `epochSpendSoFar.${asset} must be non-negative`)
      out.set(asset, val)
    } else if (typeof val === 'string' && NON_NEGATIVE_INT_RE.test(val)) {
      out.set(asset, BigInt(val))
    } else {
      throw axiomError('AXIOM_EPOCH_SPEND_INVALID', `epochSpendSoFar.${asset} must be a non-negative integer`)
    }
  }
  return out
}

function spendMapToRecord(map: ReadonlyMap<string, bigint>): Readonly<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const asset of [...map.keys()].sort(compareCodeUnits)) {
    const v = map.get(asset)
    if (v !== undefined) out[asset] = v.toString(10)
  }
  return out
}

const RECEIPT_PATH_ARG_KEYS = ['path', 'to', 'dest', 'target', 'file', 'from', 'source'] as const

function extractPathsFromReceipt(receipt: VerifiableExecutionReceipt): string[] {
  const paths: string[] = []
  const commands = receipt.transcript?.stagedWrites?.commands
  if (!Array.isArray(commands)) return paths
  for (const cmd of commands) {
    if (!isRecord(cmd) || !isRecord(cmd.arguments)) continue
    const args = cmd.arguments
    for (const key of RECEIPT_PATH_ARG_KEYS) {
      const value = args[key]
      if (typeof value === 'string' && value.length > 0) {
        paths.push(value)
      }
    }
  }
  return paths
}

function extractTopicsFromReceipt(receipt: VerifiableExecutionReceipt): string[] {
  const writes = receipt.transcript?.stagedWrites?.writes
  if (!isRecord(writes)) return []
  return Object.keys(writes).filter(t => {
    const entries = writes[t]
    return Array.isArray(entries) && entries.length > 0
  })
}

function isTranscriptProvableOutcome(transcript: VerifiableTranscript): boolean {
  if (!isRecord(transcript) || !isRecord(transcript.output) || !isRecord(transcript.stagedWrites)) {
    return false
  }
  if (transcript.output.rejected !== undefined) return false
  if (transcript.output.stdoutRef !== undefined) return false
  if (transcript.output.stderrRef !== undefined) return false
  if (!Array.isArray(transcript.stagedWrites.commands)) return false
  for (const cmd of transcript.stagedWrites.commands) {
    if (
      isRecord(cmd) &&
      cmd.command === 'writeFile' &&
      isRecord(cmd.arguments) &&
      typeof cmd.arguments.casRef === 'string'
    ) {
      return false
    }
  }
  return true
}

function checkToolReceiptConsistency(receipt: VerifiableExecutionReceipt): {
  readonly consistent: boolean
  readonly fuelSafe: boolean
  readonly memorySafe: boolean
  readonly receiptMemory: number
} {
  if (
    !isRecord(receipt) ||
    !isRecord(receipt.statement) ||
    !isRecord(receipt.transcript) ||
    !isRecord(receipt.output) ||
    !isRecord(receipt.transcript.output) ||
    !isRecord(receipt.transcript.stagedWrites) ||
    !isRecord(receipt.admissionReport)
  ) {
    return { consistent: false, fuelSafe: false, memorySafe: false, receiptMemory: Number.POSITIVE_INFINITY }
  }

  const fuelSafe =
    Number.isSafeInteger(receipt.fuelUsed) &&
    receipt.fuelUsed >= 0 &&
    Number.isSafeInteger(receipt.statement.fuelUsed) &&
    receipt.statement.fuelUsed === receipt.fuelUsed

  const memorySafe =
    Number.isSafeInteger(receipt.statement.maxMemoryBytes) &&
    receipt.statement.maxMemoryBytes >= 0 &&
    Number.isSafeInteger(receipt.admissionReport.maxMemoryBytes) &&
    receipt.admissionReport.maxMemoryBytes >= 0

  const receiptMemory = memorySafe
    ? Math.max(receipt.statement.maxMemoryBytes, receipt.admissionReport.maxMemoryBytes)
    : Number.POSITIVE_INFINITY

  const stagedWritesMatch =
    Array.isArray(receipt.output.commands) &&
    isRecord(receipt.output.writes) &&
    Array.isArray(receipt.transcript.stagedWrites.commands) &&
    isRecord(receipt.transcript.stagedWrites.writes) &&
    canonicalJson(receipt.output.commands) === canonicalJson(receipt.transcript.stagedWrites.commands) &&
    canonicalJson(receipt.output.writes) === canonicalJson(receipt.transcript.stagedWrites.writes)

  const outputMatches =
    receipt.output.stdout === receipt.transcript.output.stdout &&
    receipt.output.stderr === receipt.transcript.output.stderr &&
    (receipt.output.stdoutRef ?? undefined) === (receipt.transcript.output.stdoutRef ?? undefined) &&
    (receipt.output.stderrRef ?? undefined) === (receipt.transcript.output.stderrRef ?? undefined) &&
    receipt.output.exitCode === receipt.transcript.output.exitCode &&
    receipt.output.signal === receipt.transcript.output.signal &&
    receipt.output.rejected === receipt.transcript.output.rejected

  const statementMatches =
    receipt.transcript.moduleRef === receipt.moduleRef &&
    receipt.transcript.envRoot === receipt.envRoot &&
    receipt.statement.moduleRef === receipt.moduleRef &&
    receipt.statement.envRoot === receipt.envRoot &&
    receipt.statement.transcriptDigest === receipt.transcript.transcriptDigest &&
    receipt.statement.outputDigest === receipt.transcript.outputDigest &&
    receipt.statement.readsMerkleRoot === receipt.transcript.readsMerkleRoot &&
    receipt.statement.postStateMerkleRoot === receipt.transcript.postStateMerkleRoot &&
    receipt.statement.preStateDigest === receipt.transcript.preStateDigest &&
    receipt.statement.inputDigest === receipt.transcript.inputDigest &&
    receipt.statement.exitCode === receipt.transcript.output.exitCode

  return {
    consistent: fuelSafe && memorySafe && stagedWritesMatch && outputMatches && statementMatches,
    fuelSafe,
    memorySafe,
    receiptMemory,
  }
}

function collectActionZkSeatNullifiers(action: AgentAction): readonly string[] {
  const nullifiers: string[] = []
  const proofs: AnonymousExecutionProof[] = []
  if (action.coApproval?.kind === 'zk-seat' && isRecord(action.coApproval.proof)) {
    proofs.push(action.coApproval.proof)
  }
  if (action.assuranceEvidence?.zkSeatProof && isRecord(action.assuranceEvidence.zkSeatProof)) {
    proofs.push(action.assuranceEvidence.zkSeatProof)
  }
  for (const proof of proofs) {
    if (typeof proof.markHex === 'string' && proof.markHex.length > 0) {
      nullifiers.push(`mark:${proof.markHex}`)
    }
    if (typeof proof.pseudonymUuid === 'string' && proof.pseudonymUuid.length > 0) {
      nullifiers.push(`uuid:${proof.pseudonymUuid}`)
    }
  }
  return nullifiers
}

function buildTurnMerkleEntries(turns: readonly AgentSessionTurn[]): Record<string, unknown> {
  const entries: Record<string, unknown> = {}
  for (const turn of turns) {
    const key = `turn:${String(turn.turnIndex).padStart(8, '0')}`
    entries[key] = {
      turnIndex: turn.turnIndex,
      prevTurnHash: turn.prevTurnHash,
      axiomsRoot: turn.axiomsRoot,
      axiomsVersion: turn.axiomsVersion,
      actionDigest: turn.actionDigest,
      conformanceDigest: turn.conformanceDigest,
      turnHash: turn.turnHash,
    }
  }
  return entries
}

// ---------------------------------------------------------------------------
// 1. Live On-Log Agent Axiom Set (`chronolog-agent-axioms/v1`)
// ---------------------------------------------------------------------------

/**
 * Validate every rule of `spec`, store the canonical `chronolog-agent-axioms/v1` document in `cas`
 * via `putBlobDag`, and sign an ML-DSA-65 governance `QuorumCertificate` over
 * `{ format, axiomsRoot, version, prevAxiomsRoot }`.
 */
export async function createAgentAxiomSet(
  cas: ContentAddressedStore,
  spec: AgentAxiomSetSpec,
  governanceSigners: readonly QuorumSigner[],
): Promise<SignedAgentAxiomSet> {
  if (!Array.isArray(governanceSigners) || governanceSigners.length === 0) {
    throw axiomError('AXIOM_GOVERNANCE_SIGNERS_REQUIRED', 'at least one governance signer is required')
  }
  const axioms = normalizeAndValidateAxiomSet(spec)
  const partition: CasPartition = spec.partition ?? 'public'
  const canonicalBytes = encoder.encode(canonicalJson(axioms))
  const stored = await putBlobDag(cas, canonicalBytes, partition)
  const axiomsRoot = casRef(stored.hash)

  const governanceCert = await createQuorumCertificate({
    domain: AGENT_AXIOMS_FORMAT,
    statement: governanceStatement(axiomsRoot, axioms.version, axioms.prevAxiomsRoot),
    signers: governanceSigners,
  })

  return {
    format: AGENT_AXIOMS_FORMAT,
    axiomsRoot,
    axioms,
    governanceCert,
  }
}

async function verifyAxiomSetCore(
  cas: ContentAddressedStore | null,
  signedAxioms: SignedAgentAxiomSet,
  policy: AgentGovernancePolicy,
): Promise<VerifyAgentAxiomSetResult> {
  const fail = (
    code: string,
    reason: string,
    axiomsRoot: string | null = null,
    version: number | null = null,
  ): VerifyAgentAxiomSetResult => ({
    ok: false,
    code,
    reason,
    axiomsRoot,
    version,
    validGovernors: [],
  })

  if (!isRecord(signedAxioms) || signedAxioms.format !== AGENT_AXIOMS_FORMAT) {
    return fail('AXIOM_FORMAT_INVALID', `expected format ${AGENT_AXIOMS_FORMAT}`)
  }
  if (typeof signedAxioms.axiomsRoot !== 'string' || tryParseCasRef(signedAxioms.axiomsRoot) === null) {
    return fail('AXIOM_ROOT_INVALID', 'axiomsRoot must be a valid cas:sha256-<64-hex> reference')
  }

  let normalized: AgentAxiomSet
  try {
    normalized = normalizeAndValidateAxiomSet(signedAxioms.axioms)
  } catch (err) {
    return fail(
      'AXIOM_SPEC_INVALID',
      err instanceof Error ? err.message : String(err),
      signedAxioms.axiomsRoot,
    )
  }

  const expectedCanonicalBytes = encoder.encode(canonicalJson(normalized))
  const recomputedRoot = casRef(computeBlobDagHash(expectedCanonicalBytes))
  if (recomputedRoot !== signedAxioms.axiomsRoot) {
    return fail(
      'AXIOM_DIGEST_MISMATCH',
      `canonical axioms hash ${recomputedRoot} does not match declared axiomsRoot ${signedAxioms.axiomsRoot}`,
      signedAxioms.axiomsRoot,
      normalized.version,
    )
  }

  if (cas !== null) {
    const partition = policy.partition ?? 'any'
    const storedBytes = await readBlobDag(cas, parseCasRef(signedAxioms.axiomsRoot), partition)
    if (storedBytes === null) {
      return fail(
        'AXIOM_NOT_IN_CAS',
        `axioms blob ${signedAxioms.axiomsRoot} not found in CAS`,
        signedAxioms.axiomsRoot,
        normalized.version,
      )
    }
    if (!bytesEqual(storedBytes, expectedCanonicalBytes)) {
      let decodedInfo = 'byte mismatch'
      try {
        const parsed = JSON.parse(decoder.decode(storedBytes))
        if (canonicalJson(parsed) !== canonicalJson(normalized)) {
          decodedInfo = 'canonical JSON mismatch with CAS blob'
        }
      } catch {
        decodedInfo = 'CAS blob is not valid JSON'
      }
      return fail(
        'AXIOM_CAS_CONTENT_MISMATCH',
        `CAS blob for ${signedAxioms.axiomsRoot} does not match signed axioms (${decodedInfo})`,
        signedAxioms.axiomsRoot,
        normalized.version,
      )
    }
  }

  if (policy.minVersion !== undefined && normalized.version < policy.minVersion) {
    return fail(
      'AXIOM_VERSION_NOT_MONOTONIC',
      `axiom version ${normalized.version} is below required minimum ${policy.minVersion}`,
      signedAxioms.axiomsRoot,
      normalized.version,
    )
  }

  if (policy.expectedPrevRoot !== undefined && normalized.prevAxiomsRoot !== policy.expectedPrevRoot) {
    return fail(
      'AXIOM_PREV_ROOT_MISMATCH',
      `expected prevAxiomsRoot ${String(policy.expectedPrevRoot)}, got ${String(normalized.prevAxiomsRoot)}`,
      signedAxioms.axiomsRoot,
      normalized.version,
    )
  }

  let quorumRes
  try {
    quorumRes = await verifyQuorumCertificate(signedAxioms.governanceCert, {
      expectedDomain: AGENT_AXIOMS_FORMAT,
      expectedStatement: governanceStatement(
        signedAxioms.axiomsRoot,
        normalized.version,
        normalized.prevAxiomsRoot,
      ),
      trustedPrincipals: policy.trustedGovernors,
      threshold: policy.threshold,
    })
  } catch (err) {
    return fail(
      'AXIOM_GOVERNANCE_POLICY_INVALID',
      err instanceof Error ? err.message : String(err),
      signedAxioms.axiomsRoot,
      normalized.version,
    )
  }

  if (!quorumRes.ok) {
    return fail(
      'AXIOM_GOVERNANCE_QUORUM_INVALID',
      `governance quorum verification failed: ${quorumRes.reason ?? 'unknown'}`,
      signedAxioms.axiomsRoot,
      normalized.version,
    )
  }

  return {
    ok: true,
    code: null,
    reason: null,
    axiomsRoot: signedAxioms.axiomsRoot,
    version: normalized.version,
    validGovernors: quorumRes.validSigners,
  }
}

/**
 * Verify a signed `chronolog-agent-axioms/v1` set:
 * - CAS blob existence and exact canonical digest match
 * - ML-DSA-65 governance quorum signature over `{ format, axiomsRoot, version, prevAxiomsRoot }`
 * - Monotonic version and optional `expectedPrevRoot` hash-chain linkage
 */
export async function verifyAgentAxiomSet(
  cas: ContentAddressedStore,
  signedAxioms: SignedAgentAxiomSet,
  policy: AgentGovernancePolicy,
): Promise<VerifyAgentAxiomSetResult> {
  return verifyAxiomSetCore(cas, signedAxioms, policy)
}

// ---------------------------------------------------------------------------
// 2. Canonical Action Digest, Co-Approval Helper & Conformance Evaluator
// ---------------------------------------------------------------------------

/**
 * Compute the canonical SHA-256 digest of an `AgentAction` (excluding `coApproval` so co-approvers
 * can sign or zk-seat prove authorization over the exact action digest without circularity).
 */
export async function computeAgentActionDigest(action: AgentAction): Promise<string> {
  const payload = {
    agentId: action.agentId,
    actionId: action.actionId,
    timestampMs: action.timestampMs,
    workspaceRoot: action.workspaceRoot,
    envRoot: action.envRoot ?? null,
    ledgerStateRoot: action.ledgerStateRoot ?? null,
    assuranceTier: action.assuranceTier ?? null,
    wrotePaths: [...(action.wrotePaths ?? [])].map(normalizePosixPath).sort(compareCodeUnits),
    wroteTopics: [...(action.wroteTopics ?? [])].sort(compareCodeUnits),
    toolReceiptDigests: (action.toolReceipts ?? []).map(r => r.statement.transcriptDigest),
    ledgerCommitmentDigest: action.ledgerTransition?.commitmentDigest ?? null,
    inferenceDigest: action.inferenceReceipt === undefined
      ? null
      : action.inferenceReceipt.kind === 'zktls'
        ? {
            kind: 'zktls',
            requestDigest: action.inferenceReceipt.receipt.receipt.requestDigest,
            responseSha256: action.inferenceReceipt.receipt.originProof.responseSha256,
          }
        : {
            kind: 'tee',
            reportData: action.inferenceReceipt.quote.reportData,
            measurement: action.inferenceReceipt.quote.measurement,
          },
  }
  return sha256Hex(ACTION_DIGEST_DOMAIN + canonicalJson(payload))
}

/**
 * Convenience helper to sign a post-quantum ML-DSA-65 co-approval `QuorumCertificate` bound to
 * `(actionDigest, axiomsRoot)`.
 */
export async function createAgentCoApproval(
  action: AgentAction,
  axiomsRoot: string,
  signers: readonly QuorumSigner[],
): Promise<Extract<AgentCoApproval, { readonly kind: 'quorum' }>> {
  const actionDigest = await computeAgentActionDigest(action)
  const cert = await createQuorumCertificate({
    domain: AGENT_CO_APPROVAL_DOMAIN,
    statement: {
      actionDigest,
      actionId: action.actionId,
      agentId: action.agentId,
      axiomsRoot,
    },
    signers,
  })
  return { kind: 'quorum', cert }
}

/** Recompute the canonical SHA-256 digest of an `AxiomConformanceCertificate`. */
export async function computeConformanceCertificateDigest(
  cert: Omit<AxiomConformanceCertificate, 'certificateDigest'>,
): Promise<string> {
  const body = {
    format: cert.format,
    axiomsRoot: cert.axiomsRoot,
    axiomsVersion: cert.axiomsVersion,
    actionDigest: cert.actionDigest,
    verdict: cert.verdict,
    violations: cert.violations,
    updatedEpochSpend: cert.updatedEpochSpend,
    predicateReceiptDigests: cert.predicateReceipts.map(p => ({
      name: p.name,
      moduleRef: p.moduleRef,
      exitCode: p.exitCode,
      passed: p.passed,
      transcriptDigest: p.receipt.statement.transcriptDigest,
    })),
    evaluatedAtMs: cert.evaluatedAtMs,
  }
  return sha256Hex(CONFORMANCE_DIGEST_DOMAIN + canonicalJson(body))
}

async function buildConformanceCertificate(params: {
  readonly axiomsRoot: string
  readonly axiomsVersion: number
  readonly actionDigest: string
  readonly violations: readonly AxiomViolation[]
  readonly updatedEpochSpend: Readonly<Record<string, string>>
  readonly predicateReceipts: readonly PredicateExecutionRecord[]
  readonly evaluatedAtMs: number
}): Promise<AxiomConformanceCertificate> {
  const verdict: 'conforms' | 'violated' = params.violations.length === 0 ? 'conforms' : 'violated'
  const base: Omit<AxiomConformanceCertificate, 'certificateDigest'> = {
    format: AXIOM_CONFORMANCE_FORMAT,
    axiomsRoot: params.axiomsRoot,
    axiomsVersion: params.axiomsVersion,
    actionDigest: params.actionDigest,
    verdict,
    violations: params.violations,
    updatedEpochSpend: params.updatedEpochSpend,
    predicateReceipts: params.predicateReceipts,
    evaluatedAtMs: params.evaluatedAtMs,
  }
  const certificateDigest = await computeConformanceCertificateDigest(base)
  return { ...base, certificateDigest }
}

async function verifyQuorumCoApprovalCert(
  cert: QuorumCertificate,
  options: {
    readonly actionDigest: string
    readonly axiomsRoot: string
    readonly trustedPrincipals: readonly string[]
    readonly threshold: number
    readonly expectedDomain?: string
    readonly expectedStatement?: unknown
  },
): Promise<{ readonly ok: boolean; readonly validCount: number; readonly reason: string }> {
  const expectedDomain = options.expectedDomain ?? AGENT_CO_APPROVAL_DOMAIN
  let quorumOk = false
  let validCount = 0
  let quorumReason = 'unknown'
  try {
    const qRes = await verifyQuorumCertificate(cert, {
      expectedDomain,
      ...(options.expectedStatement !== undefined ? { expectedStatement: options.expectedStatement } : {}),
      trustedPrincipals: options.trustedPrincipals,
      threshold: options.threshold,
    })
    quorumOk = qRes.ok
    validCount = qRes.validSigners.length
    quorumReason = qRes.reason ?? ''
  } catch (err) {
    quorumOk = false
    quorumReason = err instanceof Error ? err.message : String(err)
  }

  // Strictly bind statement to both actionDigest and axiomsRoot unless caller explicitly supplied expectedStatement.
  if (quorumOk && options.expectedStatement === undefined) {
    const stmt = cert.statement
    const boundToAction =
      isRecord(stmt) &&
      stmt.actionDigest === options.actionDigest &&
      stmt.axiomsRoot === options.axiomsRoot
    if (!boundToAction) {
      quorumOk = false
      validCount = 0
      quorumReason = 'co-approval statement does not bind actionDigest and axiomsRoot'
    }
  }

  return { ok: quorumOk, validCount, reason: quorumReason }
}

async function verifyZkSeatCoApprovalProof(
  proof: AnonymousExecutionProof,
  options: {
    readonly actionDigest: string
    readonly zkPolicy: ZkSeatCoApprovalPolicy
  },
): Promise<{ readonly ok: boolean; readonly reason: string }> {
  const { zkPolicy, actionDigest } = options
  if (zkPolicy.challengeNonce !== undefined && zkPolicy.challengeNonce !== actionDigest) {
    return { ok: false, reason: 'challenge-nonce-not-bound-to-action' }
  }
  const rollLogId = zkPolicy.rollLogId ?? proof.purposeFields?.rollLogId ?? ''
  const depth = zkPolicy.depth ?? proof.depth
  const expectedScope = facetScopeHash(rollLogId, zkPolicy.place, zkPolicy.facetSlot)
  if (!bytesEqual(expectedScope, zkPolicy.scope)) {
    return { ok: false, reason: 'scope-mismatch' }
  }
  const zkRes = await verifyAnonymousExecutionRight(proof, {
    seatsRoot: zkPolicy.seatsRoot,
    depth,
    ...(zkPolicy.mode !== undefined ? { mode: zkPolicy.mode } : {}),
    cohortsMask: zkPolicy.cohortsMask,
    validAtMinute: zkPolicy.validAtMinute,
    ...(zkPolicy.secretBeforeMinute !== undefined ? { secretBeforeMinute: zkPolicy.secretBeforeMinute } : {}),
    ...(zkPolicy.memberSinceMaxMinute !== undefined ? { memberSinceMaxMinute: zkPolicy.memberSinceMaxMinute } : {}),
    ...(zkPolicy.runtime !== undefined ? { runtime: zkPolicy.runtime } : {}),
    purpose: {
      action: zkPolicy.action,
      rollLogId,
      place: zkPolicy.place,
      facetSlot: zkPolicy.facetSlot,
      devicePublicKeyHash: zkPolicy.devicePublicKeyHash,
      capsHash: zkPolicy.capsHash,
      seasonEndMs: zkPolicy.seasonEndMs,
      challengeNonce: actionDigest,
      ...(zkPolicy.targetDeviceKeyHash !== undefined ? { targetDeviceKeyHash: zkPolicy.targetDeviceKeyHash } : {}),
    },
  })
  return { ok: zkRes.ok, reason: zkRes.reason ?? 'unknown' }
}

function buildExpectedTeeInferenceBinding(
  action: AgentAction,
  actionDigest: string,
  stateContext: AgentStateContext,
): Partial<TeeReportBinding> | undefined {
  const expected: Partial<TeeReportBinding> = {
    ...(action.inferenceExpectedBinding ?? {}),
  }
  if (expected.envRoot === undefined && typeof action.envRoot === 'string' && action.envRoot.length > 0) {
    expected.envRoot = action.envRoot
  }
  if (stateContext.requireBoundInferenceNonce && expected.nonce === undefined) {
    const quoteNonce = action.inferenceReceipt?.kind === 'tee' ? action.inferenceReceipt.quote?.binding?.nonce : undefined
    expected.nonce = quoteNonce === action.actionId ? action.actionId : actionDigest
  }
  return Object.keys(expected).length > 0 ? expected : undefined
}

/**
 * Evaluate every active axiom in `signedAxioms` deterministically against `action` and
 * `stateContext`, emitting a canonical `chronolog-axiom-conformance/v1` certificate.
 */
export async function evaluateAgentAxioms({
  cas,
  signedAxioms,
  governancePolicy,
  action,
  stateContext = {},
  evaluatedAtMs,
}: EvaluateAgentAxiomsInput): Promise<AxiomConformanceCertificate> {
  const effectiveEvalTime = evaluatedAtMs ?? action.timestampMs
  const actionDigest = await computeAgentActionDigest(action)
  const violations: AxiomViolation[] = []
  const predicateReceipts: PredicateExecutionRecord[] = []

  const epochSpendMap = normalizeEpochSpendInput(stateContext.epochSpendSoFar)

  // 1. Verify signedAxioms governance quorum first (fail closed before trusting any rules/predicates).
  const govCheck = await verifyAgentAxiomSet(cas, signedAxioms, governancePolicy)
  if (!govCheck.ok) {
    violations.push({
      code: 'AXIOM_GOVERNANCE_INVALID',
      category: 'governance',
      message: govCheck.reason ?? 'axiom set governance verification failed',
      detail: {
        governanceCode: govCheck.code ?? 'UNKNOWN',
        axiomsRoot: signedAxioms?.axiomsRoot ?? '',
      },
    })
    return buildConformanceCertificate({
      axiomsRoot: signedAxioms?.axiomsRoot ?? '',
      axiomsVersion: signedAxioms?.axioms?.version ?? 0,
      actionDigest,
      violations,
      updatedEpochSpend: spendMapToRecord(epochSpendMap),
      predicateReceipts,
      evaluatedAtMs: effectiveEvalTime,
    })
  }

  const axioms = signedAxioms.axioms

  if (action.timestampMs < axioms.effectiveAtMs) {
    violations.push({
      code: 'AXIOM_NOT_YET_EFFECTIVE',
      category: 'governance',
      message: `action timestamp ${action.timestampMs} is earlier than axiom effectiveAtMs ${axioms.effectiveAtMs}`,
      detail: { timestampMs: action.timestampMs, effectiveAtMs: axioms.effectiveAtMs },
    })
  }

  // Track cryptographically verified assurance backing across all evidence sources.
  let backedAssurance: AgentAssuranceTier = 'unverified'
  const promoteBackedAssurance = (tier: AgentAssuranceTier) => {
    backedAssurance = maxAssurance(backedAssurance, tier)
  }

  // 2. Execution axioms (tool receipts, env roots, fuel/memory bounds, paths, topics)
  const allowedEnvSet = axioms.execution.allowedEnvRoots !== undefined
    ? new Set(axioms.execution.allowedEnvRoots)
    : null
  const toolReceipts = action.toolReceipts ?? []

  if (allowedEnvSet !== null) {
    if (action.envRoot !== undefined) {
      if (action.envRoot === null || !allowedEnvSet.has(action.envRoot)) {
        violations.push({
          code: 'AXIOM_ENV_ROOT_NOT_ALLOWED',
          category: 'execution',
          message: `action envRoot ${String(action.envRoot)} is not in allowedEnvRoots`,
          detail: { envRoot: action.envRoot },
        })
      }
    } else if (toolReceipts.length === 0) {
      violations.push({
        code: 'AXIOM_ENV_ROOT_NOT_ALLOWED',
        category: 'execution',
        message: 'allowedEnvRoots is enforced, but neither action.envRoot nor toolReceipts provided an envRoot',
      })
    }
  }

  const collectedPaths: string[] = [...(action.wrotePaths ?? [])]
  const collectedTopics: string[] = [...(action.wroteTopics ?? [])]
  let totalFuel = 0

  for (let i = 0; i < toolReceipts.length; i++) {
    const receipt = toolReceipts[i]
    if (!receipt) continue

    const consistency = checkToolReceiptConsistency(receipt)
    const transcriptCheck = isRecord(receipt.transcript)
      ? await verifyVerifiableTranscript(receipt.transcript, {
          expectModuleRef: receipt.moduleRef,
        })
      : { valid: false, errors: ['TRANSCRIPT_MISSING'] as readonly string[] }

    if (!transcriptCheck.valid || !consistency.consistent) {
      violations.push({
        code: 'AXIOM_RECEIPT_TRANSCRIPT_INVALID',
        category: 'execution',
        message: `toolReceipt[${i}] failed transcript/statement/output verification`,
        detail: {
          index: i,
          errors: [...transcriptCheck.errors, ...(consistency.consistent ? [] : ['RECEIPT_CONSISTENCY_MISMATCH'])],
        },
      })
    }

    if (allowedEnvSet !== null) {
      if (receipt.envRoot === null || !allowedEnvSet.has(receipt.envRoot)) {
        violations.push({
          code: 'AXIOM_ENV_ROOT_NOT_ALLOWED',
          category: 'execution',
          message: `toolReceipt[${i}] envRoot ${String(receipt.envRoot)} is not in allowedEnvRoots`,
          detail: { index: i, envRoot: receipt.envRoot },
        })
      }
    }

    if (consistency.fuelSafe) {
      totalFuel += receipt.fuelUsed
    } else {
      totalFuel = Number.POSITIVE_INFINITY
    }

    if (!consistency.memorySafe || consistency.receiptMemory > axioms.execution.maxMemoryBytes) {
      violations.push({
        code: 'AXIOM_MEMORY_EXCEEDED',
        category: 'execution',
        message: `toolReceipt[${i}] memory cap ${consistency.receiptMemory} exceeds axiom maxMemoryBytes ${axioms.execution.maxMemoryBytes}`,
        detail: {
          index: i,
          memoryBytes: Number.isFinite(consistency.receiptMemory) ? consistency.receiptMemory : -1,
          maxMemoryBytes: axioms.execution.maxMemoryBytes,
        },
      })
    }

    const transcriptProvable = isRecord(receipt.transcript) && isTranscriptProvableOutcome(receipt.transcript)
    if (axioms.execution.requireProvableOutcome && (!receipt.provableOutcome || !transcriptProvable)) {
      violations.push({
        code: 'AXIOM_OUTCOME_NOT_PROVABLE',
        category: 'execution',
        message: `toolReceipt[${i}] is not a provable outcome`,
        detail: {
          index: i,
          reasons: [
            ...(Array.isArray(receipt.nonProvableReasons) ? receipt.nonProvableReasons : []),
            ...(transcriptProvable ? [] : ['transcript_non_provable']),
          ],
        },
      })
    }

    collectedPaths.push(...extractPathsFromReceipt(receipt))
    collectedTopics.push(...extractTopicsFromReceipt(receipt))
  }

  if (!Number.isSafeInteger(totalFuel) || totalFuel > axioms.execution.maxFuelPerAction) {
    violations.push({
      code: 'AXIOM_FUEL_EXCEEDED',
      category: 'execution',
      message: `total fuel ${totalFuel} exceeds axiom maxFuelPerAction ${axioms.execution.maxFuelPerAction}`,
      detail: {
        totalFuel: Number.isFinite(totalFuel) ? totalFuel : -1,
        maxFuelPerAction: axioms.execution.maxFuelPerAction,
      },
    })
  }

  const validRawPaths: string[] = []
  for (const rawPath of collectedPaths) {
    if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || rawPath.includes('\0')) {
      violations.push({
        code: 'AXIOM_PATH_INVALID',
        category: 'execution',
        message: `invalid write path "${String(rawPath)}": must start with "/" and contain no NUL bytes`,
        detail: { path: String(rawPath) },
      })
      continue
    }
    validRawPaths.push(rawPath)
  }

  const normalizedUniquePaths = [...new Set(validRawPaths.map(normalizePosixPath))].sort(compareCodeUnits)
  for (const wrotePath of normalizedUniquePaths) {
    const matchedDeny = axioms.execution.denyWritePaths.find(prefix => pathMatchesPrefix(wrotePath, prefix))
    if (matchedDeny !== undefined) {
      violations.push({
        code: 'AXIOM_PATH_DENIED',
        category: 'execution',
        message: `write to "${wrotePath}" matches denied path prefix "${matchedDeny}"`,
        detail: { path: wrotePath, deniedPrefix: matchedDeny },
      })
      continue
    }
    // Fail closed: allowWritePaths: [] is deny-all.
    const matchedAllow = axioms.execution.allowWritePaths.some(prefix => pathMatchesPrefix(wrotePath, prefix))
    if (!matchedAllow) {
      violations.push({
        code: 'AXIOM_PATH_NOT_ALLOWED',
        category: 'execution',
        message: `write to "${wrotePath}" is outside allowWritePaths`,
        detail: { path: wrotePath },
      })
    }
  }

  const allowedTopicsSet = new Set(axioms.execution.allowTopics)
  const uniqueTopics = [...new Set(collectedTopics)].sort(compareCodeUnits)
  for (const topic of uniqueTopics) {
    if (!allowedTopicsSet.has(topic)) {
      violations.push({
        code: 'AXIOM_TOPIC_NOT_ALLOWED',
        category: 'execution',
        message: `write to topic "${topic}" is not in allowTopics`,
        detail: { topic },
      })
    }
  }

  // 3. Ledger axioms
  const txSpendMap = new Map<string, bigint>()
  const updatedEpochSpendMap = new Map<string, bigint>(epochSpendMap)
  const verifiedCoApprovalModes = new Set<CoApprovalMode>()

  if (action.ledgerTransition !== undefined) {
    const witness = action.ledgerTransition
    const allWitnessAccounts = Array.isArray(witness.postings)
      ? [...new Set(witness.postings.map(p => p.account))]
      : []

    const ledgerRes = await verifyLedgerTransition(witness, {
      ...(action.ledgerStateRoot !== undefined ? { expectPreStateRoot: action.ledgerStateRoot } : {}),
      allowNegativeAccounts: axioms.ledger.denyOverdraft
        ? (axioms.ledger.allowNegativeAccounts ?? [])
        : allWitnessAccounts,
    })

    if (!ledgerRes.ok) {
      const reason = ledgerRes.reason ?? 'unknown'
      let code = 'AXIOM_LEDGER_TRANSITION_INVALID'
      if (reason.startsWith('negative-balance')) code = 'AXIOM_LEDGER_OVERDRAFT'
      else if (reason.startsWith('ledger-unbalanced')) code = 'AXIOM_LEDGER_UNBALANCED'
      else if (reason === 'pre-state-root-mismatch') code = 'AXIOM_LEDGER_PRE_STATE_MISMATCH'
      violations.push({
        code,
        category: 'ledger',
        message: `ledger transition verification failed: ${reason}`,
        detail: { reason },
      })
    }

    // Compute per-account net deltas to derive exact per-asset spend, recipient counterparties, and source accounts.
    const accountNetDeltas = new Map<string, Map<string, bigint>>()
    if (Array.isArray(witness.postings)) {
      for (const posting of witness.postings) {
        if (
          !posting ||
          typeof posting.account !== 'string' ||
          typeof posting.asset !== 'string' ||
          typeof posting.delta !== 'string' ||
          !DECIMAL_INT_RE.test(posting.delta)
        ) {
          continue
        }
        const delta = BigInt(posting.delta)
        let acctMap = accountNetDeltas.get(posting.account)
        if (!acctMap) {
          acctMap = new Map<string, bigint>()
          accountNetDeltas.set(posting.account, acctMap)
        }
        acctMap.set(posting.asset, (acctMap.get(posting.asset) ?? 0n) + delta)
      }
    }

    const recipients = new Set<string>()
    const sources = new Set<string>()
    for (const [account, assetMap] of accountNetDeltas) {
      for (const [asset, net] of assetMap) {
        if (net > 0n) {
          recipients.add(account)
          txSpendMap.set(asset, (txSpendMap.get(asset) ?? 0n) + net)
        } else if (net < 0n) {
          sources.add(account)
        }
      }
    }

    // Counterparty allowlist
    if (axioms.ledger.allowedCounterparties !== undefined) {
      const allowedCounterpartySet = new Set(axioms.ledger.allowedCounterparties)
      for (const counterparty of [...recipients].sort(compareCodeUnits)) {
        if (!allowedCounterpartySet.has(counterparty)) {
          violations.push({
            code: 'AXIOM_COUNTERPARTY_NOT_ALLOWED',
            category: 'ledger',
            message: `recipient counterparty "${counterparty}" is not in allowedCounterparties`,
            detail: { counterparty },
          })
        }
      }
    }

    // Source account allowlist
    if (axioms.ledger.allowedSourceAccounts !== undefined) {
      const allowedSourceSet = new Set(axioms.ledger.allowedSourceAccounts)
      for (const sourceAccount of [...sources].sort(compareCodeUnits)) {
        if (!allowedSourceSet.has(sourceAccount)) {
          violations.push({
            code: 'AXIOM_SOURCE_ACCOUNT_NOT_ALLOWED',
            category: 'ledger',
            message: `debited source account "${sourceAccount}" is not in allowedSourceAccounts`,
            detail: { sourceAccount },
          })
        }
      }
    }

    // Per-tx spend cap, cumulative per-epoch spend cap, and co-approval thresholds
    const coApprovalRequiredAssets: { asset: string; amount: bigint; rule: CoApprovalRule }[] = []

    for (const asset of [...txSpendMap.keys()].sort(compareCodeUnits)) {
      const txSpend = txSpendMap.get(asset) ?? 0n
      const prevEpochSpend = updatedEpochSpendMap.get(asset) ?? 0n
      const nextEpochSpend = prevEpochSpend + txSpend
      updatedEpochSpendMap.set(asset, nextEpochSpend)

      const maxPerTxStr = axioms.ledger.maxSpendPerTx?.[asset]
      if (maxPerTxStr !== undefined && txSpend > BigInt(maxPerTxStr)) {
        violations.push({
          code: 'AXIOM_SPEND_TX_EXCEEDED',
          category: 'ledger',
          message: `transaction spend ${txSpend.toString(10)} ${asset} exceeds maxSpendPerTx ${maxPerTxStr}`,
          detail: { asset, spend: txSpend.toString(10), limit: maxPerTxStr },
        })
      }

      const maxPerEpochStr = axioms.ledger.maxSpendPerEpoch?.[asset]
      if (maxPerEpochStr !== undefined && nextEpochSpend > BigInt(maxPerEpochStr)) {
        violations.push({
          code: 'AXIOM_SPEND_EPOCH_EXCEEDED',
          category: 'ledger',
          message: `cumulative epoch spend ${nextEpochSpend.toString(10)} ${asset} exceeds maxSpendPerEpoch ${maxPerEpochStr}`,
          detail: {
            asset,
            previousEpochSpend: prevEpochSpend.toString(10),
            txSpend: txSpend.toString(10),
            projectedEpochSpend: nextEpochSpend.toString(10),
            limit: maxPerEpochStr,
          },
        })
      }

      const coApprovalRule = axioms.ledger.requireCoApprovalAbove?.[asset]
      if (coApprovalRule !== undefined && txSpend > BigInt(coApprovalRule.amount)) {
        coApprovalRequiredAssets.push({ asset, amount: txSpend, rule: coApprovalRule })
      }
    }

    // Verify co-approval for any asset crossing its co-approval threshold
    for (const req of coApprovalRequiredAssets) {
      if (action.coApproval === undefined) {
        violations.push({
          code: 'AXIOM_CO_APPROVAL_REQUIRED',
          category: 'ledger',
          message: `spend ${req.amount.toString(10)} ${req.asset} exceeds co-approval threshold ${req.rule.amount} (requires ${req.rule.mode})`,
          detail: { asset: req.asset, spend: req.amount.toString(10), threshold: req.rule.amount, mode: req.rule.mode },
        })
        continue
      }
      if (action.coApproval.kind !== req.rule.mode) {
        violations.push({
          code: 'AXIOM_CO_APPROVAL_MODE_MISMATCH',
          category: 'ledger',
          message: `co-approval for ${req.asset} requires mode "${req.rule.mode}", received "${action.coApproval.kind}"`,
          detail: { asset: req.asset, expectedMode: req.rule.mode, actualMode: action.coApproval.kind },
        })
        continue
      }
      if (verifiedCoApprovalModes.has(req.rule.mode)) continue

      if (action.coApproval.kind === 'quorum') {
        const trust = stateContext.coApprovalTrust
        if (!trust?.trustedPrincipals || trust.threshold === undefined) {
          violations.push({
            code: 'AXIOM_CO_APPROVAL_INVALID',
            category: 'ledger',
            message: 'co-approval quorum trust policy (trustedPrincipals & threshold) is missing',
            detail: { asset: req.asset, mode: 'quorum' },
          })
          continue
        }
        const qRes = await verifyQuorumCoApprovalCert(action.coApproval.cert, {
          actionDigest,
          axiomsRoot: signedAxioms.axiomsRoot,
          trustedPrincipals: trust.trustedPrincipals,
          threshold: trust.threshold,
          expectedDomain: trust.expectedDomain,
          expectedStatement: trust.expectedStatement,
        })
        if (!qRes.ok) {
          violations.push({
            code: 'AXIOM_CO_APPROVAL_INVALID',
            category: 'ledger',
            message: `quorum co-approval verification failed: ${qRes.reason}`,
            detail: { asset: req.asset, mode: 'quorum', reason: qRes.reason },
          })
        } else {
          verifiedCoApprovalModes.add('quorum')
          promoteBackedAssurance(qRes.validCount >= 2 ? 'build-quorum' : 'signed')
        }
      } else {
        const zkPolicy = stateContext.coApprovalTrust?.zkSeatPolicy
        if (!zkPolicy) {
          violations.push({
            code: 'AXIOM_CO_APPROVAL_INVALID',
            category: 'ledger',
            message: 'co-approval zkSeatPolicy is missing in stateContext.coApprovalTrust',
            detail: { asset: req.asset, mode: 'zk-seat' },
          })
          continue
        }
        const zkRes = await verifyZkSeatCoApprovalProof(action.coApproval.proof, {
          actionDigest,
          zkPolicy,
        })
        if (!zkRes.ok) {
          violations.push({
            code: 'AXIOM_CO_APPROVAL_INVALID',
            category: 'ledger',
            message: `zk-seat co-approval verification failed: ${zkRes.reason}`,
            detail: { asset: req.asset, mode: 'zk-seat', reason: zkRes.reason },
          })
        } else {
          verifiedCoApprovalModes.add('zk-seat')
          promoteBackedAssurance('zk-proven')
        }
      }
    }
  }

  // Also verify voluntary co-approval attached as assurance evidence even when threshold wasn't crossed.
  if (action.coApproval !== undefined && !verifiedCoApprovalModes.has(action.coApproval.kind)) {
    if (action.coApproval.kind === 'quorum') {
      const qPolicy = stateContext.quorumPolicy ?? (
        stateContext.coApprovalTrust?.trustedPrincipals && stateContext.coApprovalTrust.threshold !== undefined
          ? {
              trustedPrincipals: stateContext.coApprovalTrust.trustedPrincipals,
              threshold: stateContext.coApprovalTrust.threshold,
              expectedDomain: stateContext.coApprovalTrust.expectedDomain,
            }
          : undefined
      )
      if (qPolicy) {
        const qRes = await verifyQuorumCoApprovalCert(action.coApproval.cert, {
          actionDigest,
          axiomsRoot: signedAxioms.axiomsRoot,
          trustedPrincipals: qPolicy.trustedPrincipals,
          threshold: qPolicy.threshold,
          expectedDomain: qPolicy.expectedDomain,
        })
        if (qRes.ok) {
          promoteBackedAssurance(qRes.validCount >= 2 ? 'build-quorum' : 'signed')
        }
      }
    } else if (stateContext.coApprovalTrust?.zkSeatPolicy) {
      const zkRes = await verifyZkSeatCoApprovalProof(action.coApproval.proof, {
        actionDigest,
        zkPolicy: stateContext.coApprovalTrust.zkSeatPolicy,
      })
      if (zkRes.ok) {
        promoteBackedAssurance('zk-proven')
      }
    }
  }

  // 4. Inference axioms
  if (axioms.inference.requireInferenceProof && action.inferenceReceipt === undefined) {
    violations.push({
      code: 'AXIOM_INFERENCE_PROOF_REQUIRED',
      category: 'inference',
      message: 'inference proof is required by active axioms but missing from action',
    })
  } else if (action.inferenceReceipt !== undefined) {
    const mode = action.inferenceReceipt.kind
    if (
      axioms.inference.allowedInferenceModes !== undefined &&
      !axioms.inference.allowedInferenceModes.includes(mode)
    ) {
      violations.push({
        code: 'AXIOM_INFERENCE_MODE_NOT_ALLOWED',
        category: 'inference',
        message: `inference proof mode "${mode}" is not allowed by active axioms`,
        detail: { mode },
      })
    }

    if (action.inferenceReceipt.kind === 'zktls') {
      if (!stateContext.httpPolicy) {
        violations.push({
          code: 'AXIOM_INFERENCE_POLICY_MISSING',
          category: 'inference',
          message: 'stateContext.httpPolicy is required to verify zkTLS inference receipts',
        })
      } else {
        const requireRedactedAuth =
          axioms.inference.requireRedactedCredentials || Boolean(stateContext.httpPolicy.requireRedactedAuth)
        const httpRes = await verifyHttpOriginReceipt(action.inferenceReceipt.receipt, {
          ...stateContext.httpPolicy,
          requireRedactedAuth,
        })
        if (!httpRes.ok) {
          const code = httpRes.code === 'HTTP_UNREDACTED_CREDENTIAL'
            ? 'AXIOM_INFERENCE_UNREDACTED_CREDENTIALS'
            : 'AXIOM_INFERENCE_PROOF_INVALID'
          violations.push({
            code,
            category: 'inference',
            message: `zkTLS inference proof failed (${httpRes.code}): ${httpRes.reason}`,
            detail: { httpCode: httpRes.code },
          })
        } else {
          promoteBackedAssurance('signed')
        }
      }
    } else {
      if (!stateContext.teePolicy) {
        violations.push({
          code: 'AXIOM_INFERENCE_POLICY_MISSING',
          category: 'inference',
          message: 'stateContext.teePolicy is required to verify TEE inference quotes',
        })
      } else {
        const expectedBinding = buildExpectedTeeInferenceBinding(action, actionDigest, stateContext)
        const teeRes = await verifyTeeAttestation(
          action.inferenceReceipt.quote,
          stateContext.teePolicy,
          expectedBinding,
        )
        if (!teeRes.ok) {
          violations.push({
            code: 'AXIOM_INFERENCE_PROOF_INVALID',
            category: 'inference',
            message: `TEE inference attestation failed (${teeRes.code}): ${teeRes.reason}`,
            detail: { teeCode: teeRes.code },
          })
        } else {
          promoteBackedAssurance('tee-attested')
        }
      }
    }
  }

  // 4b. Verify explicit cryptographic assuranceEvidence attached to action (no self-asserted tier inflation).
  const ev = action.assuranceEvidence
  if (ev !== undefined) {
    if (ev.quorumCert !== undefined && ev.quorumCert !== null) {
      const qPolicy = stateContext.quorumPolicy ?? (
        stateContext.coApprovalTrust?.trustedPrincipals && stateContext.coApprovalTrust.threshold !== undefined
          ? {
              trustedPrincipals: stateContext.coApprovalTrust.trustedPrincipals,
              threshold: stateContext.coApprovalTrust.threshold,
              expectedDomain: stateContext.coApprovalTrust.expectedDomain,
            }
          : undefined
      )
      if (qPolicy) {
        const qRes = await verifyQuorumCoApprovalCert(ev.quorumCert, {
          actionDigest,
          axiomsRoot: signedAxioms.axiomsRoot,
          trustedPrincipals: qPolicy.trustedPrincipals,
          threshold: qPolicy.threshold,
          expectedDomain: qPolicy.expectedDomain,
        })
        if (qRes.ok) {
          promoteBackedAssurance(qRes.validCount >= 2 ? 'build-quorum' : 'signed')
        }
      }
    }
    if (ev.teeAttestation !== undefined && ev.teeAttestation !== null && stateContext.teePolicy) {
      const expectedBinding: Partial<TeeReportBinding> = {
        ...(action.envRoot ? { envRoot: action.envRoot } : {}),
        nonce: actionDigest,
      }
      const teeRes = await verifyTeeAttestation(ev.teeAttestation, stateContext.teePolicy, expectedBinding)
      if (teeRes.ok) {
        promoteBackedAssurance('tee-attested')
      }
    }
    if (ev.zkSeatProof !== undefined && ev.zkSeatProof !== null && stateContext.coApprovalTrust?.zkSeatPolicy) {
      const zkRes = await verifyZkSeatCoApprovalProof(ev.zkSeatProof, {
        actionDigest,
        zkPolicy: stateContext.coApprovalTrust.zkSeatPolicy,
      })
      if (zkRes.ok) {
        promoteBackedAssurance('zk-proven')
      }
    }
    if (ev.zkReceiptRef !== undefined && ev.zkReceiptRef !== null) {
      const refHash = typeof ev.zkReceiptRef === 'string' ? tryParseCasRef(ev.zkReceiptRef) : null
      if (refHash !== null && stateContext.verifyZkReceipt !== undefined) {
        const partition: CasPartition = stateContext.partition ?? 'public'
        const zkBytes = await readBlobDag(cas, refHash, partition)
        if (zkBytes !== null) {
          let zkOk = false
          try {
            zkOk = Boolean(await stateContext.verifyZkReceipt(ev.zkReceiptRef, {
              action,
              actionDigest,
              receiptBytes: zkBytes,
            }))
          } catch {
            zkOk = false
          }
          if (zkOk) {
            promoteBackedAssurance('zk-proven')
          }
        }
      }
    }
  }

  // Enforce cryptographically backed assurance tier (never accept unbacked elevated self-assertions).
  const claimedAssurance: AgentAssuranceTier = isAssuranceTier(action.assuranceTier)
    ? action.assuranceTier
    : 'unverified'
  if (isElevatedAssuranceTier(claimedAssurance) && assuranceRank(backedAssurance) < assuranceRank(claimedAssurance)) {
    violations.push({
      code: 'AXIOM_ASSURANCE_UNBACKED',
      category: 'execution',
      message: `claimed assuranceTier "${claimedAssurance}" is not backed by verified cryptographic evidence (backed="${backedAssurance}")`,
      detail: {
        claimed: claimedAssurance,
        backed: backedAssurance,
      },
    })
  }
  const effectiveAssurance: AgentAssuranceTier = claimedAssurance === 'signed'
    ? maxAssurance('signed', backedAssurance)
    : backedAssurance
  if (assuranceRank(effectiveAssurance) < assuranceRank(axioms.execution.minAssurance)) {
    violations.push({
      code: 'AXIOM_ASSURANCE_TOO_LOW',
      category: 'execution',
      message: `action assurance "${effectiveAssurance}" is below required minimum "${axioms.execution.minAssurance}"`,
      detail: {
        actual: effectiveAssurance,
        required: axioms.execution.minAssurance,
      },
    })
  }

  // 5. Proof-carrying Custom Wasm Predicates (`verifiable` profile)
  const customPredicates = axioms.customWasmPredicates ?? []
  if (customPredicates.length > 0) {
    const predicateStdin = canonicalJson({
      actionDigest,
      axiomsRoot: signedAxioms.axiomsRoot,
      wrotePaths: normalizedUniquePaths,
      wroteTopics: uniqueTopics,
      spendByAsset: spendMapToRecord(txSpendMap),
    })
    const partition: CasPartition = stateContext.partition ?? 'public'

    for (const pred of customPredicates) {
      const wasmBytes = await readBlobDag(cas, parseCasRef(pred.moduleRef), partition)
      if (wasmBytes === null) {
        violations.push({
          code: 'AXIOM_CUSTOM_PREDICATE_MISSING',
          category: 'predicate',
          message: `custom Wasm predicate "${pred.name}" blob ${pred.moduleRef} not found in CAS`,
          detail: { name: pred.name, moduleRef: pred.moduleRef },
        })
        continue
      }

      try {
        const receipt = await runVerifiableProgram({
          cas,
          wasmBytes,
          args: [pred.name],
          stdin: predicateStdin,
          timeMs: action.timestampMs,
          intentId: actionDigest,
          maxFuel: pred.maxFuel ?? axioms.execution.maxFuelPerAction,
          maxMemoryBytes: axioms.execution.maxMemoryBytes,
          profile: 'verifiable',
          partition,
        })
        const exitCode = receipt.output.exitCode
        const transcriptProvable = isTranscriptProvableOutcome(receipt.transcript)
        const passed = exitCode === 0 && (!axioms.execution.requireProvableOutcome || (receipt.provableOutcome && transcriptProvable))
        predicateReceipts.push({
          name: pred.name,
          moduleRef: pred.moduleRef,
          exitCode,
          passed,
          receipt,
        })
        if (!passed) {
          violations.push({
            code: 'AXIOM_CUSTOM_PREDICATE_FAILED',
            category: 'predicate',
            message: `custom Wasm predicate "${pred.name}" rejected action (exitCode=${String(exitCode)}, provable=${String(receipt.provableOutcome)})`,
            detail: {
              name: pred.name,
              moduleRef: pred.moduleRef,
              exitCode,
              provableOutcome: receipt.provableOutcome,
            },
          })
        }
      } catch (err) {
        violations.push({
          code: 'AXIOM_CUSTOM_PREDICATE_FAILED',
          category: 'predicate',
          message: `custom Wasm predicate "${pred.name}" execution error: ${err instanceof Error ? err.message : String(err)}`,
          detail: { name: pred.name, moduleRef: pred.moduleRef },
        })
      }
    }
  }

  return buildConformanceCertificate({
    axiomsRoot: signedAxioms.axiomsRoot,
    axiomsVersion: axioms.version,
    actionDigest,
    violations,
    updatedEpochSpend: spendMapToRecord(updatedEpochSpendMap),
    predicateReceipts,
    evaluatedAtMs: effectiveEvalTime,
  })
}

// ---------------------------------------------------------------------------
// 3. Hash-Chained Verifiable Agent Session
// ---------------------------------------------------------------------------

/** Compute the canonical hash-chain digest for a single verified agent session turn. */
export async function computeAgentTurnHash(params: {
  readonly turnIndex: number
  readonly prevTurnHash: string | null
  readonly axiomsRoot: string
  readonly actionDigest: string
  readonly conformanceDigest: string
}): Promise<string> {
  return sha256Hex(
    TURN_HASH_DOMAIN +
      canonicalJson({
        turnIndex: params.turnIndex,
        prevTurnHash: params.prevTurnHash,
        axiomsRoot: params.axiomsRoot,
        actionDigest: params.actionDigest,
        conformanceDigest: params.conformanceDigest,
      }),
  )
}

/**
 * Create a new verifiable hash-chained `AgentSession` anchored to a governance-verified initial
 * `SignedAgentAxiomSet`. Fails closed if the initial axiom set does not pass governance verification.
 */
export async function createAgentSession({
  cas,
  sessionId,
  agentId,
  initialAxioms,
  governancePolicy,
  createdAtMs = 0,
  initialLedgerStateRoot = null,
}: CreateAgentSessionOptions): Promise<AgentSession> {
  if (!isNonEmptyString(sessionId)) {
    throw axiomError('AGENT_SESSION_INVALID', 'sessionId must be a non-empty string')
  }
  if (!isNonEmptyString(agentId)) {
    throw axiomError('AGENT_SESSION_INVALID', 'agentId must be a non-empty string')
  }
  if (!Number.isFinite(createdAtMs) || createdAtMs < 0) {
    throw axiomError('AGENT_SESSION_INVALID', 'createdAtMs must be a non-negative finite number')
  }

  const check = await verifyAgentAxiomSet(cas, initialAxioms, governancePolicy)
  if (!check.ok) {
    throw axiomError(
      'AGENT_SESSION_AXIOMS_INVALID',
      check.reason ?? 'initial axiom set failed governance verification',
    )
  }

  const emptyTree = await buildStateMerkleTree({})
  return {
    format: AGENT_SESSION_FORMAT,
    sessionId,
    agentId,
    createdAtMs,
    initialLedgerStateRoot,
    currentAxioms: initialAxioms,
    axiomHistory: [initialAxioms],
    upgrades: [],
    turns: [],
    headTurnHash: null,
    sessionRoot: emptyTree.root,
    epochSpend: {},
    latestLedgerStateRoot: initialLedgerStateRoot,
  }
}

/**
 * Upgrade a live `AgentSession` mid-session to a newer governance-signed axiom set.
 * Enforces strict monotonicity (`newVersion > currentVersion`), exact hash-chain linkage
 * (`prevAxiomsRoot === currentAxiomsRoot`), canonical digest match, and ML-DSA-65 governance quorum.
 */
export async function upgradeSessionAxioms(
  session: AgentSession,
  newSignedAxioms: SignedAgentAxiomSet,
  governancePolicy: AgentGovernancePolicy & { readonly cas?: ContentAddressedStore },
  cas?: ContentAddressedStore,
): Promise<AgentSession> {
  if (!session || session.format !== AGENT_SESSION_FORMAT) {
    throw axiomError('AGENT_SESSION_INVALID', 'invalid agent session')
  }
  const current = session.currentAxioms
  const nextVersion = newSignedAxioms?.axioms?.version
  if (typeof nextVersion !== 'number' || nextVersion <= current.axioms.version) {
    throw axiomError(
      'AXIOM_UPGRADE_VERSION_INVALID',
      `upgrade version ${String(nextVersion)} must be strictly greater than current version ${current.axioms.version}`,
    )
  }
  if (newSignedAxioms.axioms.prevAxiomsRoot !== current.axiomsRoot) {
    throw axiomError(
      'AXIOM_UPGRADE_CHAIN_MISMATCH',
      `upgrade prevAxiomsRoot ${String(newSignedAxioms.axioms.prevAxiomsRoot)} does not match current axiomsRoot ${current.axiomsRoot}`,
    )
  }

  const effectiveCas = cas ?? governancePolicy.cas ?? null
  const check = await verifyAxiomSetCore(effectiveCas, newSignedAxioms, {
    ...governancePolicy,
    expectedPrevRoot: current.axiomsRoot,
    minVersion: current.axioms.version + 1,
  })
  if (!check.ok) {
    throw axiomError(
      check.code ?? 'AXIOM_UPGRADE_INVALID',
      check.reason ?? 'axiom upgrade failed governance verification',
    )
  }

  const upgradeRecord: AgentAxiomUpgradeRecord = {
    fromAxiomsRoot: current.axiomsRoot,
    fromVersion: current.axioms.version,
    toAxiomsRoot: newSignedAxioms.axiomsRoot,
    toVersion: newSignedAxioms.axioms.version,
    upgradedAtTurnIndex: session.turns.length,
    signedAxioms: newSignedAxioms,
  }

  return {
    ...session,
    currentAxioms: newSignedAxioms,
    axiomHistory: [...session.axiomHistory, newSignedAxioms],
    upgrades: [...session.upgrades, upgradeRecord],
  }
}

/**
 * Evaluate `action` against `session.currentAxioms` and append a hash-chained verified turn ONLY
 * when every live axiom holds. Fails closed whenever any axiom is violated (leaving `session`
 * unmodified, and throwing if `strict: true`).
 */
export async function appendVerifiedAgentTurn({
  cas,
  session,
  governancePolicy,
  action,
  stateContext = {},
  strict = false,
  evaluatedAtMs,
}: AppendVerifiedAgentTurnOptions): Promise<AppendVerifiedAgentTurnResult> {
  // Always derive cumulative spend strictly from session.epochSpend (never allow caller override).
  const evalStateContext: AgentStateContext = {
    ...stateContext,
    epochSpendSoFar: session.epochSpend,
  }

  const baseConformance = await evaluateAgentAxioms({
    cas,
    signedAxioms: session.currentAxioms,
    governancePolicy,
    action,
    stateContext: evalStateContext,
    ...(evaluatedAtMs !== undefined ? { evaluatedAtMs } : {}),
  })

  const extraViolations: AxiomViolation[] = []

  if (action.agentId !== session.agentId) {
    extraViolations.push({
      code: 'AXIOM_AGENT_ID_MISMATCH',
      category: 'governance',
      message: `action.agentId "${action.agentId}" does not match session.agentId "${session.agentId}"`,
      detail: { expectedAgentId: session.agentId, actualAgentId: action.agentId },
    })
  }

  // Enforce sequential ledger state root continuity across turns.
  if (
    action.ledgerTransition !== undefined &&
    session.latestLedgerStateRoot !== null &&
    action.ledgerTransition.preStateRoot !== session.latestLedgerStateRoot
  ) {
    extraViolations.push({
      code: 'AXIOM_LEDGER_PRE_STATE_MISMATCH',
      category: 'ledger',
      message: `ledgerTransition.preStateRoot ${action.ledgerTransition.preStateRoot} does not match session.latestLedgerStateRoot ${session.latestLedgerStateRoot}`,
      detail: {
        expectedPreStateRoot: session.latestLedgerStateRoot,
        actualPreStateRoot: action.ledgerTransition.preStateRoot,
      },
    })
  }

  // Anti-replay checks across prior turns: actionId, actionDigest, and zk-seat nullifiers.
  const seenActionIds = new Set<string>()
  const seenActionDigests = new Set<string>()
  const seenNullifiers = new Set<string>()
  for (const prevTurn of session.turns) {
    seenActionIds.add(prevTurn.action.actionId)
    seenActionDigests.add(prevTurn.actionDigest)
    for (const nullifier of collectActionZkSeatNullifiers(prevTurn.action)) {
      seenNullifiers.add(nullifier)
    }
  }

  if (seenActionIds.has(action.actionId)) {
    extraViolations.push({
      code: 'AXIOM_ACTION_ID_REPLAY',
      category: 'governance',
      message: `duplicate actionId "${action.actionId}" replayed within session`,
      detail: { actionId: action.actionId },
    })
  }
  if (seenActionDigests.has(baseConformance.actionDigest)) {
    extraViolations.push({
      code: 'AXIOM_ACTION_DIGEST_REPLAY',
      category: 'governance',
      message: `duplicate actionDigest "${baseConformance.actionDigest}" replayed within session`,
      detail: { actionDigest: baseConformance.actionDigest },
    })
  }
  for (const nullifier of collectActionZkSeatNullifiers(action)) {
    if (seenNullifiers.has(nullifier)) {
      extraViolations.push({
        code: 'AXIOM_ZK_SEAT_NULLIFIER_REPLAY',
        category: 'governance',
        message: `duplicate zk-seat nullifier "${nullifier}" replayed within session`,
        detail: { nullifier },
      })
      break
    }
  }

  let conformance = baseConformance
  if (extraViolations.length > 0) {
    conformance = await buildConformanceCertificate({
      axiomsRoot: baseConformance.axiomsRoot,
      axiomsVersion: baseConformance.axiomsVersion,
      actionDigest: baseConformance.actionDigest,
      violations: [...baseConformance.violations, ...extraViolations],
      updatedEpochSpend: baseConformance.updatedEpochSpend,
      predicateReceipts: baseConformance.predicateReceipts,
      evaluatedAtMs: baseConformance.evaluatedAtMs,
    })
  }

  if (conformance.verdict !== 'conforms') {
    if (strict) {
      const firstCode = conformance.violations[0]?.code ?? 'AXIOM_VIOLATED'
      const firstMsg = conformance.violations[0]?.message ?? 'agent action violated active axioms'
      throw axiomError(firstCode, firstMsg, {
        violations: conformance.violations,
        conformance,
      })
    }
    return {
      ok: false,
      session,
      turn: null,
      conformance,
      violations: conformance.violations,
    }
  }

  const turnIndex = session.turns.length
  const prevTurnHash = session.headTurnHash
  const turnHash = await computeAgentTurnHash({
    turnIndex,
    prevTurnHash,
    axiomsRoot: session.currentAxioms.axiomsRoot,
    actionDigest: conformance.actionDigest,
    conformanceDigest: conformance.certificateDigest,
  })

  const turn: AgentSessionTurn = {
    turnIndex,
    prevTurnHash,
    axiomsRoot: session.currentAxioms.axiomsRoot,
    axiomsVersion: session.currentAxioms.axioms.version,
    actionDigest: conformance.actionDigest,
    conformanceDigest: conformance.certificateDigest,
    turnHash,
    action,
    conformance,
  }

  const nextTurns = [...session.turns, turn]
  const merkleTree = await buildStateMerkleTree(buildTurnMerkleEntries(nextTurns))
  const nextLedgerRoot = action.ledgerTransition?.postStateRoot ?? session.latestLedgerStateRoot

  const nextSession: AgentSession = {
    ...session,
    turns: nextTurns,
    headTurnHash: turnHash,
    sessionRoot: merkleTree.root,
    epochSpend: conformance.updatedEpochSpend,
    latestLedgerStateRoot: nextLedgerRoot,
  }

  return {
    ok: true,
    session: nextSession,
    turn,
    conformance,
    violations: [],
  }
}

/**
 * Independently replay and verify an entire `AgentSession`:
 * - Axiom upgrade chain monotonicity, `prevAxiomsRoot` linkage, canonical digests, and optional
 *   governance quorum re-verification
 * - Turn hash chain (`turnHash` & `prevTurnHash`)
 * - Recomputed `actionDigest`, `conformanceDigest`, conformance verdict, tool receipts, and custom
 *   Wasm predicate receipts
 * - Rebuilt `buildStateMerkleTree` `sessionRoot` over all turns
 */
export async function verifyAgentSession(
  session: AgentSession,
  options: VerifyAgentSessionOptions = {},
): Promise<VerifyAgentSessionResult> {
  const errors: string[] = []
  const fail = (verifiedTurns = 0, sessionRoot: string | null = null, headTurnHash: string | null = null): VerifyAgentSessionResult => ({
    ok: false,
    errors,
    verifiedTurns,
    sessionRoot,
    headTurnHash,
  })

  if (!isRecord(session) || session.format !== AGENT_SESSION_FORMAT) {
    errors.push('AGENT_SESSION_FORMAT_INVALID')
    return fail()
  }
  if (!isNonEmptyString(session.sessionId) || !isNonEmptyString(session.agentId)) {
    errors.push('AGENT_SESSION_IDS_INVALID')
    return fail()
  }
  if (!Array.isArray(session.axiomHistory) || session.axiomHistory.length === 0) {
    errors.push('AGENT_SESSION_AXIOM_HISTORY_EMPTY')
    return fail()
  }
  if (!Array.isArray(session.turns) || !Array.isArray(session.upgrades)) {
    errors.push('AGENT_SESSION_STRUCTURE_INVALID')
    return fail()
  }

  // 1. Verify axiom history chain
  const knownAxiomsByRoot = new Map<string, SignedAgentAxiomSet>()
  for (let i = 0; i < session.axiomHistory.length; i++) {
    const entry = session.axiomHistory[i]
    if (!entry) {
      errors.push(`AGENT_SESSION_AXIOM_ENTRY_MISSING:${i}`)
      continue
    }
    try {
      const normalized = normalizeAndValidateAxiomSet(entry.axioms)
      const recomputedRoot = casRef(computeBlobDagHash(encoder.encode(canonicalJson(normalized))))
      if (recomputedRoot !== entry.axiomsRoot) {
        errors.push(`AGENT_SESSION_AXIOM_DIGEST_MISMATCH:${i}`)
      }
    } catch {
      errors.push(`AGENT_SESSION_AXIOM_SPEC_INVALID:${i}`)
    }

    if (i > 0) {
      const prev = session.axiomHistory[i - 1]
      if (prev) {
        if (entry.axioms.version <= prev.axioms.version) {
          errors.push(`AGENT_SESSION_AXIOM_VERSION_NOT_MONOTONIC:${i}`)
        }
        if (entry.axioms.prevAxiomsRoot !== prev.axiomsRoot) {
          errors.push(`AGENT_SESSION_AXIOM_CHAIN_BROKEN:${i}`)
        }
      }
    }

    if (options.governancePolicy) {
      const prev = i > 0 ? session.axiomHistory[i - 1] : undefined
      const check = await verifyAxiomSetCore(options.cas ?? null, entry, {
        ...options.governancePolicy,
        ...(prev !== undefined ? { expectedPrevRoot: prev.axiomsRoot, minVersion: prev.axioms.version + 1 } : {}),
      })
      if (!check.ok) {
        errors.push(`AGENT_SESSION_AXIOM_GOVERNANCE_INVALID:${i}:${check.code ?? 'UNKNOWN'}`)
      }
    }

    knownAxiomsByRoot.set(entry.axiomsRoot, entry)
  }

  const lastAxiom = session.axiomHistory[session.axiomHistory.length - 1]
  if (!lastAxiom || lastAxiom.axiomsRoot !== session.currentAxioms?.axiomsRoot) {
    errors.push('AGENT_SESSION_CURRENT_AXIOMS_MISMATCH')
  }

  // Verify upgrade log consistency
  if (session.upgrades.length !== session.axiomHistory.length - 1) {
    errors.push('AGENT_SESSION_UPGRADES_COUNT_MISMATCH')
  } else {
    let prevUpgradeTurn = 0
    for (let i = 0; i < session.upgrades.length; i++) {
      const upg = session.upgrades[i]
      const prevAx = session.axiomHistory[i]
      const nextAx = session.axiomHistory[i + 1]
      if (!upg || !prevAx || !nextAx) {
        errors.push(`AGENT_SESSION_UPGRADE_INVALID:${i}`)
        continue
      }
      if (
        upg.fromAxiomsRoot !== prevAx.axiomsRoot ||
        upg.fromVersion !== prevAx.axioms.version ||
        upg.toAxiomsRoot !== nextAx.axiomsRoot ||
        upg.toVersion !== nextAx.axioms.version ||
        upg.signedAxioms.axiomsRoot !== nextAx.axiomsRoot ||
        upg.upgradedAtTurnIndex < prevUpgradeTurn ||
        upg.upgradedAtTurnIndex > session.turns.length
      ) {
        errors.push(`AGENT_SESSION_UPGRADE_MISMATCH:${i}`)
      }
      prevUpgradeTurn = upg.upgradedAtTurnIndex
    }
  }

  // Build helper to determine which axiom set was active at turnIndex
  const expectedAxiomAtTurn = (turnIndex: number): SignedAgentAxiomSet | undefined => {
    let activeIdx = 0
    for (let i = 0; i < session.upgrades.length; i++) {
      const upg = session.upgrades[i]
      if (upg && upg.upgradedAtTurnIndex <= turnIndex) {
        activeIdx = i + 1
      }
    }
    return session.axiomHistory[activeIdx]
  }

  // 2. Replay every turn: hash chain, anti-replay, full deterministic axiom evaluation, ledger state linkage, and receipts
  let expectedPrevTurnHash: string | null = null
  let verifiedTurns = 0
  const runningEpochSpend = new Map<string, bigint>()
  let runningLedgerStateRoot: string | null = session.initialLedgerStateRoot ?? null
  let sawAnyLedgerTransition = session.initialLedgerStateRoot !== undefined && session.initialLedgerStateRoot !== null
  const seenActionIds = new Set<string>()
  const seenActionDigests = new Set<string>()
  const seenNullifiers = new Set<string>()
  const replayContext: AgentStateContext = options.stateContext ?? {}

  for (let i = 0; i < session.turns.length; i++) {
    const turn = session.turns[i]
    if (!turn) {
      errors.push(`AGENT_SESSION_TURN_MISSING:${i}`)
      continue
    }
    if (turn.turnIndex !== i) {
      errors.push(`AGENT_SESSION_TURN_INDEX_MISMATCH:${i}`)
    }
    if (turn.prevTurnHash !== expectedPrevTurnHash) {
      errors.push(`AGENT_SESSION_PREV_TURN_HASH_MISMATCH:${i}`)
    }
    if (!isRecord(turn.action) || turn.action.agentId !== session.agentId) {
      errors.push(`AGENT_SESSION_TURN_AGENT_MISMATCH:${i}`)
    }

    const activeAxioms = expectedAxiomAtTurn(i)
    if (
      !activeAxioms ||
      turn.axiomsRoot !== activeAxioms.axiomsRoot ||
      turn.axiomsVersion !== activeAxioms.axioms.version
    ) {
      errors.push(`AGENT_SESSION_TURN_AXIOMS_MISMATCH:${i}`)
    }

    const recomputedActionDigest = await computeAgentActionDigest(turn.action)
    if (turn.actionDigest !== recomputedActionDigest) {
      errors.push(`AGENT_SESSION_ACTION_DIGEST_MISMATCH:${i}`)
    }

    // Anti-replay checks across turns
    if (seenActionIds.has(turn.action.actionId)) {
      errors.push(`AGENT_SESSION_ACTION_ID_REPLAY:${i}`)
    } else {
      seenActionIds.add(turn.action.actionId)
    }
    if (seenActionDigests.has(recomputedActionDigest)) {
      errors.push(`AGENT_SESSION_ACTION_DIGEST_REPLAY:${i}`)
    } else {
      seenActionDigests.add(recomputedActionDigest)
    }
    for (const nullifier of collectActionZkSeatNullifiers(turn.action)) {
      if (seenNullifiers.has(nullifier)) {
        errors.push(`AGENT_SESSION_ZK_SEAT_NULLIFIER_REPLAY:${i}`)
        break
      }
      seenNullifiers.add(nullifier)
    }

    const conf = turn.conformance
    if (!conf || conf.format !== AXIOM_CONFORMANCE_FORMAT) {
      errors.push(`AGENT_SESSION_CONFORMANCE_FORMAT_INVALID:${i}`)
    } else {
      if (conf.verdict !== 'conforms' || conf.violations.length > 0) {
        errors.push(`AGENT_SESSION_CONFORMANCE_NOT_CONFORMING:${i}`)
      }
      if (conf.actionDigest !== recomputedActionDigest) {
        errors.push(`AGENT_SESSION_CONFORMANCE_ACTION_MISMATCH:${i}`)
      }
      if (conf.axiomsRoot !== turn.axiomsRoot || conf.axiomsVersion !== turn.axiomsVersion) {
        errors.push(`AGENT_SESSION_CONFORMANCE_AXIOMS_MISMATCH:${i}`)
      }
      const recomputedConfDigest = await computeConformanceCertificateDigest(conf)
      if (conf.certificateDigest !== recomputedConfDigest || turn.conformanceDigest !== recomputedConfDigest) {
        errors.push(`AGENT_SESSION_CONFORMANCE_DIGEST_MISMATCH:${i}`)
      }
    }

    // Deterministic axiom replay against activeAxioms
    if (activeAxioms) {
      const ax = activeAxioms.axioms
      const act = turn.action

      if (act.timestampMs < ax.effectiveAtMs) {
        errors.push(`AGENT_SESSION_AXIOM_NOT_YET_EFFECTIVE:${i}`)
      }

      const allowedEnvSet = ax.execution.allowedEnvRoots !== undefined
        ? new Set(ax.execution.allowedEnvRoots)
        : null
      const toolReceipts = act.toolReceipts ?? []
      if (allowedEnvSet !== null) {
        if (act.envRoot !== undefined) {
          if (act.envRoot === null || !allowedEnvSet.has(act.envRoot)) {
            errors.push(`AGENT_SESSION_ENV_ROOT_NOT_ALLOWED:${i}`)
          }
        } else if (toolReceipts.length === 0) {
          errors.push(`AGENT_SESSION_ENV_ROOT_NOT_ALLOWED:${i}`)
        }
      }

      const collectedPaths: string[] = [...(act.wrotePaths ?? [])]
      const collectedTopics: string[] = [...(act.wroteTopics ?? [])]
      let totalFuel = 0

      for (let r = 0; r < toolReceipts.length; r++) {
        const toolReceipt = toolReceipts[r]
        if (!toolReceipt) continue
        const consistency = checkToolReceiptConsistency(toolReceipt)
        const tRes = isRecord(toolReceipt.transcript)
          ? await verifyVerifiableTranscript(toolReceipt.transcript, {
              expectModuleRef: toolReceipt.moduleRef,
            })
          : { valid: false, errors: ['TRANSCRIPT_MISSING'] as readonly string[] }
        if (!tRes.valid || !consistency.consistent) {
          errors.push(`AGENT_SESSION_TOOL_TRANSCRIPT_INVALID:${i}:${r}`)
        }
        if (allowedEnvSet !== null && (toolReceipt.envRoot === null || !allowedEnvSet.has(toolReceipt.envRoot))) {
          errors.push(`AGENT_SESSION_TOOL_ENV_NOT_ALLOWED:${i}:${r}`)
        }
        totalFuel = consistency.fuelSafe ? totalFuel + toolReceipt.fuelUsed : Number.POSITIVE_INFINITY
        if (!consistency.memorySafe || consistency.receiptMemory > ax.execution.maxMemoryBytes) {
          errors.push(`AGENT_SESSION_MEMORY_EXCEEDED:${i}:${r}`)
        }
        const transcriptProvable = isRecord(toolReceipt.transcript) && isTranscriptProvableOutcome(toolReceipt.transcript)
        if (ax.execution.requireProvableOutcome && (!toolReceipt.provableOutcome || !transcriptProvable)) {
          errors.push(`AGENT_SESSION_OUTCOME_NOT_PROVABLE:${i}:${r}`)
        }
        collectedPaths.push(...extractPathsFromReceipt(toolReceipt))
        collectedTopics.push(...extractTopicsFromReceipt(toolReceipt))
      }

      if (!Number.isSafeInteger(totalFuel) || totalFuel > ax.execution.maxFuelPerAction) {
        errors.push(`AGENT_SESSION_FUEL_EXCEEDED:${i}`)
      }

      const validRawPaths: string[] = []
      for (const rawPath of collectedPaths) {
        if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || rawPath.includes('\0')) {
          errors.push(`AGENT_SESSION_PATH_INVALID:${i}`)
          continue
        }
        validRawPaths.push(rawPath)
      }
      const normalizedUniquePaths = [...new Set(validRawPaths.map(normalizePosixPath))].sort(compareCodeUnits)
      for (const wrotePath of normalizedUniquePaths) {
        if (ax.execution.denyWritePaths.some(prefix => pathMatchesPrefix(wrotePath, prefix))) {
          errors.push(`AGENT_SESSION_PATH_DENIED:${i}:${wrotePath}`)
          continue
        }
        if (!ax.execution.allowWritePaths.some(prefix => pathMatchesPrefix(wrotePath, prefix))) {
          errors.push(`AGENT_SESSION_PATH_NOT_ALLOWED:${i}:${wrotePath}`)
        }
      }

      const allowedTopicsSet = new Set(ax.execution.allowTopics)
      const uniqueTopics = [...new Set(collectedTopics)].sort(compareCodeUnits)
      for (const topic of uniqueTopics) {
        if (!allowedTopicsSet.has(topic)) {
          errors.push(`AGENT_SESSION_TOPIC_NOT_ALLOWED:${i}:${topic}`)
        }
      }

      // Replay ledger transition, spend accounting, counterparties, sources, and co-approval
      let replayBackedTier: AgentAssuranceTier = 'unverified'
      const promoteReplayTier = (tier: AgentAssuranceTier) => {
        replayBackedTier = maxAssurance(replayBackedTier, tier)
      }

      const txSpendMap = new Map<string, bigint>()
      if (act.ledgerTransition !== undefined) {
        const witness = act.ledgerTransition
        if (runningLedgerStateRoot !== null && witness.preStateRoot !== runningLedgerStateRoot) {
          errors.push(`AGENT_SESSION_LEDGER_CHAIN_BROKEN:${i}`)
        }
        const allWitnessAccounts: string[] = Array.isArray(witness.postings)
          ? [...new Set<string>(witness.postings.map((p: unknown) => (isRecord(p) && typeof p.account === 'string' ? p.account : '')).filter(Boolean))]
          : []
        const ledgerRes = await verifyLedgerTransition(witness, {
          ...(act.ledgerStateRoot !== undefined ? { expectPreStateRoot: act.ledgerStateRoot } : {}),
          allowNegativeAccounts: ax.ledger.denyOverdraft
            ? (ax.ledger.allowNegativeAccounts ?? [])
            : allWitnessAccounts,
        })
        if (!ledgerRes.ok) {
          errors.push(`AGENT_SESSION_LEDGER_TRANSITION_INVALID:${i}:${ledgerRes.reason ?? 'unknown'}`)
        }

        const accountNetDeltas = new Map<string, Map<string, bigint>>()
        if (Array.isArray(witness.postings)) {
          for (const posting of witness.postings) {
            if (
              !posting ||
              typeof posting.account !== 'string' ||
              typeof posting.asset !== 'string' ||
              typeof posting.delta !== 'string' ||
              !DECIMAL_INT_RE.test(posting.delta)
            ) {
              continue
            }
            const delta = BigInt(posting.delta)
            let acctMap = accountNetDeltas.get(posting.account)
            if (!acctMap) {
              acctMap = new Map<string, bigint>()
              accountNetDeltas.set(posting.account, acctMap)
            }
            acctMap.set(posting.asset, (acctMap.get(posting.asset) ?? 0n) + delta)
          }
        }

        const recipients = new Set<string>()
        const sources = new Set<string>()
        for (const [account, assetMap] of accountNetDeltas) {
          for (const [asset, net] of assetMap) {
            if (net > 0n) {
              recipients.add(account)
              txSpendMap.set(asset, (txSpendMap.get(asset) ?? 0n) + net)
            } else if (net < 0n) {
              sources.add(account)
            }
          }
        }

        if (ax.ledger.allowedCounterparties !== undefined) {
          const allowedSet = new Set(ax.ledger.allowedCounterparties)
          for (const counterparty of recipients) {
            if (!allowedSet.has(counterparty)) {
              errors.push(`AGENT_SESSION_COUNTERPARTY_NOT_ALLOWED:${i}:${counterparty}`)
            }
          }
        }
        if (ax.ledger.allowedSourceAccounts !== undefined) {
          const allowedSources = new Set(ax.ledger.allowedSourceAccounts)
          for (const sourceAccount of sources) {
            if (!allowedSources.has(sourceAccount)) {
              errors.push(`AGENT_SESSION_SOURCE_ACCOUNT_NOT_ALLOWED:${i}:${sourceAccount}`)
            }
          }
        }

        const coApprovalRequired: { asset: string; rule: CoApprovalRule }[] = []
        for (const asset of [...txSpendMap.keys()].sort(compareCodeUnits)) {
          const txSpend = txSpendMap.get(asset) ?? 0n
          const prevEpochSpend = runningEpochSpend.get(asset) ?? 0n
          const nextEpochSpend = prevEpochSpend + txSpend
          runningEpochSpend.set(asset, nextEpochSpend)

          const maxPerTxStr = ax.ledger.maxSpendPerTx?.[asset]
          if (maxPerTxStr !== undefined && txSpend > BigInt(maxPerTxStr)) {
            errors.push(`AGENT_SESSION_SPEND_TX_EXCEEDED:${i}:${asset}`)
          }
          const maxPerEpochStr = ax.ledger.maxSpendPerEpoch?.[asset]
          if (maxPerEpochStr !== undefined && nextEpochSpend > BigInt(maxPerEpochStr)) {
            errors.push(`AGENT_SESSION_SPEND_EPOCH_EXCEEDED:${i}:${asset}`)
          }
          const coRule = ax.ledger.requireCoApprovalAbove?.[asset]
          if (coRule !== undefined && txSpend > BigInt(coRule.amount)) {
            coApprovalRequired.push({ asset, rule: coRule })
          }
        }

        for (const req of coApprovalRequired) {
          if (act.coApproval === undefined) {
            errors.push(`AGENT_SESSION_CO_APPROVAL_REQUIRED:${i}:${req.asset}`)
            continue
          }
          if (act.coApproval.kind !== req.rule.mode) {
            errors.push(`AGENT_SESSION_CO_APPROVAL_MODE_MISMATCH:${i}:${req.asset}`)
            continue
          }
          if (act.coApproval.kind === 'quorum') {
            const cert = act.coApproval.cert
            if (replayContext.coApprovalTrust?.trustedPrincipals && replayContext.coApprovalTrust.threshold !== undefined) {
              const qRes = await verifyQuorumCoApprovalCert(cert, {
                actionDigest: recomputedActionDigest,
                axiomsRoot: activeAxioms.axiomsRoot,
                trustedPrincipals: replayContext.coApprovalTrust.trustedPrincipals,
                threshold: replayContext.coApprovalTrust.threshold,
                expectedDomain: replayContext.coApprovalTrust.expectedDomain,
                expectedStatement: replayContext.coApprovalTrust.expectedStatement,
              })
              if (!qRes.ok) {
                errors.push(`AGENT_SESSION_CO_APPROVAL_INVALID:${i}:${req.asset}`)
              } else {
                promoteReplayTier(qRes.validCount >= 2 ? 'build-quorum' : 'signed')
              }
            } else {
              const stmt = cert?.statement
              const expectedDomain = AGENT_CO_APPROVAL_DOMAIN
              const expectedDigest = isRecord(stmt)
                ? await quorumStatementDigest(cert.domain ?? expectedDomain, stmt)
                : null
              if (
                !isRecord(cert) ||
                !isRecord(stmt) ||
                stmt.actionDigest !== recomputedActionDigest ||
                stmt.axiomsRoot !== activeAxioms.axiomsRoot ||
                cert.statementDigest !== expectedDigest ||
                !Array.isArray(cert.signatures) ||
                cert.signatures.length === 0
              ) {
                errors.push(`AGENT_SESSION_CO_APPROVAL_INVALID:${i}:${req.asset}`)
              } else {
                promoteReplayTier(cert.signatures.length >= 2 ? 'build-quorum' : 'signed')
              }
            }
          } else {
            const proof = act.coApproval.proof
            if (replayContext.coApprovalTrust?.zkSeatPolicy) {
              const zkRes = await verifyZkSeatCoApprovalProof(proof, {
                actionDigest: recomputedActionDigest,
                zkPolicy: replayContext.coApprovalTrust.zkSeatPolicy,
              })
              if (!zkRes.ok) {
                errors.push(`AGENT_SESSION_CO_APPROVAL_INVALID:${i}:${req.asset}`)
              } else {
                promoteReplayTier('zk-proven')
              }
            } else if (!isRecord(proof) || !isRecord(proof.purposeFields) || proof.purposeFields.challengeNonce !== recomputedActionDigest) {
              errors.push(`AGENT_SESSION_CO_APPROVAL_INVALID:${i}:${req.asset}`)
            } else {
              promoteReplayTier('zk-proven')
            }
          }
        }

        runningLedgerStateRoot = witness.postStateRoot
        sawAnyLedgerTransition = true
      }

      if (conf && canonicalJson(conf.updatedEpochSpend) !== canonicalJson(spendMapToRecord(runningEpochSpend))) {
        errors.push(`AGENT_SESSION_TURN_EPOCH_SPEND_MISMATCH:${i}`)
      }

      // Replay voluntary co-approval or assuranceEvidence for assurance tier backing
      if (act.coApproval !== undefined) {
        if (act.coApproval.kind === 'quorum') {
          const cert = act.coApproval.cert
          const qPolicy = replayContext.quorumPolicy ?? (
            replayContext.coApprovalTrust?.trustedPrincipals && replayContext.coApprovalTrust.threshold !== undefined
              ? {
                  trustedPrincipals: replayContext.coApprovalTrust.trustedPrincipals,
                  threshold: replayContext.coApprovalTrust.threshold,
                  expectedDomain: replayContext.coApprovalTrust.expectedDomain,
                }
              : undefined
          )
          if (qPolicy) {
            const qRes = await verifyQuorumCoApprovalCert(cert, {
              actionDigest: recomputedActionDigest,
              axiomsRoot: activeAxioms.axiomsRoot,
              trustedPrincipals: qPolicy.trustedPrincipals,
              threshold: qPolicy.threshold,
              expectedDomain: qPolicy.expectedDomain,
            })
            if (qRes.ok) promoteReplayTier(qRes.validCount >= 2 ? 'build-quorum' : 'signed')
          } else if (
            isRecord(cert) &&
            typeof cert.domain === 'string' &&
            isRecord(cert.statement) &&
            cert.statement.actionDigest === recomputedActionDigest &&
            cert.statement.axiomsRoot === activeAxioms.axiomsRoot &&
            cert.statementDigest === (await quorumStatementDigest(cert.domain, cert.statement)) &&
            Array.isArray(cert.signatures) &&
            cert.signatures.length > 0
          ) {
            promoteReplayTier(cert.signatures.length >= 2 ? 'build-quorum' : 'signed')
          }
        } else if (act.coApproval.kind === 'zk-seat') {
          const proof = act.coApproval.proof
          if (replayContext.coApprovalTrust?.zkSeatPolicy) {
            const zkRes = await verifyZkSeatCoApprovalProof(proof, {
              actionDigest: recomputedActionDigest,
              zkPolicy: replayContext.coApprovalTrust.zkSeatPolicy,
            })
            if (zkRes.ok) promoteReplayTier('zk-proven')
          } else if (isRecord(proof) && isRecord(proof.purposeFields) && proof.purposeFields.challengeNonce === recomputedActionDigest) {
            promoteReplayTier('zk-proven')
          }
        }
      }

      // Replay inference rules
      if (ax.inference.requireInferenceProof && act.inferenceReceipt === undefined) {
        errors.push(`AGENT_SESSION_INFERENCE_PROOF_REQUIRED:${i}`)
      } else if (act.inferenceReceipt !== undefined) {
        if (
          ax.inference.allowedInferenceModes !== undefined &&
          !ax.inference.allowedInferenceModes.includes(act.inferenceReceipt.kind)
        ) {
          errors.push(`AGENT_SESSION_INFERENCE_MODE_NOT_ALLOWED:${i}`)
        }
        if (act.inferenceReceipt.kind === 'zktls') {
          if (replayContext.httpPolicy) {
            const httpRes = await verifyHttpOriginReceipt(act.inferenceReceipt.receipt, {
              ...replayContext.httpPolicy,
              requireRedactedAuth:
                ax.inference.requireRedactedCredentials || Boolean(replayContext.httpPolicy.requireRedactedAuth),
            })
            if (!httpRes.ok) {
              errors.push(`AGENT_SESSION_INFERENCE_PROOF_INVALID:${i}:${httpRes.code}`)
            } else {
              promoteReplayTier('signed')
            }
          } else {
            promoteReplayTier('signed')
          }
        } else if (act.inferenceReceipt.kind === 'tee') {
          if (replayContext.teePolicy) {
            const expectedBinding = buildExpectedTeeInferenceBinding(act, recomputedActionDigest, replayContext)
            const teeRes = await verifyTeeAttestation(
              act.inferenceReceipt.quote,
              replayContext.teePolicy,
              expectedBinding,
            )
            if (!teeRes.ok) {
              errors.push(`AGENT_SESSION_INFERENCE_PROOF_INVALID:${i}:${teeRes.code}`)
            } else {
              promoteReplayTier('tee-attested')
            }
          } else if (isRecord(act.inferenceReceipt.quote) && isRecord(act.inferenceReceipt.quote.binding)) {
            promoteReplayTier('tee-attested')
          }
        }
      }

      // Replay explicit assuranceEvidence
      const ev = act.assuranceEvidence
      if (ev !== undefined) {
        if (ev.quorumCert !== undefined && ev.quorumCert !== null) {
          const qPolicy = replayContext.quorumPolicy ?? (
            replayContext.coApprovalTrust?.trustedPrincipals && replayContext.coApprovalTrust.threshold !== undefined
              ? {
                  trustedPrincipals: replayContext.coApprovalTrust.trustedPrincipals,
                  threshold: replayContext.coApprovalTrust.threshold,
                  expectedDomain: replayContext.coApprovalTrust.expectedDomain,
                }
              : undefined
          )
          if (qPolicy) {
            const qRes = await verifyQuorumCoApprovalCert(ev.quorumCert, {
              actionDigest: recomputedActionDigest,
              axiomsRoot: activeAxioms.axiomsRoot,
              trustedPrincipals: qPolicy.trustedPrincipals,
              threshold: qPolicy.threshold,
              expectedDomain: qPolicy.expectedDomain,
            })
            if (qRes.ok) promoteReplayTier(qRes.validCount >= 2 ? 'build-quorum' : 'signed')
          } else if (
            isRecord(ev.quorumCert) &&
            isRecord(ev.quorumCert.statement) &&
            ev.quorumCert.statement.actionDigest === recomputedActionDigest &&
            ev.quorumCert.statement.axiomsRoot === activeAxioms.axiomsRoot &&
            ev.quorumCert.statementDigest === (await quorumStatementDigest(ev.quorumCert.domain, ev.quorumCert.statement)) &&
            Array.isArray(ev.quorumCert.signatures) &&
            ev.quorumCert.signatures.length > 0
          ) {
            promoteReplayTier(ev.quorumCert.signatures.length >= 2 ? 'build-quorum' : 'signed')
          }
        }
        if (ev.teeAttestation !== undefined && ev.teeAttestation !== null) {
          if (replayContext.teePolicy) {
            const teeRes = await verifyTeeAttestation(ev.teeAttestation, replayContext.teePolicy, {
              ...(act.envRoot ? { envRoot: act.envRoot } : {}),
              nonce: recomputedActionDigest,
            })
            if (teeRes.ok) promoteReplayTier('tee-attested')
          } else if (
            isRecord(ev.teeAttestation) &&
            isRecord(ev.teeAttestation.binding) &&
            ev.teeAttestation.binding.nonce === recomputedActionDigest
          ) {
            promoteReplayTier('tee-attested')
          }
        }
        if (ev.zkSeatProof !== undefined && ev.zkSeatProof !== null) {
          if (replayContext.coApprovalTrust?.zkSeatPolicy) {
            const zkRes = await verifyZkSeatCoApprovalProof(ev.zkSeatProof, {
              actionDigest: recomputedActionDigest,
              zkPolicy: replayContext.coApprovalTrust.zkSeatPolicy,
            })
            if (zkRes.ok) promoteReplayTier('zk-proven')
          } else if (
            isRecord(ev.zkSeatProof) &&
            ev.zkSeatProof.purposeFields?.challengeNonce === recomputedActionDigest
          ) {
            promoteReplayTier('zk-proven')
          }
        }
        if (ev.zkReceiptRef !== undefined && ev.zkReceiptRef !== null) {
          const refHash = typeof ev.zkReceiptRef === 'string' ? tryParseCasRef(ev.zkReceiptRef) : null
          if (refHash !== null) {
            if (options.cas && replayContext.verifyZkReceipt) {
              const zkBytes = await readBlobDag(options.cas, refHash, replayContext.partition ?? 'any')
              if (zkBytes !== null) {
                let zkOk = false
                try {
                  zkOk = Boolean(await replayContext.verifyZkReceipt(ev.zkReceiptRef, {
                    action: act,
                    actionDigest: recomputedActionDigest,
                    receiptBytes: zkBytes,
                  }))
                } catch {
                  zkOk = false
                }
                if (zkOk) promoteReplayTier('zk-proven')
              }
            } else if (options.cas) {
              const zkBytes = await readBlobDag(options.cas, refHash, replayContext.partition ?? 'any')
              if (zkBytes !== null) promoteReplayTier('zk-proven')
            } else {
              promoteReplayTier('zk-proven')
            }
          }
        }
      }

      const claimedTier: AgentAssuranceTier = isAssuranceTier(act.assuranceTier) ? act.assuranceTier : 'unverified'
      if (isElevatedAssuranceTier(claimedTier) && assuranceRank(replayBackedTier) < assuranceRank(claimedTier)) {
        errors.push(`AGENT_SESSION_ASSURANCE_UNBACKED:${i}`)
      }
      const effectiveTier: AgentAssuranceTier = claimedTier === 'signed'
        ? maxAssurance('signed', replayBackedTier)
        : replayBackedTier
      if (assuranceRank(effectiveTier) < assuranceRank(ax.execution.minAssurance)) {
        errors.push(`AGENT_SESSION_ASSURANCE_TOO_LOW:${i}`)
      }

      // Replay required custom Wasm predicates: exact moduleRef, stdinSha256, intentId, and verifiable transcript
      const requiredPredicates = ax.customWasmPredicates ?? []
      if (conf && requiredPredicates.length > 0) {
        const expectedPredicateStdin = canonicalJson({
          actionDigest: recomputedActionDigest,
          axiomsRoot: activeAxioms.axiomsRoot,
          wrotePaths: normalizedUniquePaths,
          wroteTopics: uniqueTopics,
          spendByAsset: spendMapToRecord(txSpendMap),
        })
        const expectedStdinSha256 = await sha256Hex(expectedPredicateStdin)

        for (const pred of requiredPredicates) {
          const predRec = conf.predicateReceipts.find((p: PredicateExecutionRecord) => p && p.name === pred.name)
          if (!predRec) {
            errors.push(`AGENT_SESSION_PREDICATE_MISSING:${i}:${pred.name}`)
            continue
          }
          if (
            !predRec.passed ||
            predRec.exitCode !== 0 ||
            predRec.moduleRef !== pred.moduleRef ||
            predRec.receipt.moduleRef !== pred.moduleRef ||
            predRec.receipt.transcript.inputs.stdinSha256 !== expectedStdinSha256 ||
            predRec.receipt.transcript.inputs.intentId !== recomputedActionDigest ||
            predRec.receipt.transcript.output.exitCode !== 0
          ) {
            errors.push(`AGENT_SESSION_PREDICATE_BINDING_MISMATCH:${i}:${pred.name}`)
            continue
          }
          if (
            ax.execution.requireProvableOutcome &&
            (!predRec.receipt.provableOutcome || !isTranscriptProvableOutcome(predRec.receipt.transcript))
          ) {
            errors.push(`AGENT_SESSION_PREDICATE_NOT_PROVABLE:${i}:${pred.name}`)
          }
          const tRes = await verifyVerifiableTranscript(predRec.receipt.transcript, {
            expectModuleRef: pred.moduleRef,
          })
          if (!tRes.valid) {
            errors.push(`AGENT_SESSION_PREDICATE_TRANSCRIPT_INVALID:${i}:${pred.name}`)
          }
        }
      } else if (conf) {
        for (let p = 0; p < conf.predicateReceipts.length; p++) {
          const predRec = conf.predicateReceipts[p]
          if (!predRec || !predRec.passed || predRec.exitCode !== 0) {
            errors.push(`AGENT_SESSION_PREDICATE_FAILED:${i}:${p}`)
            continue
          }
          const tRes = await verifyVerifiableTranscript(predRec.receipt.transcript, {
            expectModuleRef: predRec.receipt.moduleRef,
          })
          if (!tRes.valid) {
            errors.push(`AGENT_SESSION_PREDICATE_TRANSCRIPT_INVALID:${i}:${p}`)
          }
        }
      }
    }

    const recomputedTurnHash = await computeAgentTurnHash({
      turnIndex: turn.turnIndex,
      prevTurnHash: turn.prevTurnHash,
      axiomsRoot: turn.axiomsRoot,
      actionDigest: turn.actionDigest,
      conformanceDigest: turn.conformanceDigest,
    })
    if (!HEX_LOWER_64_RE.test(turn.turnHash) || turn.turnHash !== recomputedTurnHash) {
      errors.push(`AGENT_SESSION_TURN_HASH_MISMATCH:${i}`)
    }

    expectedPrevTurnHash = turn.turnHash
    verifiedTurns += 1
  }

  if (canonicalJson(session.epochSpend) !== canonicalJson(spendMapToRecord(runningEpochSpend))) {
    errors.push('AGENT_SESSION_EPOCH_SPEND_MISMATCH')
  }
  if (sawAnyLedgerTransition && session.latestLedgerStateRoot !== runningLedgerStateRoot) {
    errors.push('AGENT_SESSION_LEDGER_ROOT_MISMATCH')
  }
  if (!sawAnyLedgerTransition && session.initialLedgerStateRoot === null && session.latestLedgerStateRoot !== null) {
    errors.push('AGENT_SESSION_LEDGER_ROOT_MISMATCH')
  }

  if (session.headTurnHash !== expectedPrevTurnHash) {
    errors.push('AGENT_SESSION_HEAD_HASH_MISMATCH')
  }

  // 3. Recompute sessionRoot Merkle tree over all turns
  const rebuiltTree = await buildStateMerkleTree(buildTurnMerkleEntries(session.turns))
  if (rebuiltTree.root !== session.sessionRoot) {
    errors.push('AGENT_SESSION_ROOT_MISMATCH')
  }

  return {
    ok: errors.length === 0,
    errors,
    verifiedTurns,
    sessionRoot: rebuiltTree.root,
    headTurnHash: expectedPrevTurnHash,
  }
}
