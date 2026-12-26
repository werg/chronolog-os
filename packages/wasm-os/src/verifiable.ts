// SPDX-License-Identifier: MIT
// Browser-safe unified verifiable computing SDK for Chronolog OS, `chronolog-ledger`,
// verified on-log UI publications, and live on-log agent axioms (`@chronolog/wasm-os/verifiable`).
//
// Zero `node:*` imports; depends strictly on `@chronolog/peer-session/*` and browser-safe OS modules.

import type { ContentAddressedStore } from '@chronolog/peer-session/kernel'
import { canonicalJson } from './internal/util.ts'
import {
  admitVerifiableProgram,
  admitWasmProgram,
  assessWasmVerifiability,
  DEFAULT_VERIFIABLE_PROFILE,
  type AdmitWasmOptions,
  type VerifiableAdmitProfile,
} from './wasm-admit.ts'
import {
  runVerifiableProgram,
  VERIFIABLE_RECEIPT_FORMAT,
  VERIFIABLE_TRANSCRIPT_FORMAT,
  verifyVerifiableTranscript,
  type RunVerifiableProgramOptions,
  type VerifiableExecutionReceipt,
  type VerifiableTranscript,
} from './verifiable-lane.ts'
import {
  buildVerifiableUpgradeCertificate,
  createVerifiableEnv,
  exportInTotoStatement,
  putArtifactProvenance,
  readVerifiableEnv,
  verifyArtifactProvenance,
  verifyUpgradeCertificate,
  verifyVerifiableEnv,
  type AssuranceTier,
  type ProvenancePolicy,
  type VerifiableEnvManifest,
  type VerifiableEnvSpec,
} from './verifiable-env.ts'
import {
  openQuantumDispute,
  runInteractiveBisection,
  type OpenQuantumDisputeParams,
  type RunInteractiveBisectionParams,
} from './verifiable-dispute.ts'
import {
  challengeTeeAttestation,
  TEE_ATTESTATION_FORMAT,
  TeeQuarantineRegistry,
  verifyTeeAttestation,
  verifyTeeOverturn,
  type TeeQuoteEnvelope,
  type TeeTrustPolicy,
} from './verifiable-tee.ts'
import {
  verifyHttpOriginReceipt,
  ZKTLS_RECEIPT_FORMAT,
  type HttpOriginTrustPolicy,
  type VerifiableHttpReceipt,
} from './verifiable-http.ts'
import {
  ANON_EXEC_AUTH_FORMAT,
  LEDGER_TRANSITION_FORMAT,
  QUORUM_CERT_FORMAT,
  verifyAnonymousExecutionRight,
  verifyLedgerTransition,
  verifyQuorumCertificate,
  type AnonymousExecutionProof,
  type LedgerTransitionWitness,
  type QuorumCertificate,
  type VerifyAnonymousExecutionRightExpected,
  type VerifyLedgerTransitionOptions,
  type VerifyQuorumCertificateOptions,
} from './verifiable-circuits.ts'
import {
  auditUiBundleFiles,
  createVerifiedUiBuild,
  VERIFIED_UI_BUILD_FORMAT,
  verifyUiPublication,
  type CreateVerifiedUiBuildOptions,
  type VerifiedUiBuildManifest,
  type VerifyUiPublicationPolicy,
} from './verifiable-ui.ts'
import {
  appendVerifiedAgentTurn,
  createAgentAxiomSet,
  createAgentSession,
  evaluateAgentAxioms,
  upgradeSessionAxioms,
  verifyAgentAxiomSet,
  verifyAgentSession,
  type AgentAxiomSetSpec,
  type AgentGovernancePolicy,
  type AppendVerifiedAgentTurnOptions,
  type CreateAgentSessionOptions,
  type EvaluateAgentAxiomsInput,
  type SignedAgentAxiomSet,
  type VerifyAgentSessionOptions,
} from './verifiable-agents.ts'
import {
  createLedgerOsBridge,
  escalateEnvelopeDispute,
  LEDGER_COMPUTE_ENVELOPE_FORMAT,
  type CreateLedgerOsBridgeOptions,
  type LedgerComputeEnvelope,
  type LedgerVerificationPolicy,
  type ZkReceiptVerifier,
} from './verifiable-ledger.ts'

export * from './wasm-admit.ts'
export * from './verifiable-lane.ts'
export * from './verifiable-env.ts'
export * from './verifiable-dispute.ts'
export * from './verifiable-tee.ts'
export * from './verifiable-http.ts'
export * from './verifiable-circuits.ts'
export * from './verifiable-ui.ts'
export * from './verifiable-agents.ts'
export {
  ASSURANCE_TIERS,
  buildLedgerQuorumStatement,
  buildLedgerTeeBinding,
  compareAssuranceTier,
  computeLedgerEnvelopeDigest,
  createLedgerOsBridge,
  escalateEnvelopeDispute,
  LEDGER_BRIDGE_POLICY_FORMAT,
  LEDGER_COMPUTE_ENVELOPE_FORMAT,
  type AtomicLedgerTopicUpdate,
  type CreateLedgerOsBridgeOptions,
  type EscalateEnvelopeDisputeInput,
  type ExecuteForLedgerInput,
  type ExecuteForLedgerResult,
  type LedgerComputeEnvelope,
  type LedgerComputeEnvelopeCore,
  type LedgerComputeEvidence,
  type LedgerEnvelopeVerificationResult,
  type LedgerOsBridge,
  type LedgerQuorumPolicy,
  type LedgerVerificationPolicy,
  type ZkReceiptVerifier,
} from './verifiable-ledger.ts'

export const VERIFIABLE_COPROCESSOR_FORMAT = 'chronolog-verifiable-coprocessor/v1' as const

export interface VerifyAnyArtifactPolicy {
  readonly cas?: ContentAddressedStore
  readonly ledgerPolicy?: LedgerVerificationPolicy
  readonly uiPolicy?: VerifyUiPublicationPolicy
  readonly teePolicy?: TeeTrustPolicy
  readonly httpPolicy?: HttpOriginTrustPolicy
  readonly quorumPolicy?: VerifyQuorumCertificateOptions
  readonly ledgerTransitionOptions?: VerifyLedgerTransitionOptions
  readonly zkSeatPolicy?: VerifyAnonymousExecutionRightExpected
  readonly expectEnvRoot?: string
  readonly expectModuleRef?: string
}

export interface VerifyAnyArtifactResult {
  readonly ok: boolean
  readonly format: string
  readonly assuranceTier?: AssuranceTier | string
  readonly detail: unknown
  readonly reasons: readonly string[]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function intersectEnvAllowlist(
  expectEnvRoot: string,
  existing?: readonly string[] | ReadonlySet<string>,
): readonly string[] {
  if (existing === undefined) return [expectEnvRoot]
  const set = existing instanceof Set ? existing : new Set(existing)
  return set.has(expectEnvRoot) ? [expectEnvRoot] : []
}

/**
 * Auto-detecting browser-safe verifier covering every Chronolog OS verifiable artifact format:
 * execution transcripts/receipts, ledger compute envelopes, verified UI builds, TEE quotes,
 * zkTLS HTTP receipts, double-entry ledger transitions, ML-DSA-65 quorum certificates, and
 * Plonky3 `zk-seat` execution proofs.
 */
export async function verifyVerifiableArtifact(
  artifact: unknown,
  policy: VerifyAnyArtifactPolicy = {},
): Promise<VerifyAnyArtifactResult> {
  if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) {
    return { ok: false, format: 'unknown', detail: null, reasons: ['VERIFIABLE_ARTIFACT_INVALID'] }
  }
  const record = artifact as Record<string, unknown>
  const format = typeof record.format === 'string'
    ? record.format
    : (record.originProof && typeof record.originProof === 'object' && (record.originProof as Record<string, unknown>).format === ZKTLS_RECEIPT_FORMAT
      ? ZKTLS_RECEIPT_FORMAT
      : 'unknown')

  if (format === VERIFIABLE_TRANSCRIPT_FORMAT) {
    const transcript = artifact as VerifiableTranscript
    const verdict = await verifyVerifiableTranscript(transcript, {
      ...(policy.expectModuleRef !== undefined ? { expectModuleRef: policy.expectModuleRef } : {}),
    })
    const reasons: string[] = [...(verdict.valid ? [] : verdict.errors)]
    if (policy.expectEnvRoot !== undefined && transcript.envRoot !== policy.expectEnvRoot) {
      reasons.push('VERIFIABLE_ENV_ROOT_MISMATCH')
    }
    return {
      ok: reasons.length === 0,
      format,
      assuranceTier: reasons.length === 0 ? 'executed' : 'unverified',
      detail: verdict,
      reasons,
    }
  }

  if (format === VERIFIABLE_RECEIPT_FORMAT) {
    if (
      typeof record.moduleRef !== 'string' ||
      (record.envRoot !== null && typeof record.envRoot !== 'string') ||
      !isPlainRecord(record.transcript) ||
      !isPlainRecord(record.statement) ||
      !isPlainRecord(record.output)
    ) {
      return {
        ok: false,
        format,
        assuranceTier: 'unverified',
        detail: null,
        reasons: ['VERIFIABLE_RECEIPT_SHAPE_INVALID'],
      }
    }
    const receipt = artifact as VerifiableExecutionReceipt
    const verdict = await verifyVerifiableTranscript(receipt.transcript, {
      expectModuleRef: policy.expectModuleRef ?? receipt.moduleRef,
      expectReadsRoot: receipt.statement.readsMerkleRoot,
      expectOutputDigest: receipt.statement.outputDigest,
      expectPostStateRoot: receipt.statement.postStateMerkleRoot,
      expectInputDigest: receipt.statement.inputDigest,
      expectPreStateDigest: receipt.statement.preStateDigest,
    })
    const reasons: string[] = [...(verdict.valid ? [] : verdict.errors)]
    if (
      receipt.moduleRef !== receipt.transcript.moduleRef ||
      receipt.statement.moduleRef !== receipt.moduleRef
    ) {
      reasons.push('VERIFIABLE_RECEIPT_MODULE_MISMATCH')
    }
    if (
      receipt.envRoot !== receipt.transcript.envRoot ||
      receipt.statement.envRoot !== receipt.envRoot
    ) {
      reasons.push('VERIFIABLE_RECEIPT_ENV_MISMATCH')
    }
    if (
      receipt.statement.transcriptDigest !== receipt.transcript.transcriptDigest ||
      receipt.statement.exitCode !== receipt.transcript.output?.exitCode
    ) {
      reasons.push('VERIFIABLE_RECEIPT_STATEMENT_MISMATCH')
    }
    if (
      !isPlainRecord(receipt.transcript.output) ||
      !isPlainRecord(receipt.transcript.stagedWrites) ||
      !Array.isArray(receipt.output.commands) ||
      !isPlainRecord(receipt.output.writes) ||
      !Array.isArray(receipt.transcript.stagedWrites.commands) ||
      !isPlainRecord(receipt.transcript.stagedWrites.writes) ||
      receipt.output.stdout !== receipt.transcript.output.stdout ||
      receipt.output.stderr !== receipt.transcript.output.stderr ||
      (receipt.output.stdoutRef ?? undefined) !== (receipt.transcript.output.stdoutRef ?? undefined) ||
      (receipt.output.stderrRef ?? undefined) !== (receipt.transcript.output.stderrRef ?? undefined) ||
      receipt.output.exitCode !== receipt.transcript.output.exitCode ||
      receipt.output.signal !== receipt.transcript.output.signal ||
      receipt.output.rejected !== receipt.transcript.output.rejected ||
      canonicalJson(receipt.output.commands) !== canonicalJson(receipt.transcript.stagedWrites.commands) ||
      canonicalJson(receipt.output.writes) !== canonicalJson(receipt.transcript.stagedWrites.writes)
    ) {
      reasons.push('VERIFIABLE_RECEIPT_OUTPUT_MISMATCH')
    }
    if (policy.expectEnvRoot !== undefined && receipt.envRoot !== policy.expectEnvRoot) {
      reasons.push('VERIFIABLE_ENV_ROOT_MISMATCH')
    }
    if (policy.expectModuleRef !== undefined && receipt.moduleRef !== policy.expectModuleRef) {
      reasons.push('VERIFIABLE_MODULE_REF_MISMATCH')
    }
    return {
      ok: reasons.length === 0,
      format,
      assuranceTier: reasons.length === 0 ? 'executed' : 'unverified',
      detail: { transcript: verdict, receipt },
      reasons,
    }
  }

  if (format === LEDGER_COMPUTE_ENVELOPE_FORMAT) {
    if (!policy.cas) {
      return { ok: false, format, assuranceTier: 'unverified', detail: null, reasons: ['VERIFIABLE_CAS_REQUIRED'] }
    }
    const env = artifact as LedgerComputeEnvelope
    try {
      const effectiveLedgerPolicy: Partial<LedgerVerificationPolicy> = {
        ...policy.ledgerPolicy,
        ...(policy.expectEnvRoot !== undefined
          ? { allowedEnvRoots: intersectEnvAllowlist(policy.expectEnvRoot, policy.ledgerPolicy?.allowedEnvRoots) }
          : {}),
      }
      const bridge = createLedgerOsBridge({
        cas: policy.cas,
        ledgerTopic: env.ledgerTopic,
        envRoot: policy.expectEnvRoot ?? env.envRoot,
        policy: effectiveLedgerPolicy,
      })
      const verdict = await bridge.verifyLedgerEnvelope(env)
      const reasons = [...verdict.reasons]
      if (policy.expectModuleRef !== undefined && env.moduleRef !== policy.expectModuleRef) {
        reasons.push('VERIFIABLE_MODULE_REF_MISMATCH')
      }
      const ok = verdict.ok && reasons.length === 0
      return {
        ok,
        format,
        assuranceTier: ok ? verdict.assuranceTier : 'unverified',
        detail: verdict,
        reasons,
      }
    } catch (err) {
      const code = err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : (err instanceof Error ? err.message : String(err))
      return {
        ok: false,
        format,
        assuranceTier: 'unverified',
        detail: null,
        reasons: [code],
      }
    }
  }

  if (format === VERIFIED_UI_BUILD_FORMAT) {
    if (!policy.cas) {
      return { ok: false, format, assuranceTier: 'unverified', detail: null, reasons: ['VERIFIABLE_CAS_REQUIRED'] }
    }
    const effectiveUiPolicy: VerifyUiPublicationPolicy = {
      ...policy.uiPolicy,
      ...(policy.expectEnvRoot !== undefined
        ? { allowedEnvRoots: intersectEnvAllowlist(policy.expectEnvRoot, policy.uiPolicy?.allowedEnvRoots) }
        : {}),
    }
    const verdict = await verifyUiPublication(policy.cas, artifact as VerifiedUiBuildManifest, effectiveUiPolicy)
    const reasons = verdict.ok ? [] : [verdict.code ?? verdict.reason ?? 'UI_PUBLICATION_INVALID']
    if (
      policy.expectModuleRef !== undefined &&
      verdict.manifest?.reducerRef !== policy.expectModuleRef
    ) {
      reasons.push('VERIFIABLE_MODULE_REF_MISMATCH')
    }
    const ok = verdict.ok && reasons.length === 0
    return {
      ok,
      format,
      assuranceTier: ok ? verdict.assurance : 'unverified',
      detail: verdict,
      reasons,
    }
  }

  if (format === TEE_ATTESTATION_FORMAT) {
    if (!policy.teePolicy) {
      return { ok: false, format, detail: null, reasons: ['TEE_POLICY_REQUIRED'] }
    }
    const verdict = await verifyTeeAttestation(artifact as TeeQuoteEnvelope, policy.teePolicy)
    return {
      ok: verdict.ok,
      format,
      assuranceTier: verdict.ok ? 'tee-attested' : 'unverified',
      detail: verdict,
      reasons: verdict.ok ? [] : [`${verdict.code}:${verdict.reason}`],
    }
  }

  if (format === ZKTLS_RECEIPT_FORMAT) {
    if (!policy.httpPolicy) {
      return { ok: false, format, detail: null, reasons: ['HTTP_ORIGIN_POLICY_REQUIRED'] }
    }
    const verdict = await verifyHttpOriginReceipt(artifact as VerifiableHttpReceipt, policy.httpPolicy)
    return {
      ok: verdict.ok,
      format,
      assuranceTier: verdict.ok ? 'signed' : 'unverified',
      detail: verdict,
      reasons: verdict.ok ? [] : [`${verdict.code}:${verdict.reason}`],
    }
  }

  if (format === LEDGER_TRANSITION_FORMAT) {
    const verdict = await verifyLedgerTransition(artifact as LedgerTransitionWitness, policy.ledgerTransitionOptions)
    return {
      ok: verdict.ok,
      format,
      assuranceTier: verdict.ok ? 'executed' : 'unverified',
      detail: verdict,
      reasons: verdict.ok ? [] : [verdict.reason ?? 'LEDGER_TRANSITION_INVALID'],
    }
  }

  if (format === QUORUM_CERT_FORMAT) {
    if (!policy.quorumPolicy) {
      return { ok: false, format, detail: null, reasons: ['QUORUM_POLICY_REQUIRED'] }
    }
    const verdict = await verifyQuorumCertificate(artifact as QuorumCertificate, policy.quorumPolicy)
    return {
      ok: verdict.ok,
      format,
      assuranceTier: verdict.ok ? 'build-quorum' : 'unverified',
      detail: verdict,
      reasons: verdict.ok ? [] : [verdict.reason ?? 'QUORUM_VERIFICATION_FAILED'],
    }
  }

  if (format === ANON_EXEC_AUTH_FORMAT) {
    if (!policy.zkSeatPolicy) {
      return { ok: false, format, detail: null, reasons: ['ZK_SEAT_POLICY_REQUIRED'] }
    }
    const verdict = await verifyAnonymousExecutionRight(artifact as AnonymousExecutionProof, policy.zkSeatPolicy)
    return {
      ok: verdict.ok,
      format,
      assuranceTier: verdict.ok ? 'zk-proven' : 'unverified',
      detail: verdict,
      reasons: verdict.ok ? [] : [verdict.reason ?? 'ZK_SEAT_PROOF_INVALID'],
    }
  }

  return { ok: false, format, detail: null, reasons: [`VERIFIABLE_FORMAT_UNSUPPORTED:${format}`] }
}

export interface CreateVerifiableCoprocessorOptions {
  readonly cas: ContentAddressedStore
  readonly envRoot?: string | null
  readonly defaultProfile?: VerifiableAdmitProfile
  readonly teeQuarantine?: TeeQuarantineRegistry
  readonly verifyZkReceipt?: ZkReceiptVerifier
  readonly defaultLedgerPolicy?: LedgerVerificationPolicy
  readonly defaultUiPolicy?: VerifyUiPublicationPolicy
  readonly defaultGovernancePolicy?: AgentGovernancePolicy
}

/**
 * Unified browser-safe Verifiable Coprocessor SDK for `chronolog-ledger`, verified on-log UI
 * builds, and live axiom-governed AI agents.
 */
export function createVerifiableCoprocessor({
  cas,
  envRoot = null,
  defaultProfile = DEFAULT_VERIFIABLE_PROFILE,
  teeQuarantine = new TeeQuarantineRegistry(),
  verifyZkReceipt,
  defaultLedgerPolicy,
  defaultUiPolicy,
  defaultGovernancePolicy,
}: CreateVerifiableCoprocessorOptions) {
  let activeEnvRoot: string | null = envRoot

  const requireEnvRoot = (override?: string | null): string => {
    const resolved = override ?? activeEnvRoot
    if (!resolved) throw new Error('VERIFIABLE_COPROCESSOR_ENV_REQUIRED: pass envRoot or call env.create(...) first')
    return resolved
  }

  return {
    format: VERIFIABLE_COPROCESSOR_FORMAT,
    cas,
    teeQuarantine,
    get envRoot() {
      return activeEnvRoot
    },

    /** Assess or admit a Wasm program under Chronolog's mandatory verifiable admission rules. */
    admit: {
      assess: (bytes: Uint8Array, options?: Parameters<typeof assessWasmVerifiability>[1]) =>
        assessWasmVerifiability(bytes, options),
      check: (bytes: Uint8Array, options?: Omit<AdmitWasmOptions, 'profile'> & { profile?: VerifiableAdmitProfile }) =>
        admitWasmProgram(bytes, { profile: options?.profile ?? defaultProfile, ...options }),
      prepare: (bytes: Uint8Array, options?: Omit<AdmitWasmOptions, 'profile'> & { profile?: VerifiableAdmitProfile }) =>
        admitVerifiableProgram(bytes, { profile: options?.profile ?? defaultProfile, ...options }),
    },

    /** Direct-exec verifiable Wasm lane (zero `chronolog-shell.wasm` overhead). */
    run: (options: Omit<RunVerifiableProgramOptions, 'cas' | 'envRoot' | 'profile'> & {
      readonly envRoot?: string | null
      readonly profile?: VerifiableAdmitProfile
    }) =>
      runVerifiableProgram({
        cas,
        profile: options.profile ?? defaultProfile,
        envRoot: options.envRoot ?? activeEnvRoot ?? undefined,
        ...options,
      }),

    /** Content-addressed verifiable environments, upgrade gates, provenance DAGs, and SLSA/in-toto export. */
    env: {
      create: async (spec: VerifiableEnvSpec) => {
        const created = await createVerifiableEnv(cas, spec)
        activeEnvRoot = created.envRoot
        return created
      },
      read: (root = requireEnvRoot()) => readVerifiableEnv(cas, root),
      verify: (root = requireEnvRoot(), expected?: VerifiableEnvManifest) => verifyVerifiableEnv(cas, root, expected),
      upgradeGate: buildVerifiableUpgradeCertificate,
      verifyUpgrade: verifyUpgradeCertificate,
      putProvenance: (node: Parameters<typeof putArtifactProvenance>[1]) => putArtifactProvenance(cas, node),
      verifyProvenance: (ref: string, policy?: ProvenancePolicy) => verifyArtifactProvenance(cas, ref, policy),
      exportInToto: exportInTotoStatement,
    },

    /** First-class OS <-> `chronolog-ledger` bidirectional bridge. */
    ledger: (options: Omit<CreateLedgerOsBridgeOptions, 'cas' | 'envRoot' | 'verifyZkReceipt' | 'policy'> & {
      readonly envRoot?: string
      readonly policy?: LedgerVerificationPolicy
      readonly verifyZkReceipt?: ZkReceiptVerifier
    }) =>
      createLedgerOsBridge({
        cas,
        ledgerTopic: options.ledgerTopic,
        envRoot: requireEnvRoot(options.envRoot),
        policy: options.policy ?? defaultLedgerPolicy,
        verifyZkReceipt: options.verifyZkReceipt ?? verifyZkReceipt,
        partition: options.partition,
      }),

    /** Verified on-log UI builds & strict CSP/SRI/ledger-anchored publications. */
    ui: {
      auditFiles: auditUiBundleFiles,
      build: (options: Omit<CreateVerifiedUiBuildOptions, 'envRoot'> & { readonly envRoot?: string }) =>
        createVerifiedUiBuild(cas, { ...options, envRoot: requireEnvRoot(options.envRoot) }),
      verify: (manifestOrRef: string | VerifiedUiBuildManifest, policy?: VerifyUiPublicationPolicy) =>
        verifyUiPublication(cas, manifestOrRef, policy ?? defaultUiPolicy),
    },

    /** Live on-log agent axioms, proof-carrying custom Wasm predicates, and hash-chained agent sessions. */
    agents: {
      createAxioms: (spec: AgentAxiomSetSpec, governanceSigners: Parameters<typeof createAgentAxiomSet>[2]) =>
        createAgentAxiomSet(cas, spec, governanceSigners),
      verifyAxioms: (signed: SignedAgentAxiomSet, policy?: AgentGovernancePolicy, expectedPrevRoot?: string | null) =>
        verifyAgentAxiomSet(cas, signed, {
          ...(policy ?? defaultGovernancePolicy ?? (() => { throw new Error('GOVERNANCE_POLICY_REQUIRED') })()),
          ...(expectedPrevRoot !== undefined ? { expectedPrevRoot } : {}),
        }),
      evaluate: (input: Omit<EvaluateAgentAxiomsInput, 'cas' | 'governancePolicy'> & {
        readonly governancePolicy?: AgentGovernancePolicy
      }) =>
        evaluateAgentAxioms({
          ...input,
          cas,
          governancePolicy: input.governancePolicy ?? defaultGovernancePolicy ?? (() => { throw new Error('GOVERNANCE_POLICY_REQUIRED') })(),
        }),
      createSession: (options: Omit<CreateAgentSessionOptions, 'cas' | 'governancePolicy'> & {
        readonly governancePolicy?: AgentGovernancePolicy
      }) =>
        createAgentSession({
          ...options,
          cas,
          governancePolicy: options.governancePolicy ?? defaultGovernancePolicy ?? (() => { throw new Error('GOVERNANCE_POLICY_REQUIRED') })(),
        }),
      appendTurn: (options: Omit<AppendVerifiedAgentTurnOptions, 'cas' | 'governancePolicy'> & {
        readonly governancePolicy?: AgentGovernancePolicy
      }) =>
        appendVerifiedAgentTurn({
          ...options,
          cas,
          governancePolicy: options.governancePolicy ?? defaultGovernancePolicy ?? (() => { throw new Error('GOVERNANCE_POLICY_REQUIRED') })(),
        }),
      upgradeAxioms: (
        session: Parameters<typeof upgradeSessionAxioms>[0],
        nextAxioms: SignedAgentAxiomSet,
        governancePolicy?: AgentGovernancePolicy,
      ) =>
        upgradeSessionAxioms(
          session,
          nextAxioms,
          governancePolicy ?? defaultGovernancePolicy ?? (() => { throw new Error('GOVERNANCE_POLICY_REQUIRED') })(),
          cas,
        ),
      verifySession: (
        session: Parameters<typeof verifyAgentSession>[0],
        governancePolicy?: AgentGovernancePolicy,
        stateContext?: VerifyAgentSessionOptions['stateContext'],
      ) =>
        verifyAgentSession(session, {
          cas,
          governancePolicy: governancePolicy ?? defaultGovernancePolicy ?? (() => { throw new Error('GOVERNANCE_POLICY_REQUIRED') })(),
          ...(stateContext !== undefined ? { stateContext } : {}),
        }),
    },

    /** O(log N) quantum-bisection dispute engine & TEE deterministic overturn. */
    dispute: {
      open: (params: OpenQuantumDisputeParams) => openQuantumDispute(params),
      runBisection: (params: RunInteractiveBisectionParams) => runInteractiveBisection(params),
      escalateLedgerEnvelope: escalateEnvelopeDispute,
      challengeTee: challengeTeeAttestation,
      verifyTeeOverturn,
    },

    /** Auto-detecting verifier across all verifiable artifact formats. */
    verifyAny: (artifact: unknown, policy?: Omit<VerifyAnyArtifactPolicy, 'cas'>) =>
      verifyVerifiableArtifact(artifact, { cas, ...policy }),
  }
}
