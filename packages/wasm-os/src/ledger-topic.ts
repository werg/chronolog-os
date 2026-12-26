// SPDX-License-Identifier: MIT
//! Built-in deterministic, replay-protected, verifiable double-entry ledger reducer
//! (`chronolog-os-ledger/v1`) for Chronolog OS (`ledger` / `ledger/<name>`).
//!
//! Runs inside QuickJS with zero host-side I/O or async dependencies. Computes the exact same
//! canonical binary SHA-256 Merkle `stateRoot` as `buildStateMerkleTree(balances)` in
//! `verifiable-circuits.ts`, so `proveLedgerTransition` and `createLedgerOsBridge` match
//! byte-for-byte against live on-log ledger state across executing, trusting, and reopened replicas.
//!
//! Commands (direct, and `post` / `applyVerifiableCompute` via `applyFrom` from `takesFrom` topics):
//! - `mint { issuer, recipient, asset, amount, memo? }` (admin-only)
//! - `post { postings, memo?, expectedStateRoot?, proofRef?, envelopeDigest? }`
//! - `applyVerifiableCompute { envelopeRef, envelopeDigest, envRoot, preStateRoot, postStateRoot, postings, resultDigest, assuranceTier?, axiomsRoot?, teeMeasurement?, memo? }`
//! - `setGovernance { axiomsRoot?, requireAxiomsMatch?, trustedEnvRoots?, minAssurance?, allowNegativeAccounts?, quarantineMeasurement?, quarantinedMeasurements? }` (admin-only)
//! - `recordDisputeVerdict { disputeId, envelopeDigest?, winner, faultyStep, proofKind, proofRef?, quarantineMeasurement? }` (admin-only)
//!
//! Queries:
//! - `null` / `{ query: 'state' }`
//! - `{ query: 'stateRoot' }`
//! - `{ query: 'balance', account, asset? }`
//! - `{ query: 'balances' }`
//! - `{ query: 'envelope', envelopeDigest }`
//! - `{ query: 'history', limit? }`
//! - `{ query: 'governance' }`
//! - `{ query: 'describe' }`

import { canonicalJson, sha256 } from 'chronolog:crypto'
import { applySent } from './staged-topic.ts'

import type { OsContext, OsTx, Refusal } from './shapes.ts'
import type { StagedOutcome } from './staged-topic.ts'

export const LEDGER_TOPIC_FORMAT = 'chronolog-os-ledger/v1'
export const TOOL_CONTRACT_FORMAT = 'chronolog-tool/v1'

export type LedgerAssuranceTier = 'unverified' | 'signed' | 'build-quorum' | 'tee-attested' | 'zk-proven'

export interface LedgerPostingRecord {
  account: string
  asset: string
  delta: string
}

export interface LedgerAppliedEnvelope {
  envelopeDigest: string
  envelopeRef: string | null
  envRoot: string | null
  preStateRoot: string
  postStateRoot: string
  resultDigest: string | null
  assuranceTier: LedgerAssuranceTier
  axiomsRoot: string | null
  seq: number
  opId: string
  factId: string
  author: string
  atMs: number
  memo: string | null
}

export interface LedgerHistoryRow {
  seq: number
  opId: string
  factId: string
  author: string
  atMs: number
  kind: 'mint' | 'post' | 'applyVerifiableCompute'
  postings: readonly LedgerPostingRecord[]
  preStateRoot: string
  postStateRoot: string
  envelopeDigest?: string
  envelopeRef?: string
  envRoot?: string
  resultDigest?: string
  assuranceTier?: LedgerAssuranceTier
  axiomsRoot?: string
  proofRef?: string
  memo?: string
}

export interface LedgerDisputeRecord {
  disputeId: string
  envelopeDigest: string | null
  winner: string
  faultyStep: number | null
  proofKind: string
  proofRef: string | null
  quarantineMeasurement: string | null
  opId: string
  factId: string
  author: string
  atMs: number
}

export interface LedgerGovernanceView {
  axiomsRoot: string | null
  requireAxiomsMatch: boolean
  trustedEnvRoots: string[]
  minAssurance: LedgerAssuranceTier
  allowNegativeAccounts: string[]
  quarantinedMeasurements: string[]
}

export interface LedgerTopicState {
  format: string
  seq: number
  stateRoot: string
  balances: Record<string, Record<string, string>>
  allowNegativeAccounts: string[]
  trustedEnvRoots: string[]
  axiomsRoot: string | null
  requireAxiomsMatch: boolean
  minAssurance: LedgerAssuranceTier
  quarantinedMeasurements: string[]
  appliedEnvelopes: Record<string, LedgerAppliedEnvelope>
  appliedEnvelopeOrder: string[]
  seenEnvelopes: Record<string, true>
  history: LedgerHistoryRow[]
  disputes: LedgerDisputeRecord[]
}

export type LedgerTx = OsTx<Record<string, unknown>>
export type LedgerContext = OsContext<Record<string, unknown> | undefined>

const STATE_EMPTY_DOMAIN = 'chronolog/state-empty/v1'
const STATE_LEAF_DOMAIN = 'chronolog/state-leaf/v1:'
const STATE_NODE_DOMAIN = 'chronolog/state-node/v1:'

const HEX_64_RE = /^[0-9a-f]{64}$/u
const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u
const DECIMAL_INT_RE = /^-?(?:0|[1-9][0-9]*)$/u

const MAX_POSTINGS = 256
const MAX_ENVELOPES_KEPT = 256
const MAX_HISTORY_KEPT = 128
const MAX_DISPUTES_KEPT = 64
const MAX_GOVERNANCE_LIST = 256
const MAX_MEMO_LEN = 1024

const ASSURANCE_RANK: Readonly<Record<LedgerAssuranceTier, number>> = {
  unverified: 0,
  signed: 1,
  'build-quorum': 2,
  'tee-attested': 3,
  'zk-proven': 4,
}

const STAGED_COMMANDS: ReadonlySet<string | undefined> = new Set(['post', 'applyVerifiableCompute'])

const compareUtf16 = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const factIdOf = (tx: LedgerTx) => (typeof tx.factId === 'string' ? tx.factId : '')
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const fail = (reason: string, detail?: string): Refusal => (detail === undefined ? { ok: false, code: `ledger:${reason}` } : { ok: false, code: `ledger:${reason}`, detail })
const isAdmin = (tx: LedgerTx, ctx: LedgerContext | null | undefined) => typeof ctx?.can === 'function' && ctx.can('administrator', tx.author) === true
const isAssuranceTier = (value: unknown): value is LedgerAssuranceTier => typeof value === 'string' && Object.hasOwn(ASSURANCE_RANK, value)
const isAxiomsRoot = (value: unknown): value is string => typeof value === 'string' && (CAS_REF_RE.test(value) || HEX_64_RE.test(value))
const isNonEmptyString = (value: unknown, maxLen: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= maxLen && !value.includes('\0')

function parseMinorUnits(value: unknown): bigint | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? BigInt(value) : null
  }
  if (typeof value === 'string' && DECIMAL_INT_RE.test(value)) {
    return BigInt(value)
  }
  return null
}

function hashStateLeaf(account: string, accountBalances: Readonly<Record<string, string>>): string {
  return sha256(`${STATE_LEAF_DOMAIN}${JSON.stringify(account)}:${canonicalJson(accountBalances)}`)
}

function hashStateNode(leftHex: string, rightHex: string): string {
  return sha256(`${STATE_NODE_DOMAIN}${leftHex}:${rightHex}`)
}

/**
 * Compute the canonical binary SHA-256 Merkle root of `balances`.
 * Matches `buildStateMerkleTree(balances).root` in `verifiable-circuits.ts` byte-for-byte.
 */
function computeStateRoot(balances: Readonly<Record<string, Readonly<Record<string, string>>>>): string {
  const accounts = Object.keys(balances).filter(k => balances[k] !== undefined).sort(compareUtf16)
  if (accounts.length === 0) return sha256(STATE_EMPTY_DOMAIN)
  let current: string[] = []
  for (const account of accounts) {
    const acct = balances[account]
    if (acct !== undefined) current.push(hashStateLeaf(account, acct))
  }
  while (current.length > 1) {
    const next: string[] = []
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i]
      if (left === undefined) break
      const right = current[i + 1]
      next.push(right === undefined ? left : hashStateNode(left, right))
    }
    current = next
  }
  return current[0] ?? sha256(STATE_EMPTY_DOMAIN)
}

function normalizeAccountMap(raw: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {}
  const assets = Object.keys(raw).sort(compareUtf16)
  for (const asset of assets) {
    const val = raw[asset]
    if (val !== undefined) out[asset] = val
  }
  return out
}

function normalizeBalances(raw: Readonly<Record<string, Readonly<Record<string, string>>>>): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {}
  const accounts = Object.keys(raw).sort(compareUtf16)
  for (const account of accounts) {
    const acct = raw[account]
    if (acct !== undefined) out[account] = normalizeAccountMap(acct)
  }
  return out
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareUtf16)
}

function emptyState(): LedgerTopicState {
  return {
    format: LEDGER_TOPIC_FORMAT,
    seq: 0,
    stateRoot: sha256(STATE_EMPTY_DOMAIN),
    balances: {},
    allowNegativeAccounts: [],
    trustedEnvRoots: [],
    axiomsRoot: null,
    requireAxiomsMatch: false,
    minAssurance: 'signed',
    quarantinedMeasurements: [],
    appliedEnvelopes: {},
    appliedEnvelopeOrder: [],
    seenEnvelopes: {},
    history: [],
    disputes: [],
  }
}

function normalizeState(raw: LedgerTopicState | null | undefined): LedgerTopicState {
  if (!raw || !isObject(raw)) return emptyState()
  const balances = isObject(raw.balances) ? normalizeBalances(raw.balances) : {}
  const stateRoot = typeof raw.stateRoot === 'string' && HEX_64_RE.test(raw.stateRoot)
    ? raw.stateRoot
    : computeStateRoot(balances)
  return {
    format: LEDGER_TOPIC_FORMAT,
    seq: typeof raw.seq === 'number' && Number.isSafeInteger(raw.seq) && raw.seq >= 0 ? raw.seq : 0,
    stateRoot,
    balances,
    allowNegativeAccounts: Array.isArray(raw.allowNegativeAccounts) ? uniqueSorted(raw.allowNegativeAccounts) : [],
    trustedEnvRoots: Array.isArray(raw.trustedEnvRoots) ? uniqueSorted(raw.trustedEnvRoots) : [],
    axiomsRoot: isAxiomsRoot(raw.axiomsRoot) ? raw.axiomsRoot : null,
    requireAxiomsMatch: raw.requireAxiomsMatch === true,
    minAssurance: isAssuranceTier(raw.minAssurance) ? raw.minAssurance : 'signed',
    quarantinedMeasurements: Array.isArray(raw.quarantinedMeasurements) ? uniqueSorted(raw.quarantinedMeasurements) : [],
    appliedEnvelopes: isObject(raw.appliedEnvelopes) ? (raw.appliedEnvelopes as Record<string, LedgerAppliedEnvelope>) : {},
    appliedEnvelopeOrder: Array.isArray(raw.appliedEnvelopeOrder) ? [...raw.appliedEnvelopeOrder] : [],
    seenEnvelopes: isObject(raw.seenEnvelopes) ? (raw.seenEnvelopes as Record<string, true>) : {},
    history: Array.isArray(raw.history) ? raw.history : [],
    disputes: Array.isArray(raw.disputes) ? raw.disputes : [],
  }
}

function recordEnvelope(
  state: LedgerTopicState,
  entry: LedgerAppliedEnvelope,
): { appliedEnvelopes: Record<string, LedgerAppliedEnvelope>, appliedEnvelopeOrder: string[], seenEnvelopes: Record<string, true> } {
  const appliedEnvelopes: Record<string, LedgerAppliedEnvelope> = { ...state.appliedEnvelopes, [entry.envelopeDigest]: entry }
  const appliedEnvelopeOrder = [...state.appliedEnvelopeOrder, entry.envelopeDigest]
  while (appliedEnvelopeOrder.length > MAX_ENVELOPES_KEPT) {
    const evicted = appliedEnvelopeOrder.shift()
    if (evicted !== undefined && evicted !== entry.envelopeDigest) {
      delete appliedEnvelopes[evicted]
    }
  }
  const seenEnvelopes: Record<string, true> = { ...state.seenEnvelopes, [entry.envelopeDigest]: true }
  return { appliedEnvelopes, appliedEnvelopeOrder, seenEnvelopes }
}

function hasSeenEnvelope(state: LedgerTopicState, digest: string): boolean {
  return Object.hasOwn(state.seenEnvelopes, digest) || Object.hasOwn(state.appliedEnvelopes, digest)
}

function applyPostingsToBalances(
  balances: Readonly<Record<string, Readonly<Record<string, string>>>>,
  rawPostings: unknown,
  allowNegativeAccounts: readonly string[],
): { ok: true, postings: LedgerPostingRecord[], balances: Record<string, Record<string, string>>, stateRoot: string } | Refusal {
  if (!Array.isArray(rawPostings) || rawPostings.length === 0 || rawPostings.length > MAX_POSTINGS) {
    return fail('invalid_postings')
  }
  const normalizedPostings: LedgerPostingRecord[] = []
  const assetSums: Record<string, bigint> = Object.create(null)
  const netDeltas: Record<string, Record<string, bigint>> = Object.create(null)

  for (const item of rawPostings) {
    if (!isObject(item)) return fail('invalid_posting')
    const account = item.account
    const asset = item.asset
    const delta = parseMinorUnits(item.delta)
    if (!isNonEmptyString(account, 128) || !isNonEmptyString(asset, 64) || delta === null) {
      return fail('invalid_posting')
    }
    normalizedPostings.push({ account, asset, delta: delta.toString(10) })
    assetSums[asset] = (assetSums[asset] ?? 0n) + delta
    let acctDeltas = netDeltas[account]
    if (!acctDeltas) {
      acctDeltas = Object.create(null) as Record<string, bigint>
      netDeltas[account] = acctDeltas
    }
    acctDeltas[asset] = (acctDeltas[asset] ?? 0n) + delta
  }

  for (const asset of Object.keys(assetSums).sort(compareUtf16)) {
    const sum = assetSums[asset] ?? 0n
    if (sum !== 0n) {
      return fail('unbalanced', `${asset}:${sum.toString(10)}`)
    }
  }

  const allowNegative = new Set<string>(allowNegativeAccounts)
  const allAccounts = uniqueSorted([...Object.keys(balances), ...Object.keys(netDeltas)])
  const nextBalances: Record<string, Record<string, string>> = {}

  for (const account of allAccounts) {
    const prevAcct = Object.hasOwn(balances, account) ? balances[account] : undefined
    const acctDeltas = netDeltas[account]
    if (!acctDeltas) {
      if (prevAcct !== undefined) nextBalances[account] = normalizeAccountMap(prevAcct)
      continue
    }
    const merged: Record<string, string> = prevAcct ? { ...prevAcct } : {}
    for (const asset of Object.keys(acctDeltas).sort(compareUtf16)) {
      const prevStr = Object.hasOwn(merged, asset) ? merged[asset] : '0'
      const prevVal = parseMinorUnits(prevStr ?? '0')
      if (prevVal === null) return fail('corrupt_balance', `${account}:${asset}`)
      const nextVal = prevVal + (acctDeltas[asset] ?? 0n)
      if (nextVal < 0n && !allowNegative.has(account)) {
        return fail('overdraft', `${account}:${asset}`)
      }
      merged[asset] = nextVal.toString(10)
    }
    nextBalances[account] = normalizeAccountMap(merged)
  }

  return {
    ok: true,
    postings: normalizedPostings,
    balances: nextBalances,
    stateRoot: computeStateRoot(nextBalances),
  }
}

function optionalMemo(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string' || raw.length > MAX_MEMO_LEN || raw.includes('\0')) return undefined
  return raw
}

function handleMint(state: LedgerTopicState, args: Record<string, unknown>, tx: LedgerTx, ctx: LedgerContext): StagedOutcome<LedgerTopicState> {
  if (!isAdmin(tx, ctx)) return fail('admin_only')
  const { issuer, recipient, asset } = args
  const amount = parseMinorUnits(args.amount)
  const memo = optionalMemo(args.memo)
  if (!isNonEmptyString(issuer, 128) || !isNonEmptyString(recipient, 128) || !isNonEmptyString(asset, 64) || issuer === recipient) {
    return fail('invalid_mint')
  }
  if (amount === null || amount <= 0n) return fail('invalid_amount')
  if (memo === undefined) return fail('invalid_memo')

  const allowNegativeAccounts = state.allowNegativeAccounts.includes(issuer)
    ? state.allowNegativeAccounts
    : uniqueSorted([...state.allowNegativeAccounts, issuer])

  const applied = applyPostingsToBalances(
    state.balances,
    [
      { account: issuer, asset, delta: (-amount).toString(10) },
      { account: recipient, asset, delta: amount.toString(10) },
    ],
    allowNegativeAccounts,
  )
  if (!applied.ok) return applied

  const seq = state.seq + 1
  const row: LedgerHistoryRow = {
    seq,
    opId: tx.opId,
    factId: factIdOf(tx),
    author: tx.author,
    atMs: tx.authorTimestampMs,
    kind: 'mint',
    postings: applied.postings,
    preStateRoot: state.stateRoot,
    postStateRoot: applied.stateRoot,
    ...(memo !== null ? { memo } : {}),
  }

  return {
    ok: true,
    state: {
      ...state,
      seq,
      stateRoot: applied.stateRoot,
      balances: applied.balances,
      allowNegativeAccounts,
      history: [...state.history, row].slice(-MAX_HISTORY_KEPT),
    },
  }
}

function handlePost(state: LedgerTopicState, args: Record<string, unknown>, tx: LedgerTx): StagedOutcome<LedgerTopicState> {
  const memo = optionalMemo(args.memo)
  if (memo === undefined) return fail('invalid_memo')

  if (args.expectedStateRoot !== undefined && args.expectedStateRoot !== null) {
    if (typeof args.expectedStateRoot !== 'string' || !HEX_64_RE.test(args.expectedStateRoot) || args.expectedStateRoot !== state.stateRoot) {
      return fail('stale_state_root')
    }
  }

  let proofRef: string | null = null
  if (args.proofRef !== undefined && args.proofRef !== null) {
    if (typeof args.proofRef !== 'string' || !CAS_REF_RE.test(args.proofRef)) return fail('invalid_proof_ref')
    proofRef = args.proofRef
  }

  let envelopeDigest: string | null = null
  if (args.envelopeDigest !== undefined && args.envelopeDigest !== null) {
    if (typeof args.envelopeDigest !== 'string' || !HEX_64_RE.test(args.envelopeDigest)) return fail('invalid_envelope_digest')
    if (hasSeenEnvelope(state, args.envelopeDigest)) return fail('duplicate_envelope')
    envelopeDigest = args.envelopeDigest
  }

  const applied = applyPostingsToBalances(state.balances, args.postings, state.allowNegativeAccounts)
  if (!applied.ok) return applied

  const seq = state.seq + 1
  const row: LedgerHistoryRow = {
    seq,
    opId: tx.opId,
    factId: factIdOf(tx),
    author: tx.author,
    atMs: tx.authorTimestampMs,
    kind: 'post',
    postings: applied.postings,
    preStateRoot: state.stateRoot,
    postStateRoot: applied.stateRoot,
    ...(envelopeDigest !== null ? { envelopeDigest } : {}),
    ...(proofRef !== null ? { proofRef } : {}),
    ...(memo !== null ? { memo } : {}),
  }

  const envUpdate = envelopeDigest !== null
    ? recordEnvelope(state, {
      envelopeDigest,
      envelopeRef: proofRef,
      envRoot: null,
      preStateRoot: state.stateRoot,
      postStateRoot: applied.stateRoot,
      resultDigest: null,
      assuranceTier: 'signed',
      axiomsRoot: null,
      seq,
      opId: tx.opId,
      factId: factIdOf(tx),
      author: tx.author,
      atMs: tx.authorTimestampMs,
      memo,
    })
    : {}

  return {
    ok: true,
    state: {
      ...state,
      ...envUpdate,
      seq,
      stateRoot: applied.stateRoot,
      balances: applied.balances,
      history: [...state.history, row].slice(-MAX_HISTORY_KEPT),
    },
  }
}

function handleApplyVerifiableCompute(state: LedgerTopicState, args: Record<string, unknown>, tx: LedgerTx): StagedOutcome<LedgerTopicState> {
  const { envelopeRef, envelopeDigest, envRoot, preStateRoot, postStateRoot, postings, resultDigest } = args
  if (typeof envelopeRef !== 'string' || !CAS_REF_RE.test(envelopeRef)) return fail('invalid_envelope_ref')
  if (typeof envelopeDigest !== 'string' || !HEX_64_RE.test(envelopeDigest)) return fail('invalid_envelope_digest')
  if (typeof envRoot !== 'string' || !CAS_REF_RE.test(envRoot)) return fail('invalid_env_root')
  if (typeof preStateRoot !== 'string' || !HEX_64_RE.test(preStateRoot)) return fail('invalid_pre_state_root')
  if (typeof postStateRoot !== 'string' || !HEX_64_RE.test(postStateRoot)) return fail('invalid_post_state_root')
  if (typeof resultDigest !== 'string' || !HEX_64_RE.test(resultDigest)) return fail('invalid_result_digest')

  const memo = optionalMemo(args.memo)
  if (memo === undefined) return fail('invalid_memo')

  let assuranceTier: LedgerAssuranceTier = 'signed'
  if (args.assuranceTier !== undefined && args.assuranceTier !== null) {
    if (!isAssuranceTier(args.assuranceTier)) return fail('invalid_assurance')
    assuranceTier = args.assuranceTier
  }

  let axiomsRoot: string | null = null
  if (args.axiomsRoot !== undefined && args.axiomsRoot !== null) {
    if (!isAxiomsRoot(args.axiomsRoot)) return fail('invalid_axioms_root')
    axiomsRoot = args.axiomsRoot
  }

  if (args.teeMeasurement !== undefined && args.teeMeasurement !== null) {
    if (!isNonEmptyString(args.teeMeasurement, 256)) return fail('invalid_measurement')
    if (state.quarantinedMeasurements.includes(args.teeMeasurement)) return fail('quarantined_measurement')
  }

  // 1. Replay protection
  if (hasSeenEnvelope(state, envelopeDigest)) return fail('duplicate_envelope')

  // 2. Trusted Verifiable Environment allowlist
  if (state.trustedEnvRoots.length > 0 && !state.trustedEnvRoots.includes(envRoot)) {
    return fail('untrusted_env')
  }

  // 3. Minimum cryptographic assurance tier
  if (ASSURANCE_RANK[assuranceTier] < ASSURANCE_RANK[state.minAssurance]) {
    return fail('insufficient_assurance')
  }

  // 4. Constitutional axioms root binding
  if (state.axiomsRoot !== null) {
    if (state.requireAxiomsMatch && axiomsRoot !== state.axiomsRoot) return fail('stale_axioms')
    if (axiomsRoot !== null && axiomsRoot !== state.axiomsRoot) return fail('stale_axioms')
  }

  // 5. Exact pre-state Merkle root lock
  if (preStateRoot !== state.stateRoot) return fail('stale_state_root')

  // 6. Strict double-entry conservation, non-negativity, and post-state Merkle parity
  const applied = applyPostingsToBalances(state.balances, postings, state.allowNegativeAccounts)
  if (!applied.ok) return applied
  if (applied.stateRoot !== postStateRoot) return fail('post_state_root_mismatch')

  const seq = state.seq + 1
  const envelopeRecord: LedgerAppliedEnvelope = {
    envelopeDigest,
    envelopeRef,
    envRoot,
    preStateRoot,
    postStateRoot,
    resultDigest,
    assuranceTier,
    axiomsRoot,
    seq,
    opId: tx.opId,
    factId: factIdOf(tx),
    author: tx.author,
    atMs: tx.authorTimestampMs,
    memo,
  }
  const envUpdate = recordEnvelope(state, envelopeRecord)

  const row: LedgerHistoryRow = {
    seq,
    opId: tx.opId,
    factId: factIdOf(tx),
    author: tx.author,
    atMs: tx.authorTimestampMs,
    kind: 'applyVerifiableCompute',
    postings: applied.postings,
    preStateRoot,
    postStateRoot,
    envelopeDigest,
    envelopeRef,
    envRoot,
    resultDigest,
    assuranceTier,
    ...(axiomsRoot !== null ? { axiomsRoot } : {}),
    ...(memo !== null ? { memo } : {}),
  }

  return {
    ok: true,
    state: {
      ...state,
      ...envUpdate,
      seq,
      stateRoot: applied.stateRoot,
      balances: applied.balances,
      history: [...state.history, row].slice(-MAX_HISTORY_KEPT),
    },
  }
}

function handleSetGovernance(state: LedgerTopicState, args: Record<string, unknown>, tx: LedgerTx, ctx: LedgerContext): StagedOutcome<LedgerTopicState> {
  if (!isAdmin(tx, ctx)) return fail('admin_only')

  let nextAxiomsRoot = state.axiomsRoot
  if (Object.hasOwn(args, 'axiomsRoot')) {
    if (args.axiomsRoot === null) {
      nextAxiomsRoot = null
    } else if (isAxiomsRoot(args.axiomsRoot)) {
      nextAxiomsRoot = args.axiomsRoot
    } else {
      return fail('invalid_axioms_root')
    }
  }

  let nextRequireAxiomsMatch = state.requireAxiomsMatch
  if (Object.hasOwn(args, 'requireAxiomsMatch')) {
    if (typeof args.requireAxiomsMatch !== 'boolean') return fail('invalid_governance')
    nextRequireAxiomsMatch = args.requireAxiomsMatch
  }

  let nextTrustedEnvRoots = state.trustedEnvRoots
  if (Object.hasOwn(args, 'trustedEnvRoots')) {
    if (!Array.isArray(args.trustedEnvRoots) || args.trustedEnvRoots.length > MAX_GOVERNANCE_LIST ||
        !args.trustedEnvRoots.every(r => typeof r === 'string' && CAS_REF_RE.test(r))) {
      return fail('invalid_env_roots')
    }
    nextTrustedEnvRoots = uniqueSorted(args.trustedEnvRoots as string[])
  }

  let nextMinAssurance = state.minAssurance
  if (Object.hasOwn(args, 'minAssurance')) {
    if (!isAssuranceTier(args.minAssurance)) return fail('invalid_assurance')
    nextMinAssurance = args.minAssurance
  }

  let nextAllowNegative = state.allowNegativeAccounts
  if (Object.hasOwn(args, 'allowNegativeAccounts')) {
    if (!Array.isArray(args.allowNegativeAccounts) || args.allowNegativeAccounts.length > MAX_GOVERNANCE_LIST ||
        !args.allowNegativeAccounts.every(a => isNonEmptyString(a, 128))) {
      return fail('invalid_allow_negative')
    }
    nextAllowNegative = uniqueSorted(args.allowNegativeAccounts as string[])
  }

  let nextQuarantined = state.quarantinedMeasurements
  if (Object.hasOwn(args, 'quarantinedMeasurements')) {
    if (!Array.isArray(args.quarantinedMeasurements) || args.quarantinedMeasurements.length > MAX_GOVERNANCE_LIST ||
        !args.quarantinedMeasurements.every(m => isNonEmptyString(m, 256))) {
      return fail('invalid_quarantine')
    }
    nextQuarantined = uniqueSorted(args.quarantinedMeasurements as string[])
  }
  if (Object.hasOwn(args, 'quarantineMeasurement') && args.quarantineMeasurement !== undefined && args.quarantineMeasurement !== null) {
    if (!isNonEmptyString(args.quarantineMeasurement, 256)) return fail('invalid_quarantine')
    nextQuarantined = uniqueSorted([...nextQuarantined, args.quarantineMeasurement])
  }

  return {
    ok: true,
    state: {
      ...state,
      axiomsRoot: nextAxiomsRoot,
      requireAxiomsMatch: nextRequireAxiomsMatch,
      trustedEnvRoots: nextTrustedEnvRoots,
      minAssurance: nextMinAssurance,
      allowNegativeAccounts: nextAllowNegative,
      quarantinedMeasurements: nextQuarantined,
    },
  }
}

function handleRecordDisputeVerdict(state: LedgerTopicState, args: Record<string, unknown>, tx: LedgerTx, ctx: LedgerContext): StagedOutcome<LedgerTopicState> {
  if (!isAdmin(tx, ctx)) return fail('admin_only')
  const { disputeId, winner, faultyStep, proofKind } = args
  if (!isNonEmptyString(disputeId, 128) || !isNonEmptyString(winner, 128) || !isNonEmptyString(proofKind, 128)) {
    return fail('invalid_dispute')
  }
  if (faultyStep !== null && (typeof faultyStep !== 'number' || !Number.isSafeInteger(faultyStep) || faultyStep < 0)) {
    return fail('invalid_dispute')
  }

  let envelopeDigest: string | null = null
  if (args.envelopeDigest !== undefined && args.envelopeDigest !== null) {
    if (typeof args.envelopeDigest !== 'string' || !HEX_64_RE.test(args.envelopeDigest)) return fail('invalid_envelope_digest')
    envelopeDigest = args.envelopeDigest
  }

  let proofRef: string | null = null
  if (args.proofRef !== undefined && args.proofRef !== null) {
    if (typeof args.proofRef !== 'string' || !CAS_REF_RE.test(args.proofRef)) return fail('invalid_proof_ref')
    proofRef = args.proofRef
  }

  let quarantineMeasurement: string | null = null
  let nextQuarantined = state.quarantinedMeasurements
  if (args.quarantineMeasurement !== undefined && args.quarantineMeasurement !== null) {
    if (!isNonEmptyString(args.quarantineMeasurement, 256)) return fail('invalid_quarantine')
    quarantineMeasurement = args.quarantineMeasurement
    nextQuarantined = uniqueSorted([...nextQuarantined, quarantineMeasurement])
  }

  const record: LedgerDisputeRecord = {
    disputeId,
    envelopeDigest,
    winner,
    faultyStep,
    proofKind,
    proofRef,
    quarantineMeasurement,
    opId: tx.opId,
    factId: factIdOf(tx),
    author: tx.author,
    atMs: tx.authorTimestampMs,
  }

  return {
    ok: true,
    state: {
      ...state,
      quarantinedMeasurements: nextQuarantined,
      disputes: [...state.disputes, record].slice(-MAX_DISPUTES_KEPT),
    },
  }
}

function applyCommand(state: LedgerTopicState, command: string | undefined, args: Record<string, unknown>, tx: LedgerTx, ctx: LedgerContext): StagedOutcome<LedgerTopicState> {
  if (command === 'mint') return handleMint(state, args, tx, ctx)
  if (command === 'post') return handlePost(state, args, tx)
  if (command === 'applyVerifiableCompute') return handleApplyVerifiableCompute(state, args, tx)
  if (command === 'setGovernance') return handleSetGovernance(state, args, tx, ctx)
  if (command === 'recordDisputeVerdict') return handleRecordDisputeVerdict(state, args, tx, ctx)
  return fail('unknown_command')
}

function unwrapCommand(tx: LedgerTx): { command: string | undefined, args: Record<string, unknown> } | null {
  const payload = tx.payload
  if (!isObject(payload)) return null
  if (typeof payload.command === 'string' && isObject(payload.arguments) && Object.keys(payload).length === 2) {
    return { command: payload.command, args: payload.arguments }
  }
  if (typeof payload.action === 'string' && payload.action.length > 0) {
    const { action, ...rest } = payload
    return { command: action, args: rest }
  }
  const intent = typeof tx.intent === 'string' && tx.intent.length > 0 ? tx.intent : undefined
  return { command: intent, args: payload }
}

function unwrapQuery(req: unknown): { query: string, args: Record<string, unknown> } | null {
  if (req === null || req === undefined) return { query: 'state', args: {} }
  if (!isObject(req)) return null
  const query = typeof req.query === 'string' ? req.query : 'state'
  if (isObject(req.arguments)) return { query, args: req.arguments }
  return { query, args: req }
}

const anyObj = { type: 'object', properties: {}, additionalProperties: true }

export default {
  reduce(state: LedgerTopicState | null | undefined, tx: LedgerTx, ctx: LedgerContext): StagedOutcome<LedgerTopicState> {
    const cur = normalizeState(state)
    const unwrapped = unwrapCommand(tx)
    if (unwrapped === null) return fail('invalid_input')
    const { command, args } = unwrapped
    if (command === 'applyFrom') {
      if (!Array.isArray(args.commands)) return fail('invalid_staged_write')
      return applySent(cur, { payload: args }, (next, stagedCommand, stagedArgs) => {
        if (!STAGED_COMMANDS.has(stagedCommand) || !isObject(stagedArgs)) return fail('invalid_staged_write')
        return applyCommand(next, stagedCommand, stagedArgs, tx, ctx)
      })
    }
    return applyCommand(cur, command, args, tx, ctx)
  },

  query(state: LedgerTopicState | null | undefined, req: unknown): unknown {
    const cur = normalizeState(state)
    const unwrapped = unwrapQuery(req)
    if (unwrapped === null) return null
    const { query, args } = unwrapped

    if (query === 'state') return cur
    if (query === 'stateRoot') return { stateRoot: cur.stateRoot, seq: cur.seq }
    if (query === 'balances') return { balances: cur.balances, stateRoot: cur.stateRoot, seq: cur.seq }
    if (query === 'balance') {
      if (typeof args.account !== 'string' || !args.account) return typeof args.asset === 'string' ? '0' : {}
      const acct = Object.hasOwn(cur.balances, args.account) ? cur.balances[args.account] : undefined
      if (typeof args.asset === 'string' && args.asset.length > 0) {
        return acct && Object.hasOwn(acct, args.asset) ? (acct[args.asset] ?? '0') : '0'
      }
      return acct ? { ...acct } : {}
    }
    if (query === 'envelope') {
      if (typeof args.envelopeDigest !== 'string' || !HEX_64_RE.test(args.envelopeDigest)) return null
      return Object.hasOwn(cur.appliedEnvelopes, args.envelopeDigest) ? (cur.appliedEnvelopes[args.envelopeDigest] ?? null) : null
    }
    if (query === 'history') {
      const limit = typeof args.limit === 'number' && Number.isSafeInteger(args.limit)
        ? Math.min(MAX_HISTORY_KEPT, Math.max(1, args.limit))
        : MAX_HISTORY_KEPT
      return cur.history.slice(-limit)
    }
    if (query === 'governance') {
      const gov: LedgerGovernanceView = {
        axiomsRoot: cur.axiomsRoot,
        requireAxiomsMatch: cur.requireAxiomsMatch,
        trustedEnvRoots: cur.trustedEnvRoots,
        minAssurance: cur.minAssurance,
        allowNegativeAccounts: cur.allowNegativeAccounts,
        quarantinedMeasurements: cur.quarantinedMeasurements,
      }
      return gov
    }
    if (query === 'describe') {
      return {
        format: TOOL_CONTRACT_FORMAT,
        kind: 'verifiable-ledger',
        ledgerFormat: LEDGER_TOPIC_FORMAT,
        seq: cur.seq,
        stateRoot: cur.stateRoot,
        minAssurance: cur.minAssurance,
        trustedEnvRoots: cur.trustedEnvRoots,
        axiomsRoot: cur.axiomsRoot,
        requireAxiomsMatch: cur.requireAxiomsMatch,
        capabilities: [
          'double-entry',
          'merkle-state-root',
          'verifiable-compute',
          'replay-protection',
          'governance',
          'dispute-verdicts',
          'atomic-os-interop',
        ],
        commands: {
          mint: { description: 'Admin-only balanced mint from an issuer counter-account to a recipient' },
          post: { description: 'Record a balanced integer minor-unit double-entry posting with optional expectedStateRoot and replay protection' },
          applyVerifiableCompute: { description: 'Atomically apply a verifiable Wasm compute envelope enforcing envRoot, assuranceTier, axiomsRoot, preStateRoot, conservation, and postStateRoot parity' },
          setGovernance: { description: 'Admin-only update of trustedEnvRoots, axiomsRoot, requireAxiomsMatch, minAssurance, allowNegativeAccounts, and quarantinedMeasurements' },
          recordDisputeVerdict: { description: 'Admin-only record of an O(log N) bisection dispute verdict and optional TEE measurement quarantine' },
        },
        queries: {
          state: { description: 'Read full canonical ledger state' },
          stateRoot: { description: 'Read canonical Merkle stateRoot and sequence number' },
          balance: { description: 'Read one account balance (or all asset balances for an account)' },
          balances: { description: 'Read all account balances with stateRoot and sequence number' },
          envelope: { description: 'Read a recorded verifiable compute envelope receipt by envelopeDigest' },
          history: { description: 'Read recent ledger history rows (up to 128)' },
          governance: { description: 'Read live governance configuration' },
          describe: { description: 'Unified chronolog-tool/v1 descriptor' },
        },
        supportsBranchPreview: true,
      }
    }
    return cur
  },

  describe() {
    return {
      commands: [
        { name: 'mint', description: 'Admin-only balanced mint from issuer to recipient', input: anyObj },
        { name: 'post', description: 'Record a balanced double-entry posting', input: anyObj },
        { name: 'applyVerifiableCompute', description: 'Apply a verifiable Wasm compute envelope atomically', input: anyObj },
        { name: 'setGovernance', description: 'Admin-only governance update', input: anyObj },
        { name: 'recordDisputeVerdict', description: 'Admin-only dispute verdict recording', input: anyObj },
        { name: 'applyFrom', description: 'Apply staged postings from an OS or process-tree topic (fold only)', input: anyObj },
      ],
      queries: [
        { name: 'state', description: 'Read full ledger state', input: anyObj },
        { name: 'stateRoot', description: 'Read canonical Merkle stateRoot and seq', input: anyObj },
        { name: 'balance', description: 'Read balance(s) for an account', input: anyObj },
        { name: 'balances', description: 'Read all balances with stateRoot and seq', input: anyObj },
        { name: 'envelope', description: 'Read applied envelope receipt by envelopeDigest', input: anyObj },
        { name: 'history', description: 'Read recent ledger history rows', input: anyObj },
        { name: 'governance', description: 'Read live governance policy', input: anyObj },
        { name: 'describe', description: 'Unified chronolog-tool/v1 descriptor', input: anyObj },
      ],
    }
  },
}
