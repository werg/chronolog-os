// SPDX-License-Identifier: MIT
// Browser-safe direct-execution verifiable lane for `wasi-proc-v3` programs.
// Admits a program under a verifiable profile, runs it directly via `executeWasiProcV3`
// (bypassing `chronolog-shell.wasm`), computes 4 KiB sparse binary SHA-256 Merkle RAM roots,
// and emits authenticated, Merkle-committed read/write transcripts and execution receipts.

import {
  casRef,
  executeWasiProcV3,
  putBlobDag,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
  type CasPartition,
  type ContentAddressedStore,
  type JsonValue,
} from '@chronolog/peer-session/kernel'
import { bytesToBase64 } from './base64.ts'
import { canonicalJson, sha256Hex } from './internal/util.ts'
import {
  admitVerifiableProgram,
  VERIFIABLE_DEFAULT_MAX_MEMORY_BYTES,
  VERIFIABLE_MAX_OUTPUT_BYTES,
  type VerifiableAdmissionReport,
  type VerifiableAdmitProfile,
  type VerifiableProver,
} from './wasm-admit.ts'

export const VERIFIABLE_TRANSCRIPT_FORMAT = 'chronolog-verifiable-transcript/v1' as const
export const VERIFIABLE_RECEIPT_FORMAT = 'chronolog-verifiable-receipt/v1' as const
export const MERKLE_PAGE_BYTES = 4096
export const DEFAULT_VERIFIABLE_MAX_FUEL = 500_000_000
export const DEFAULT_SALT_HEX = '00'.repeat(32)

// Exact domain separators and empty-page digest matching Chronolog's `computeMerkleRamRoot4KiB`.
const QUANTUM_PAGE_DOMAIN = 'chronolog-wasi-quantum-page/v1'
const QUANTUM_NODE_DOMAIN = 'chronolog-wasi-quantum-node/v1'
const QUANTUM_EMPTY_PAGE_HASH = new Uint8Array([
  23, 249, 239, 241, 184, 196, 155, 176,
  84, 233, 119, 165, 60, 220, 232, 71,
  18, 84, 40, 230, 141, 130, 85, 5,
  117, 79, 77, 91, 141, 42, 218, 67,
])

const TRANSCRIPT_LEAF_DOMAIN = 'chronolog-verifiable-leaf/v1'
const TRANSCRIPT_NODE_DOMAIN = 'chronolog-verifiable-node/v1'
const TRANSCRIPT_EMPTY_TREE_DOMAIN = 'chronolog-verifiable-empty-tree/v1'
const TRANSCRIPT_PRE_STATE_DOMAIN = 'chronolog-verifiable-pre-state/v1'
const TRANSCRIPT_INPUT_DOMAIN = 'chronolog-verifiable-input/v1'
const TRANSCRIPT_OUTPUT_DOMAIN = 'chronolog-verifiable-output/v1'
const TRANSCRIPT_DIGEST_DOMAIN = 'chronolog-verifiable-transcript-digest/v1'

const HEX64_RE = /^[0-9a-f]{64}$/u
const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u

const textEncoder = new TextEncoder()

export type VerifiableReads = Awaited<ReturnType<typeof executeWasiProcV3>>['reads']

export interface StagedDriveCommand {
  readonly command: string
  readonly arguments: Readonly<Record<string, JsonValue>>
}

export interface StagedTopicWrite {
  readonly command: string
  readonly arguments: JsonValue
}

export interface VerifiableStagedWrites {
  readonly commands: readonly StagedDriveCommand[]
  readonly writes: Readonly<Record<string, readonly StagedTopicWrite[]>>
}

export interface TranscriptLeaf {
  readonly key: string
  readonly value: JsonValue
  readonly leafHash: string
}

export interface MerkleProofStep {
  readonly position: 'left' | 'right'
  readonly hash: string
}

export interface MerkleInclusionProof {
  readonly key: string
  readonly leafHash: string
  readonly index: number
  readonly leafCount: number
  readonly saltHex: string
  readonly siblings: readonly MerkleProofStep[]
}

export interface VerifiableTranscriptInputs {
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
  readonly stdinSha256: string
  readonly timeMs: number
  readonly intentId: string
}

export interface VerifiableTranscriptOutput {
  readonly exitCode: number | null
  readonly signal?: number
  readonly rejected?: string
  readonly stdout: string
  readonly stderr: string
  readonly stdoutRef?: string
  readonly stderrRef?: string
  readonly stdoutSha256: string
  readonly stderrSha256: string
}

export interface VerifiableTranscript {
  readonly format: typeof VERIFIABLE_TRANSCRIPT_FORMAT
  readonly moduleRef: string
  readonly envRoot: string | null
  readonly saltHex: string
  readonly inputs: VerifiableTranscriptInputs
  readonly reads: VerifiableReads
  readonly readLeaves: readonly TranscriptLeaf[]
  readonly stagedWrites: VerifiableStagedWrites
  readonly writeLeaves: readonly TranscriptLeaf[]
  readonly output: VerifiableTranscriptOutput
  readonly readsMerkleRoot: string
  readonly postStateMerkleRoot: string
  readonly preStateDigest: string
  readonly inputDigest: string
  readonly outputDigest: string
  readonly transcriptDigest: string
}

export interface BuildVerifiableTranscriptOptions {
  readonly moduleRef: string
  readonly envRoot?: string | null
  readonly saltHex?: string
  readonly inputs: VerifiableTranscriptInputs
  readonly reads: VerifiableReads
  readonly stagedWrites: VerifiableStagedWrites
  readonly output: {
    readonly exitCode: number | null
    readonly signal?: number
    readonly rejected?: string
    readonly stdout: string
    readonly stderr: string
    readonly stdoutRef?: string
    readonly stderrRef?: string
  }
}

export interface VerifyVerifiableTranscriptOptions {
  readonly expectModuleRef?: string
  readonly expectReadsRoot?: string
  readonly expectOutputDigest?: string
  readonly expectPostStateRoot?: string
  readonly expectInputDigest?: string
  readonly expectPreStateDigest?: string
}

export interface VerifiableTranscriptVerification {
  readonly valid: boolean
  readonly errors: readonly string[]
  readonly transcriptDigest: string | null
  readonly readsMerkleRoot: string | null
  readonly postStateMerkleRoot: string | null
  readonly preStateDigest: string | null
  readonly inputDigest: string | null
  readonly outputDigest: string | null
}

export interface VerifiableRunOutput {
  readonly exitCode: number | null
  readonly signal?: number
  readonly rejected?: string
  readonly stdout: string
  readonly stderr: string
  readonly stdoutRef?: string
  readonly stderrRef?: string
  readonly cwd?: string
  readonly commands: readonly StagedDriveCommand[]
  readonly writes: Readonly<Record<string, readonly StagedTopicWrite[]>>
  readonly usage: JsonValue
}

export interface VerifiableExecutionStatement {
  readonly moduleRef: string
  readonly envRoot: string | null
  readonly preStateDigest: string
  readonly inputDigest: string
  readonly readsMerkleRoot: string
  readonly postStateMerkleRoot: string
  readonly outputDigest: string
  readonly transcriptDigest: string
  readonly exitCode: number | null
  readonly fuelUsed: number
  readonly maxFuel: number
  readonly maxMemoryBytes: number
  readonly profile: VerifiableAdmitProfile
  readonly provableBy: readonly VerifiableProver[]
}

export interface VerifiableExecutionReceipt {
  readonly format: typeof VERIFIABLE_RECEIPT_FORMAT
  readonly assuranceTier: 'executed'
  readonly moduleRef: string
  readonly envRoot: string | null
  readonly statement: VerifiableExecutionStatement
  readonly transcript: VerifiableTranscript
  readonly output: VerifiableRunOutput
  readonly reads: VerifiableReads
  readonly fuelUsed: number
  readonly provableOutcome: boolean
  readonly nonProvableReasons: readonly string[]
  readonly admissionReport: VerifiableAdmissionReport & {
    readonly loweredSha256: string
    readonly moduleBlobRef: string
  }
}

export interface RunVerifiableProgramOptions {
  readonly cas: ContentAddressedStore
  readonly wasmBytes: Uint8Array | BufferSource
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly stdin?: Uint8Array | string
  readonly timeMs?: number
  readonly intentId?: string
  readonly maxFuel?: number
  readonly maxMemoryBytes?: number
  readonly profile?: VerifiableAdmitProfile
  readonly saltHex?: string
  readonly context?: JsonValue
  readonly partition?: CasPartition
  readonly envRoot?: string | null
}

function laneError(code: string, message: string, cause?: unknown): Error & { code: string } {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code })
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    if (b !== undefined) out += b.toString(16).padStart(2, '0')
  }
  return out
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  if (!HEX64_RE.test(hex)) {
    throw laneError('VERIFIABLE_HEX_INVALID', `VERIFIABLE_HEX_INVALID: expected 64 lowercase hex characters`)
  }
  const out = new Uint8Array(32)
  for (let i = 0; i < 32; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function assertSaltHex(saltHex: string): string {
  if (!HEX64_RE.test(saltHex)) {
    throw laneError('VERIFIABLE_SALT_INVALID', `VERIFIABLE_SALT_INVALID: saltHex must be 64 lowercase hex characters`)
  }
  return saltHex
}

/**
 * Domain-separated SHA-256 matching Chronolog's `domainHashBytes`:
 * `SHA256(uint32_be(domain.length) || utf8(domain) || 0x00 || ...parts)`.
 */
async function domainHashBytes(domain: string, ...parts: readonly Uint8Array[]): Promise<Uint8Array<ArrayBuffer>> {
  const name = textEncoder.encode(domain)
  let total = 4 + name.length + 1
  for (const part of parts) total += part.byteLength
  const buf = new Uint8Array(total)
  new DataView(buf.buffer).setUint32(0, name.length, false)
  buf.set(name, 4)
  let offset = 4 + name.length + 1
  for (const part of parts) {
    buf.set(part, offset)
    offset += part.byteLength
  }
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', buf))
}

async function domainHashHex(domain: string, ...parts: readonly Uint8Array[]): Promise<string> {
  return bytesToHex(await domainHashBytes(domain, ...parts))
}

function isAllZeroBytes(bytes: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (bytes[i] !== 0) return false
  }
  return true
}

/**
 * Browser-safe WebCrypto implementation of Chronolog's 4 KiB sparse binary SHA-256 Merkle RAM root.
 * Matches `@chronolog/materializer`'s `computeMerkleRamRoot4KiB` byte-for-byte.
 */
export async function computeMerkleRamRoot4KiB(bytes: Uint8Array): Promise<string> {
  const rawPages = Math.max(1, Math.ceil(bytes.length / MERKLE_PAGE_BYTES))
  let treePages = 1
  let height = 0
  while (treePages < rawPages) {
    treePages *= 2
    height++
  }

  let level: [number, Uint8Array][] = []
  for (let pageIdx = 0; pageIdx * MERKLE_PAGE_BYTES < bytes.length; pageIdx++) {
    const start = pageIdx * MERKLE_PAGE_BYTES
    const end = Math.min(start + MERKLE_PAGE_BYTES, bytes.length)
    if (isAllZeroBytes(bytes, start, end)) continue
    let pageBytes: Uint8Array
    if (end - start === MERKLE_PAGE_BYTES) {
      pageBytes = bytes.subarray(start, end)
    } else {
      const padded = new Uint8Array(MERKLE_PAGE_BYTES)
      padded.set(bytes.subarray(start, end))
      pageBytes = padded
    }
    level.push([pageIdx, await domainHashBytes(QUANTUM_PAGE_DOMAIN, pageBytes)])
  }

  let empty: Uint8Array = QUANTUM_EMPTY_PAGE_HASH
  for (let h = 0; h < height; h++) {
    const next: [number, Uint8Array][] = []
    let i = 0
    while (i < level.length) {
      const current = level[i]
      if (current === undefined) break
      const [idx, hash] = current
      const parent = Math.floor(idx / 2)
      if ((idx & 1) === 0) {
        const sibling = level[i + 1]
        let right: Uint8Array
        if (sibling !== undefined && sibling[0] === idx + 1) {
          right = sibling[1]
          i += 2
        } else {
          right = empty
          i += 1
        }
        next.push([parent, await domainHashBytes(QUANTUM_NODE_DOMAIN, hash, right)])
      } else {
        i += 1
        next.push([parent, await domainHashBytes(QUANTUM_NODE_DOMAIN, empty, hash)])
      }
    }
    level = next
    empty = await domainHashBytes(QUANTUM_NODE_DOMAIN, empty, empty)
  }

  const root = level[0]?.[1] ?? empty
  return bytesToHex(root)
}

interface RawLeaf {
  readonly key: string
  readonly value: JsonValue
}

function collectReadLeaves(reads: VerifiableReads): RawLeaf[] {
  const leaves: RawLeaf[] = []
  for (const path of Object.keys(reads.entries).sort(compareCodeUnits)) {
    const digest = reads.entries[path] ?? null
    leaves.push({ key: `entry:${path}`, value: digest })
  }
  for (const path of Object.keys(reads.dirs).sort(compareCodeUnits)) {
    const digest = reads.dirs[path]
    if (digest !== undefined) leaves.push({ key: `dir:${path}`, value: digest })
  }
  for (let i = 0; i < reads.log.length; i++) {
    const item = reads.log[i]
    if (item !== undefined) {
      leaves.push({
        key: `log:${i}:${item.topic}`,
        value: { answer: item.answer, query: item.query, topic: item.topic },
      })
    }
  }
  if (reads.users !== undefined) {
    for (const lookup of Object.keys(reads.users).sort(compareCodeUnits)) {
      const digest = reads.users[lookup]
      if (digest !== undefined) leaves.push({ key: `user:${lookup}`, value: digest })
    }
  }
  leaves.sort((a, b) => compareCodeUnits(a.key, b.key))
  return leaves
}

function collectWriteLeaves(stagedWrites: VerifiableStagedWrites): RawLeaf[] {
  const leaves: RawLeaf[] = []
  for (let i = 0; i < stagedWrites.commands.length; i++) {
    const cmd = stagedWrites.commands[i]
    if (cmd !== undefined) {
      leaves.push({
        key: `drive:${i}:${cmd.command}`,
        value: { arguments: cmd.arguments, command: cmd.command },
      })
    }
  }
  for (const topic of Object.keys(stagedWrites.writes).sort(compareCodeUnits)) {
    const items = stagedWrites.writes[topic]
    if (items === undefined) continue
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (item !== undefined) {
        leaves.push({
          key: canonicalJson(['topic', topic, i, item.command]),
          value: { arguments: item.arguments, command: item.command, topic },
        })
      }
    }
  }
  leaves.sort((a, b) => compareCodeUnits(a.key, b.key))
  return leaves
}

async function hashTranscriptLeaf(
  kind: 'read' | 'write',
  saltHex: string,
  key: string,
  value: JsonValue,
): Promise<Uint8Array<ArrayBuffer>> {
  return domainHashBytes(
    TRANSCRIPT_LEAF_DOMAIN,
    textEncoder.encode(canonicalJson({ key, kind, saltHex, value })),
  )
}

async function emptyTreeHash(kind: 'read' | 'write', saltHex: string): Promise<Uint8Array<ArrayBuffer>> {
  return domainHashBytes(
    TRANSCRIPT_EMPTY_TREE_DOMAIN,
    textEncoder.encode(canonicalJson({ kind, level: 0, saltHex })),
  )
}

interface BuiltMerkleTree {
  readonly root: string
  readonly leaves: readonly TranscriptLeaf[]
  readonly levels: readonly (readonly Uint8Array[])[]
  readonly emptyByHeight: readonly Uint8Array[]
}

async function buildTranscriptMerkleTree(
  kind: 'read' | 'write',
  saltHex: string,
  rawLeaves: readonly RawLeaf[],
): Promise<BuiltMerkleTree> {
  const empty0 = await emptyTreeHash(kind, saltHex)
  if (rawLeaves.length === 0) {
    return {
      root: bytesToHex(empty0),
      leaves: [],
      levels: [],
      emptyByHeight: [empty0],
    }
  }

  const leafHashes: Uint8Array[] = []
  const leaves: TranscriptLeaf[] = []
  for (const item of rawLeaves) {
    const hash = await hashTranscriptLeaf(kind, saltHex, item.key, item.value)
    leafHashes.push(hash)
    leaves.push({ key: item.key, value: item.value, leafHash: bytesToHex(hash) })
  }

  const levels: Uint8Array[][] = [leafHashes]
  const emptyByHeight: Uint8Array[] = [empty0]
  let current = leafHashes
  let empty = empty0

  while (current.length > 1) {
    const next: Uint8Array[] = []
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i]
      if (left === undefined) break
      const right = current[i + 1] ?? empty
      next.push(await domainHashBytes(TRANSCRIPT_NODE_DOMAIN, left, right))
    }
    levels.push(next)
    empty = await domainHashBytes(TRANSCRIPT_NODE_DOMAIN, empty, empty)
    emptyByHeight.push(empty)
    current = next
  }

  const rootBytes = current[0] ?? empty0
  return {
    root: bytesToHex(rootBytes),
    leaves,
    levels,
    emptyByHeight,
  }
}

async function computeTranscriptDigests(params: {
  readonly moduleRef: string
  readonly envRoot: string | null
  readonly saltHex: string
  readonly inputs: VerifiableTranscriptInputs
  readonly readsMerkleRoot: string
  readonly readsPure: boolean
  readonly postStateMerkleRoot: string
  readonly output: {
    readonly exitCode: number | null
    readonly signal?: number
    readonly rejected?: string
    readonly stdoutRef?: string
    readonly stderrRef?: string
    readonly stdoutSha256: string
    readonly stderrSha256: string
  }
}) {
  const preStateDigest = await domainHashHex(
    TRANSCRIPT_PRE_STATE_DOMAIN,
    textEncoder.encode(canonicalJson({
      envRoot: params.envRoot,
      moduleRef: params.moduleRef,
      readsMerkleRoot: params.readsMerkleRoot,
      readsPure: params.readsPure,
      saltHex: params.saltHex,
    })),
  )
  const inputDigest = await domainHashHex(
    TRANSCRIPT_INPUT_DOMAIN,
    textEncoder.encode(canonicalJson({
      args: params.inputs.args,
      cwd: params.inputs.cwd,
      env: params.inputs.env,
      intentId: params.inputs.intentId,
      saltHex: params.saltHex,
      stdinSha256: params.inputs.stdinSha256,
      timeMs: params.inputs.timeMs,
    })),
  )
  const outputDigest = await domainHashHex(
    TRANSCRIPT_OUTPUT_DOMAIN,
    textEncoder.encode(canonicalJson({
      exitCode: params.output.exitCode,
      postStateMerkleRoot: params.postStateMerkleRoot,
      rejected: params.output.rejected ?? null,
      signal: params.output.signal ?? null,
      stderrRef: params.output.stderrRef ?? null,
      stderrSha256: params.output.stderrSha256,
      stdoutRef: params.output.stdoutRef ?? null,
      stdoutSha256: params.output.stdoutSha256,
    })),
  )
  const transcriptDigest = await domainHashHex(
    TRANSCRIPT_DIGEST_DOMAIN,
    textEncoder.encode(canonicalJson({
      format: VERIFIABLE_TRANSCRIPT_FORMAT,
      inputDigest,
      moduleRef: params.moduleRef,
      outputDigest,
      postStateMerkleRoot: params.postStateMerkleRoot,
      preStateDigest,
      readsMerkleRoot: params.readsMerkleRoot,
      readsPure: params.readsPure,
      saltHex: params.saltHex,
    })),
  )
  return { preStateDigest, inputDigest, outputDigest, transcriptDigest }
}

/**
 * Build a canonical, Merkle-authenticated read/write transcript with domain-separated digests.
 */
export async function buildVerifiableTranscript(
  options: BuildVerifiableTranscriptOptions,
): Promise<VerifiableTranscript> {
  const saltHex = assertSaltHex(options.saltHex ?? DEFAULT_SALT_HEX)
  if (!CAS_REF_RE.test(options.moduleRef)) {
    throw laneError('VERIFIABLE_MODULE_REF_INVALID', `VERIFIABLE_MODULE_REF_INVALID: invalid moduleRef "${options.moduleRef}"`)
  }
  const envRoot = options.envRoot ?? null
  if (envRoot !== null && (typeof envRoot !== 'string' || !CAS_REF_RE.test(envRoot))) {
    throw laneError('VERIFIABLE_ENV_ROOT_INVALID', `VERIFIABLE_ENV_ROOT_INVALID: invalid envRoot "${String(envRoot)}"`)
  }
  if (!Number.isSafeInteger(options.inputs.timeMs)) {
    throw laneError('VERIFIABLE_TIME_INVALID', `VERIFIABLE_TIME_INVALID: timeMs (${String(options.inputs.timeMs)}) must be a safe integer`)
  }
  if (typeof options.reads?.pure !== 'boolean') {
    throw laneError('VERIFIABLE_READS_INVALID', 'VERIFIABLE_READS_INVALID: reads.pure must be a boolean')
  }

  const readTree = await buildTranscriptMerkleTree('read', saltHex, collectReadLeaves(options.reads))
  const writeTree = await buildTranscriptMerkleTree('write', saltHex, collectWriteLeaves(options.stagedWrites))

  const stdoutSha256 = await sha256Hex(options.output.stdout)
  const stderrSha256 = await sha256Hex(options.output.stderr)
  const output: VerifiableTranscriptOutput = {
    exitCode: options.output.exitCode,
    ...(options.output.signal === undefined ? {} : { signal: options.output.signal }),
    ...(options.output.rejected === undefined ? {} : { rejected: options.output.rejected }),
    stdout: options.output.stdout,
    stderr: options.output.stderr,
    ...(options.output.stdoutRef === undefined ? {} : { stdoutRef: options.output.stdoutRef }),
    ...(options.output.stderrRef === undefined ? {} : { stderrRef: options.output.stderrRef }),
    stdoutSha256,
    stderrSha256,
  }

  const digests = await computeTranscriptDigests({
    moduleRef: options.moduleRef,
    envRoot,
    saltHex,
    inputs: options.inputs,
    readsMerkleRoot: readTree.root,
    readsPure: options.reads.pure,
    postStateMerkleRoot: writeTree.root,
    output,
  })

  return {
    format: VERIFIABLE_TRANSCRIPT_FORMAT,
    moduleRef: options.moduleRef,
    envRoot,
    saltHex,
    inputs: options.inputs,
    reads: options.reads,
    readLeaves: readTree.leaves,
    stagedWrites: options.stagedWrites,
    writeLeaves: writeTree.leaves,
    output,
    readsMerkleRoot: readTree.root,
    postStateMerkleRoot: writeTree.root,
    ...digests,
  }
}

/**
 * Generate a Merkle inclusion proof for a single observed read key (e.g. `'entry:/'`, `'dir:/mnt'`,
 * `'log:0:topic'`, `'user:root'`) in `transcript`. Returns `null` if `key` is not in the transcript.
 */
export async function getReadInclusionProof(
  transcript: VerifiableTranscript,
  key: string,
): Promise<MerkleInclusionProof | null> {
  const saltHex = assertSaltHex(transcript.saltHex)
  const rawLeaves = collectReadLeaves(transcript.reads)
  const index = rawLeaves.findIndex(leaf => leaf.key === key)
  if (index === -1) return null

  const tree = await buildTranscriptMerkleTree('read', saltHex, rawLeaves)
  const leaf = tree.leaves[index]
  if (leaf === undefined) return null

  const siblings: MerkleProofStep[] = []
  let idx = index
  for (let h = 0; h < tree.levels.length - 1; h++) {
    const level = tree.levels[h]
    const empty = tree.emptyByHeight[h]
    if (level === undefined || empty === undefined) break
    const isRight = (idx & 1) === 1
    const siblingIdx = isRight ? idx - 1 : idx + 1
    const siblingBytes = level[siblingIdx] ?? empty
    siblings.push({
      position: isRight ? 'left' : 'right',
      hash: bytesToHex(siblingBytes),
    })
    idx = Math.floor(idx / 2)
  }

  return {
    key: leaf.key,
    leafHash: leaf.leafHash,
    index,
    leafCount: tree.leaves.length,
    saltHex,
    siblings,
  }
}

/**
 * Verify a Merkle inclusion proof for `(key, value)` against `root`.
 */
export async function verifyReadInclusionProof(
  root: string,
  key: string,
  value: JsonValue,
  proof: MerkleInclusionProof,
): Promise<boolean> {
  if (!isRecord(proof)) return false
  if (
    typeof root !== 'string' || !HEX64_RE.test(root) ||
    typeof key !== 'string' ||
    typeof proof.saltHex !== 'string' || !HEX64_RE.test(proof.saltHex) ||
    typeof proof.leafHash !== 'string' || !HEX64_RE.test(proof.leafHash)
  ) {
    return false
  }
  if (proof.key !== key) return false
  if (!Array.isArray(proof.siblings)) return false
  if (typeof proof.leafCount !== 'number' || !Number.isSafeInteger(proof.leafCount) || proof.leafCount < 1) {
    return false
  }
  if (typeof proof.index !== 'number' || !Number.isSafeInteger(proof.index) || proof.index < 0 || proof.index >= proof.leafCount) {
    return false
  }
  const expectedDepth = proof.leafCount === 1 ? 0 : Math.ceil(Math.log2(proof.leafCount))
  if (proof.siblings.length !== expectedDepth) return false

  let current = await hashTranscriptLeaf('read', proof.saltHex, key, value)
  if (bytesToHex(current) !== proof.leafHash) return false

  let idx = proof.index
  for (const step of proof.siblings) {
    if (!isRecord(step) || typeof step.hash !== 'string' || !HEX64_RE.test(step.hash)) return false
    const expectedPosition = (idx & 1) === 1 ? 'left' : 'right'
    if (step.position !== expectedPosition) return false
    const sibling = hexToBytes(step.hash)
    if (step.position === 'left') {
      current = await domainHashBytes(TRANSCRIPT_NODE_DOMAIN, sibling, current)
    } else {
      current = await domainHashBytes(TRANSCRIPT_NODE_DOMAIN, current, sibling)
    }
    idx = Math.floor(idx / 2)
  }

  return bytesToHex(current) === root
}

/**
 * Recompute and validate every Merkle root, leaf hash, and domain-separated digest in `transcript`,
 * plus any caller-supplied expectations (`expectModuleRef`, `expectReadsRoot`, `expectOutputDigest`, etc.).
 */
export async function verifyVerifiableTranscript(
  transcript: VerifiableTranscript,
  options: VerifyVerifiableTranscriptOptions = {},
): Promise<VerifiableTranscriptVerification> {
  const failEarly = (errs: readonly string[]): VerifiableTranscriptVerification => ({
    valid: false,
    errors: errs,
    transcriptDigest: null,
    readsMerkleRoot: null,
    postStateMerkleRoot: null,
    preStateDigest: null,
    inputDigest: null,
    outputDigest: null,
  })

  if (!isRecord(transcript)) {
    return failEarly(['VERIFIABLE_TRANSCRIPT_INVALID_SHAPE'])
  }

  const errors: string[] = []
  if (transcript.format !== VERIFIABLE_TRANSCRIPT_FORMAT) {
    errors.push('VERIFIABLE_TRANSCRIPT_FORMAT_INVALID')
  }
  if (typeof transcript.moduleRef !== 'string' || !CAS_REF_RE.test(transcript.moduleRef)) {
    errors.push('VERIFIABLE_TRANSCRIPT_MODULE_REF_INVALID')
  }
  if (transcript.envRoot !== null && (typeof transcript.envRoot !== 'string' || !CAS_REF_RE.test(transcript.envRoot))) {
    errors.push('VERIFIABLE_TRANSCRIPT_ENV_ROOT_INVALID')
  }
  if (typeof transcript.saltHex !== 'string' || !HEX64_RE.test(transcript.saltHex)) {
    errors.push('VERIFIABLE_TRANSCRIPT_SALT_INVALID')
    return failEarly(errors)
  }

  // Structural shape validation so malformed/null/non-array fields never throw TypeError.
  const rawInputs = transcript.inputs as unknown
  const inputsValid = isRecord(rawInputs) &&
    Array.isArray(rawInputs.args) && rawInputs.args.every(a => typeof a === 'string') &&
    isRecord(rawInputs.env) && Object.values(rawInputs.env).every(v => typeof v === 'string') &&
    typeof rawInputs.cwd === 'string' &&
    typeof rawInputs.stdinSha256 === 'string' && HEX64_RE.test(rawInputs.stdinSha256) &&
    typeof rawInputs.timeMs === 'number' && Number.isSafeInteger(rawInputs.timeMs) &&
    typeof rawInputs.intentId === 'string'
  if (!inputsValid) {
    errors.push('VERIFIABLE_TRANSCRIPT_INPUTS_INVALID')
  }

  const rawReads = transcript.reads as unknown
  const readsValid = isRecord(rawReads) &&
    isRecord(rawReads.entries) &&
    isRecord(rawReads.dirs) &&
    Array.isArray(rawReads.log) && rawReads.log.every(item => isRecord(item) && typeof item.topic === 'string') &&
    typeof rawReads.pure === 'boolean' &&
    (rawReads.users === undefined || isRecord(rawReads.users))
  if (!readsValid) {
    errors.push('VERIFIABLE_TRANSCRIPT_READS_INVALID')
  }

  const rawStagedWrites = transcript.stagedWrites as unknown
  const stagedWritesValid = isRecord(rawStagedWrites) &&
    Array.isArray(rawStagedWrites.commands) &&
    rawStagedWrites.commands.every(cmd => isRecord(cmd) && typeof cmd.command === 'string' && isRecord(cmd.arguments)) &&
    isRecord(rawStagedWrites.writes) &&
    Object.values(rawStagedWrites.writes).every(
      items => Array.isArray(items) && items.every(item => isRecord(item) && typeof item.command === 'string'),
    )
  if (!stagedWritesValid) {
    errors.push('VERIFIABLE_TRANSCRIPT_STAGED_WRITES_INVALID')
  }

  const readLeavesValid = Array.isArray(transcript.readLeaves) &&
    transcript.readLeaves.every(l => isRecord(l) && typeof l.key === 'string' && typeof l.leafHash === 'string')
  if (!readLeavesValid) {
    errors.push('VERIFIABLE_TRANSCRIPT_READ_LEAVES_INVALID')
  }

  const writeLeavesValid = Array.isArray(transcript.writeLeaves) &&
    transcript.writeLeaves.every(l => isRecord(l) && typeof l.key === 'string' && typeof l.leafHash === 'string')
  if (!writeLeavesValid) {
    errors.push('VERIFIABLE_TRANSCRIPT_WRITE_LEAVES_INVALID')
  }

  const rawOutput = transcript.output as unknown
  const outputValid = isRecord(rawOutput) &&
    (rawOutput.exitCode === null || (typeof rawOutput.exitCode === 'number' && Number.isSafeInteger(rawOutput.exitCode))) &&
    (rawOutput.signal === undefined || typeof rawOutput.signal === 'number') &&
    (rawOutput.rejected === undefined || typeof rawOutput.rejected === 'string') &&
    typeof rawOutput.stdout === 'string' &&
    typeof rawOutput.stderr === 'string' &&
    (rawOutput.stdoutRef === undefined || typeof rawOutput.stdoutRef === 'string') &&
    (rawOutput.stderrRef === undefined || typeof rawOutput.stderrRef === 'string') &&
    typeof rawOutput.stdoutSha256 === 'string' &&
    typeof rawOutput.stderrSha256 === 'string'
  if (!outputValid) {
    errors.push('VERIFIABLE_TRANSCRIPT_OUTPUT_INVALID')
  }

  if (!inputsValid || !readsValid || !stagedWritesValid || !readLeavesValid || !writeLeavesValid || !outputValid) {
    return failEarly(errors)
  }

  const readTree = await buildTranscriptMerkleTree('read', transcript.saltHex, collectReadLeaves(transcript.reads))
  if (readTree.root !== transcript.readsMerkleRoot) {
    errors.push('VERIFIABLE_TRANSCRIPT_READS_ROOT_MISMATCH')
  }
  if (readTree.leaves.length !== transcript.readLeaves.length) {
    errors.push('VERIFIABLE_TRANSCRIPT_READ_LEAVES_COUNT_MISMATCH')
  } else {
    for (let i = 0; i < readTree.leaves.length; i++) {
      const expected = readTree.leaves[i]
      const actual = transcript.readLeaves[i]
      if (
        expected === undefined ||
        actual === undefined ||
        expected.key !== actual.key ||
        expected.leafHash !== actual.leafHash ||
        canonicalJson(expected.value) !== canonicalJson(actual.value)
      ) {
        errors.push(`VERIFIABLE_TRANSCRIPT_READ_LEAF_MISMATCH:${i}`)
        break
      }
    }
  }

  const writeTree = await buildTranscriptMerkleTree('write', transcript.saltHex, collectWriteLeaves(transcript.stagedWrites))
  if (writeTree.root !== transcript.postStateMerkleRoot) {
    errors.push('VERIFIABLE_TRANSCRIPT_POST_STATE_ROOT_MISMATCH')
  }
  if (writeTree.leaves.length !== transcript.writeLeaves.length) {
    errors.push('VERIFIABLE_TRANSCRIPT_WRITE_LEAVES_COUNT_MISMATCH')
  } else {
    for (let i = 0; i < writeTree.leaves.length; i++) {
      const expected = writeTree.leaves[i]
      const actual = transcript.writeLeaves[i]
      if (
        expected === undefined ||
        actual === undefined ||
        expected.key !== actual.key ||
        expected.leafHash !== actual.leafHash ||
        canonicalJson(expected.value) !== canonicalJson(actual.value)
      ) {
        errors.push(`VERIFIABLE_TRANSCRIPT_WRITE_LEAF_MISMATCH:${i}`)
        break
      }
    }
  }

  const stdoutSha256 = await sha256Hex(transcript.output.stdout)
  const stderrSha256 = await sha256Hex(transcript.output.stderr)
  if (stdoutSha256 !== transcript.output.stdoutSha256) {
    errors.push('VERIFIABLE_TRANSCRIPT_STDOUT_HASH_MISMATCH')
  }
  if (stderrSha256 !== transcript.output.stderrSha256) {
    errors.push('VERIFIABLE_TRANSCRIPT_STDERR_HASH_MISMATCH')
  }

  const digests = await computeTranscriptDigests({
    moduleRef: transcript.moduleRef,
    envRoot: transcript.envRoot,
    saltHex: transcript.saltHex,
    inputs: transcript.inputs,
    readsMerkleRoot: readTree.root,
    readsPure: transcript.reads.pure,
    postStateMerkleRoot: writeTree.root,
    output: {
      exitCode: transcript.output.exitCode,
      ...(transcript.output.signal === undefined ? {} : { signal: transcript.output.signal }),
      ...(transcript.output.rejected === undefined ? {} : { rejected: transcript.output.rejected }),
      ...(transcript.output.stdoutRef === undefined ? {} : { stdoutRef: transcript.output.stdoutRef }),
      ...(transcript.output.stderrRef === undefined ? {} : { stderrRef: transcript.output.stderrRef }),
      stdoutSha256,
      stderrSha256,
    },
  })

  if (digests.preStateDigest !== transcript.preStateDigest) {
    errors.push('VERIFIABLE_TRANSCRIPT_PRE_STATE_DIGEST_MISMATCH')
  }
  if (digests.inputDigest !== transcript.inputDigest) {
    errors.push('VERIFIABLE_TRANSCRIPT_INPUT_DIGEST_MISMATCH')
  }
  if (digests.outputDigest !== transcript.outputDigest) {
    errors.push('VERIFIABLE_TRANSCRIPT_OUTPUT_DIGEST_MISMATCH')
  }
  if (digests.transcriptDigest !== transcript.transcriptDigest) {
    errors.push('VERIFIABLE_TRANSCRIPT_DIGEST_MISMATCH')
  }

  if (options.expectModuleRef !== undefined && transcript.moduleRef !== options.expectModuleRef) {
    errors.push('VERIFIABLE_TRANSCRIPT_EXPECT_MODULE_MISMATCH')
  }
  if (options.expectReadsRoot !== undefined && readTree.root !== options.expectReadsRoot) {
    errors.push('VERIFIABLE_TRANSCRIPT_EXPECT_READS_ROOT_MISMATCH')
  }
  if (options.expectOutputDigest !== undefined && digests.outputDigest !== options.expectOutputDigest) {
    errors.push('VERIFIABLE_TRANSCRIPT_EXPECT_OUTPUT_DIGEST_MISMATCH')
  }
  if (options.expectPostStateRoot !== undefined && writeTree.root !== options.expectPostStateRoot) {
    errors.push('VERIFIABLE_TRANSCRIPT_EXPECT_POST_STATE_ROOT_MISMATCH')
  }
  if (options.expectInputDigest !== undefined && digests.inputDigest !== options.expectInputDigest) {
    errors.push('VERIFIABLE_TRANSCRIPT_EXPECT_INPUT_DIGEST_MISMATCH')
  }
  if (options.expectPreStateDigest !== undefined && digests.preStateDigest !== options.expectPreStateDigest) {
    errors.push('VERIFIABLE_TRANSCRIPT_EXPECT_PRE_STATE_DIGEST_MISMATCH')
  }

  return {
    valid: errors.length === 0,
    errors,
    transcriptDigest: digests.transcriptDigest,
    readsMerkleRoot: readTree.root,
    postStateMerkleRoot: writeTree.root,
    preStateDigest: digests.preStateDigest,
    inputDigest: digests.inputDigest,
    outputDigest: digests.outputDigest,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeRunOutput(raw: JsonValue): VerifiableRunOutput {
  if (!isRecord(raw)) {
    throw laneError('VERIFIABLE_OUTPUT_INVALID', 'VERIFIABLE_OUTPUT_INVALID: expected object output from executeWasiProcV3')
  }
  const exitCode = typeof raw.exitCode === 'number' ? raw.exitCode : null
  const signal = typeof raw.signal === 'number' ? raw.signal : undefined
  const rejected = typeof raw.rejected === 'string' ? raw.rejected : undefined
  const stdout = typeof raw.stdout === 'string' ? raw.stdout : ''
  const stderr = typeof raw.stderr === 'string' ? raw.stderr : ''
  const stdoutRef = typeof raw.stdoutRef === 'string' ? raw.stdoutRef : undefined
  const stderrRef = typeof raw.stderrRef === 'string' ? raw.stderrRef : undefined
  const cwd = typeof raw.cwd === 'string' ? raw.cwd : undefined
  const commands: StagedDriveCommand[] = []
  if (Array.isArray(raw.commands)) {
    for (const item of raw.commands) {
      if (isRecord(item) && typeof item.command === 'string' && isRecord(item.arguments)) {
        commands.push({
          command: item.command,
          arguments: item.arguments as Readonly<Record<string, JsonValue>>,
        })
      }
    }
  }
  const writes: Record<string, readonly StagedTopicWrite[]> = {}
  if (isRecord(raw.writes)) {
    for (const [topic, entries] of Object.entries(raw.writes)) {
      if (!Array.isArray(entries)) continue
      const parsed: StagedTopicWrite[] = []
      for (const entry of entries) {
        if (isRecord(entry) && typeof entry.command === 'string') {
          parsed.push({
            command: entry.command,
            arguments: (entry.arguments as JsonValue | undefined) ?? null,
          })
        }
      }
      Object.defineProperty(writes, topic, {
        value: parsed,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
  }
  const usage = (raw.usage as JsonValue | undefined) ?? null
  return {
    exitCode,
    ...(signal === undefined ? {} : { signal }),
    ...(rejected === undefined ? {} : { rejected }),
    stdout,
    stderr,
    ...(stdoutRef === undefined ? {} : { stdoutRef }),
    ...(stderrRef === undefined ? {} : { stderrRef }),
    ...(cwd === undefined ? {} : { cwd }),
    commands,
    writes,
    usage,
  }
}

function extractWasmOps(usage: JsonValue): number {
  if (isRecord(usage) && typeof usage.wasmOps === 'number' && Number.isFinite(usage.wasmOps)) {
    return usage.wasmOps
  }
  return 0
}

/**
 * Direct verifiable execution lane for `wasi-proc-v3` programs:
 * 1. Admits `wasmBytes` under `'verifiable'` or `'verifiable-sp1'` (enforcing memory export,
 *    compile budget, and provable import rules)
 * 2. Stores the lowered Wasm module in `cas`
 * 3. Runs directly through `executeWasiProcV3` with ZERO `chronolog-shell.wasm` wrapper
 * 4. Enforces verifiable output/write bounds and flags any non-provable outcomes
 * 5. Returns a `chronolog-verifiable-receipt/v1` receipt with an authenticated Merkle transcript
 */
export async function runVerifiableProgram(
  options: RunVerifiableProgramOptions,
): Promise<VerifiableExecutionReceipt> {
  const {
    cas,
    wasmBytes,
    args = [],
    env = {},
    cwd = '/mnt',
    stdin = new Uint8Array(0),
    timeMs = 0,
    intentId = '0'.repeat(64),
    maxFuel = DEFAULT_VERIFIABLE_MAX_FUEL,
    maxMemoryBytes = VERIFIABLE_DEFAULT_MAX_MEMORY_BYTES,
    profile = 'verifiable',
    saltHex: rawSaltHex = DEFAULT_SALT_HEX,
    context = {},
    partition = 'public',
    envRoot = null,
  } = options

  const saltHex = assertSaltHex(rawSaltHex)
  if (!Number.isSafeInteger(maxFuel) || maxFuel <= 0) {
    throw laneError('VERIFIABLE_FUEL_INVALID', `VERIFIABLE_FUEL_INVALID: maxFuel (${maxFuel}) must be a positive safe integer`)
  }
  if (!Number.isSafeInteger(timeMs)) {
    throw laneError('VERIFIABLE_TIME_INVALID', `VERIFIABLE_TIME_INVALID: timeMs (${String(timeMs)}) must be a safe integer`)
  }
  if (envRoot !== null && (typeof envRoot !== 'string' || !CAS_REF_RE.test(envRoot))) {
    throw laneError('VERIFIABLE_ENV_ROOT_INVALID', `VERIFIABLE_ENV_ROOT_INVALID: invalid envRoot "${String(envRoot)}"`)
  }

  // Step 1: Admit & lower under the requested verifiable profile.
  const admitted = await admitVerifiableProgram(wasmBytes, {
    profile,
    limits: { maxMemoryBytes },
    instrument: true,
  })

  // Step 2: Store the lowered module in CAS.
  const stored = await putBlobDag(cas, admitted.lowered, partition)
  const moduleRef = casRef(stored.hash)

  // Step 3: Execute directly via `executeWasiProcV3` (no `chronolog-shell.wasm`).
  const stdinBytes = typeof stdin === 'string' ? textEncoder.encode(stdin) : stdin
  const stdinSha256 = await sha256Hex(stdinBytes)
  const normalizedArgs = [...args]
  const normalizedEnv: Record<string, string> = {}
  for (const k of Object.keys(env).sort(compareCodeUnits)) {
    const v = env[k]
    if (v !== undefined) {
      Object.defineProperty(normalizedEnv, k, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
  }

  let observedFuelRemaining: number | undefined
  const ran = await executeWasiProcV3({
    cas,
    partition,
    context,
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
      profile: WASI_PROC_V3_PROFILE,
      program: moduleRef,
      maxFuel,
      maxMemoryBytes,
    },
    inputs: {
      args: normalizedArgs,
      env: normalizedEnv,
      cwd,
      stdinBase64: bytesToBase64(stdinBytes),
      timeMs,
      intentId,
    },
    observer: {
      fuelRemaining: remaining => {
        observedFuelRemaining = remaining
      },
    },
  })

  // Step 4: Enforce verifiable output/write bounds and flag any non-provable outcome.
  const output = normalizeRunOutput(ran.output)
  const stdoutByteLen = textEncoder.encode(output.stdout).byteLength
  const stderrByteLen = textEncoder.encode(output.stderr).byteLength
  if (
    output.rejected === 'wasi:output_too_large' ||
    stdoutByteLen > VERIFIABLE_MAX_OUTPUT_BYTES ||
    stderrByteLen > VERIFIABLE_MAX_OUTPUT_BYTES
  ) {
    throw laneError(
      'VERIFIABLE_OUTPUT_TOO_LARGE',
      `VERIFIABLE_OUTPUT_TOO_LARGE: output exceeded ${VERIFIABLE_MAX_OUTPUT_BYTES} byte verifiable cap`,
    )
  }

  const nonProvableReasons: string[] = []
  if (output.rejected !== undefined) {
    nonProvableReasons.push(`rejected:${output.rejected}`)
  }
  if (output.stdoutRef !== undefined) {
    nonProvableReasons.push('stdout_offloaded_to_cas')
  }
  if (output.stderrRef !== undefined) {
    nonProvableReasons.push('stderr_offloaded_to_cas')
  }
  for (const cmd of output.commands) {
    if (cmd.command === 'writeFile' && isRecord(cmd.arguments) && typeof cmd.arguments.casRef === 'string') {
      nonProvableReasons.push('drive_write_offloaded_to_cas')
      break
    }
  }

  const fuelUsed = observedFuelRemaining !== undefined
    ? Math.max(0, maxFuel - observedFuelRemaining)
    : extractWasmOps(output.usage)

  // Step 5: Build authenticated Merkle transcript and return the receipt.
  const transcript = await buildVerifiableTranscript({
    moduleRef,
    envRoot,
    saltHex,
    inputs: {
      args: normalizedArgs,
      env: normalizedEnv,
      cwd,
      stdinSha256,
      timeMs,
      intentId,
    },
    reads: ran.reads,
    stagedWrites: {
      commands: output.commands,
      writes: output.writes,
    },
    output: {
      exitCode: output.exitCode,
      ...(output.signal === undefined ? {} : { signal: output.signal }),
      ...(output.rejected === undefined ? {} : { rejected: output.rejected }),
      stdout: output.stdout,
      stderr: output.stderr,
      ...(output.stdoutRef === undefined ? {} : { stdoutRef: output.stdoutRef }),
      ...(output.stderrRef === undefined ? {} : { stderrRef: output.stderrRef }),
    },
  })

  const statement: VerifiableExecutionStatement = {
    moduleRef,
    envRoot,
    preStateDigest: transcript.preStateDigest,
    inputDigest: transcript.inputDigest,
    readsMerkleRoot: transcript.readsMerkleRoot,
    postStateMerkleRoot: transcript.postStateMerkleRoot,
    outputDigest: transcript.outputDigest,
    transcriptDigest: transcript.transcriptDigest,
    exitCode: output.exitCode,
    fuelUsed,
    maxFuel,
    maxMemoryBytes,
    profile,
    provableBy: admitted.verifiableReport.provableBy,
  }

  return {
    format: VERIFIABLE_RECEIPT_FORMAT,
    assuranceTier: 'executed',
    moduleRef,
    envRoot,
    statement,
    transcript,
    output,
    reads: ran.reads,
    fuelUsed,
    provableOutcome: nonProvableReasons.length === 0,
    nonProvableReasons,
    admissionReport: admitted.verifiableReport,
  }
}
