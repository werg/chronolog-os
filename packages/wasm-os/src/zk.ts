// SPDX-License-Identifier: MIT
//! Zero-knowledge process proofs for `wasi-proc-v3` commands (docs/ZK_PROCESSES.md).
//!
//! `proveProcess` is owner-run and off-reducer: it runs the command once with Chronolog's runtime
//! to record the statement and the guest witness (`runWasiProcessForProof`), then drives
//! Chronolog's native RISC Zero prover (`chronolog-wasi-prover`, from `proofs/wasi` of the
//! Chronolog checkout) over that witness. The result is a self-contained
//! `chronolog-wasi-process-proof/v2` bundle: the certificate and its receipt, journal, disclosed
//! output and read set as blobs.
//!
//! SP1 Hypercube helpers (`connectSp1Prover`, `proveProcessSp1`, `proveProcessBatchSp1`,
//! `proveQuantumChainSp1`, `proveCompileSp1`) drive a warm `wasi-sp1-prover serve` worker for
//! single runs, recursive 1..64 N-to-1 batches, multi-quantum continuation chains, and
//! proof-carrying Mode B compilation. On-log VK attestation helpers (`signSp1VkClaim`,
//! `verifySp1VkClaim`, `checkSp1BuildTrust`, `buildSessionDeriveProofConfig`) connect SP1 proofs
//! to `LogSession` derivation adoption.
//!
//! Verification needs no prover. `verifyProcessProof` checks a bundle with Chronolog's pinned
//! verifier (about 100 ms). `verifyProcessProofInProcess` runs the `zk` WASI command, the same
//! bytes the shell's `/pkg/zk` runs, as a `wasi-proc-v3` process whose `chronolog_proc.zk_verify`
//! host call runs the pinned verifier for a fixed charge: about 70 M of the default 500 M fuel.
//!
//! Both take proofs of the guest the pinned Chronolog names, and refuse one by an earlier guest.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  adoptWasiProcessProof,
  compressSp1Receipt,
  computeMerkleRamRoot4KiB,
  createSp1ProverClient,
  executeWasiProcV3,
  isTrustedSp1Build,
  parseWasiProcessBatchJournal,
  parseWasiProcessJournal,
  parseWasiSp1CompileJournal,
  proveQuantumChainViaClient,
  putWasiProcessProof,
  putWasiSp1CompileProof,
  RECEIPT_VERIFIER_SHA256,
  readWasiProcV3Descriptor,
  runWasiProcessForProof,
  signWasiSp1VkAttestation,
  SP1_RECEIPT_VERIFIER_CAS_REF,
  validateWasiProcV3Reads,
  verifyWasiProcessBatchProof,
  verifyWasiProcessChainProof,
  verifyWasiProcessProof,
  verifyWasiSp1CompileProof,
  verifyWasiSp1VkAttestation,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
  WASI_PROCESS_BATCH_PROOF_FORMAT,
  WASI_PROCESS_CHAIN_PROOF_FORMAT,
  WASI_PROCESS_INPUT_FORMAT,
  WASI_PROCESS_ZK_COMMAND_SHA256,
  WASI_SP1_AGGREGATOR_VK,
  WASI_SP1_BASE_HOST_REF,
  WASI_SP1_COMPILE_PROOF_FORMAT,
  WASI_SP1_QUANTUM_VK,
  WASI_SP1_REFERENCE_VK,
  WASI_SP1_VK_ATTESTATION_FORMAT,
  wasiProcessBatchProofBundle,
  wasiProcessBatchProofClaimNote,
  wasiProcessChainProofBundle,
  wasiProcessChainProofClaimNote,
  wasiProcessPostStateDigest,
  wasiProcessProofBundle,
  wasiProcessProofClaimNote,
  wasiProcessProofModule,
  wasiSp1BuildDrvRef,
  wasiSp1CompileProofBundle,
  wasiSp1CompileProofClaimNote,
  wasiSp1VkClaimNote,
  type DerivationTableOptions,
  type Sp1DeferredProofInput,
  type Sp1ProverClient,
  type Sp1ProverClientOptions,
  type WasiProcessBatchProof,
  type WasiProcessBatchStatement,
  type WasiProcessChainProof,
  type WasiProcessChainStatement,
  type WasiProcessProof,
  type WasiProcessProofInput,
  type WasiProcessRun,
  type WasiProcessSp1Build,
  type WasiProcessStatement,
  type WasiSp1CompileProof,
  type WasiSp1CompileStatement,
} from '@chronolog/materializer'
import { casRef, parseCasRef, putBlobDag, readBlobDag } from '@chronolog/peer-session/kernel'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import type { ContentAddressedStore as KernelCas } from '@chronolog/peer-session/kernel'
import { optionalArtifactPath } from './optional-artifacts.ts'
import { answersOfRecord, outputRootOf, putBundleContent, readRunBundle, storeOfBundle, verdictOn, type RunCheck } from './run-record.ts'

export { computeMerkleRamRoot4KiB, compressSp1Receipt }

const run = promisify(execFile)
const HEX64 = /^[0-9a-f]{64}$/u
const HEX64_CI = /^[0-9a-f]{64}$/iu
const PROVER_REF_RE = /^(?:cas:sha256-)?[0-9a-f]{64}$/u
const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u

function domainHashHex(domain: string, ...parts: readonly Uint8Array[]): string {
  const name = Buffer.from(domain, 'utf8')
  const header = Buffer.allocUnsafe(4 + name.length + 1)
  header.writeUInt32BE(name.length, 0)
  name.copy(header, 4)
  header[4 + name.length] = 0
  const hash = createHash('sha256').update(header)
  for (const part of parts) hash.update(part)
  return hash.digest('hex')
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidSp1Build(sp1: unknown): sp1 is WasiProcessSp1Build {
  return isPlainRecord(sp1)
    && sp1.format === 'chronolog-wasi-sp1-build/v1'
    && typeof sp1.compiler === 'string' && sp1.compiler.length > 0
    && typeof sp1.baseHost === 'string' && sp1.baseHost.startsWith('sha256:')
    && typeof sp1.maxMemoryBytes === 'number' && Number.isSafeInteger(sp1.maxMemoryBytes) && sp1.maxMemoryBytes > 0
    && typeof sp1.vkHash === 'string' && HEX64.test(sp1.vkHash)
    && (sp1.stampedElfSha256 === undefined || (typeof sp1.stampedElfSha256 === 'string' && HEX64.test(sp1.stampedElfSha256)))
    && Array.isArray(sp1.modules) && sp1.modules.length > 0
    && sp1.modules.every(m => typeof m === 'string' && CAS_REF_RE.test(m))
}

export const ZK_PROOF_FORMAT = 'chronolog-wasi-process-proof/v2'
export const ZK_BATCH_PROOF_FORMAT = WASI_PROCESS_BATCH_PROOF_FORMAT
export const ZK_CHAIN_PROOF_FORMAT = WASI_PROCESS_CHAIN_PROOF_FORMAT
export const ZK_COMPILE_PROOF_FORMAT = WASI_SP1_COMPILE_PROOF_FORMAT
export const ZK_VK_ATTESTATION_FORMAT = WASI_SP1_VK_ATTESTATION_FORMAT
export const ZK_SP1_BASE_HOST_REF = WASI_SP1_BASE_HOST_REF

export const ZK_WASM_PATH = optionalArtifactPath('wasm-os-tools', 'zk.wasm')
/**
 * The pinned `zk` command, built by Chronolog's `tools/build-wasi-process-proof.mjs` (it embeds the
 * reference image id), and Chronolog's own verifier, a part of its package. Verification never runs other bytes.
 */
export const ZK_WASM_SHA256 = WASI_PROCESS_ZK_COMMAND_SHA256
export const ZK_VERIFIER_SHA256 = RECEIPT_VERIFIER_SHA256
/** The default `wasi-proc-v3` budget: `zk verify` fits it through `chronolog_proc.zk_verify`. */
export const ZK_VERIFY_FUEL = 500_000_000
const ZK_VERIFY_MEMORY = 64 * 1024 * 1024

type Sp1SignedClaim = Parameters<typeof verifyWasiSp1VkAttestation>[0]
type Sp1SigningPrivateKey = Parameters<typeof signWasiSp1VkAttestation>[2]
type MatCas = Parameters<typeof runWasiProcessForProof>[0]['cas']

/**
 * `@chronolog/materializer` declares its own private `ContentAddressedStore` class type, which is
 * nominally distinct from `@chronolog/records`'s class due to private fields despite being the
 * exact same runtime class. Centralize the single boundary cast here.
 */
function createMaterializerCas(cas = new ContentAddressedStore({ store: new MemoryBytesStore() })): { cas: ContentAddressedStore, matCas: MatCas } {
  return { cas, matCas: cas as unknown as MatCas }
}

export class ZkProverUnavailableError extends Error {
  code: string
  constructor(message: string) {
    super(message)
    this.name = 'ZkProverUnavailableError'
    this.code = 'ZK_PROVER_UNAVAILABLE'
  }
}

/** The native prover: `CHRONOLOG_WASI_PROVER`, or `prover` passed explicitly. Never in browsers. */
export function locateProver(prover = process.env.CHRONOLOG_WASI_PROVER) {
  if (typeof process === 'undefined' || typeof process.versions?.node !== 'string') {
    throw new ZkProverUnavailableError('ZK_PROVE_NATIVE_ONLY: proving needs the owner\'s native RISC Zero prover; browsers and reducers can only verify')
  }
  if (!prover || !existsSync(prover)) {
    throw new ZkProverUnavailableError('ZK_PROVER_MISSING: set CHRONOLOG_WASI_PROVER to chronolog-wasi-prover (cargo build -p chronolog-wasi-prover --features zkvm in Chronolog proofs/wasi)')
  }
  return prover
}

const pinned = (path: string, sha256: string, what: string) => {
  if (!existsSync(path)) throw new Error(`Missing ${path}; install @chronolog/wasm-os-tools`)
  const buf = readFileSync(path)
  if (createHash('sha256').update(buf).digest('hex') !== sha256) throw new Error(`ZK_${what}_MISMATCH`)
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}
let zkBytes: Uint8Array | undefined
const zkWasm = () => (zkBytes ??= pinned(ZK_WASM_PATH, ZK_WASM_SHA256, 'COMMAND'))

export interface ProveProcessOptions extends Omit<RunSpec, 'allowSp1HostImports'> {
  jet?: boolean
  prover?: string
  workDir: string
  po2?: number
}

/**
 * What a proof says about a recorded run, without running it: `confirmed` when the proof is of this
 * record and its outcome is the claimed one. A proof of anything else throws. It takes the record,
 * its program and the drive entries the run looked up; no part of a drive's files.
 */
export async function checkRunProof(value: unknown, proof: string | object, { known, ...trust }: VerifyProcessProofOptions & { known?: KernelCas } = {}): Promise<RunCheck> {
  const bundle = readRunBundle(value), { record } = bundle
  const cas = await storeOfBundle(bundle, known)
  const { cas: matCas, certificate } = await loadBundleBlobs<WasiProcessProof>(proof, ZK_PROOF_FORMAT, cas as unknown as ContentAddressedStore)
  return verdictOn(bundle, async () => {
    const descriptor = await readWasiProcV3Descriptor(matCas, record.fn, 'any')
    const { output, observed } = await adoptWasiProcessProof(matCas, 'any', descriptor, record.inputs, certificate, trustedBy(trust))
    // The proof names what the run read: that has to be what this record's drive and answers hold
    const answers = answersOfRecord(record)
    const same = await validateWasiProcV3Reads(matCas, 'any', record.context, observed as unknown as Parameters<typeof validateWasiProcV3Reads>[3], answers.queryTopic)
    answers.assertAnswered()
    if (!same) throw new Error('ZK_PROOF_OF_ANOTHER_RUN')
    answers.assertAllUsed()
    return { output, outputRoot: await outputRootOf(cas, output) }
  })
}

/**
 * Whether this run can be proved: the run itself, without the proving (seconds, where a proof takes
 * minutes). Returns the statement a proof would commit, or throws `WASI_PROCESS_NOT_PROVABLE:<why>`.
 */
export async function checkProvable(spec: RunSpec): Promise<WasiProcessStatement> {
  const { cas, matCas } = createMaterializerCas()
  return (await recordRun(cas, matCas, spec)).statement
}

/**
 * Prove one command run. Returns the `chronolog-wasi-process-proof/v2` bundle (certificate and
 * blobs, what `zk verify` reads) and the prover's statistics. `jet: true` translates the module
 * ahead of time (wasm2c + clang to RV32IM, cached per module in `workDir/jets`) and proves on that
 * image; a run that starts a child process needs the reference image.
 */
export async function proveProcess({ jet = false, prover, workDir, po2, ...spec }: ProveProcessOptions) {
  const binary = locateProver(prover)
  if (!workDir) throw new Error('ZK_PROVE_INPUT_INVALID')
  if (po2 !== undefined && (!Number.isSafeInteger(po2) || po2 <= 0)) {
    throw new Error('ZK_PROVE_PO2_INVALID')
  }
  const dir = resolve(workDir)
  await mkdir(dir, { recursive: true })
  const { cas, matCas } = createMaterializerCas()
  const recorded = await recordRun(cas, matCas, spec), { maxMemoryBytes, module } = recorded.statement
  // What the proof is about: of a program that throws or catches, the plain module the runtime runs in its place
  const proved = spec.wasmBytes !== undefined ? wasiProcessProofModule(spec.wasmBytes).bytes : await readBlobDag(cas as unknown as KernelCas, parseCasRef(module))
  if (proved === null) throw new Error('ZK_PROVE_JET_UNAVAILABLE')
  await writeFile(join(dir, 'module.wasm'), proved)
  await writeFile(join(dir, 'request.json'), JSON.stringify(recorded.input))
  const exec = (argv: string[]) => run('nice', ['-n', '15', binary, ...argv], { maxBuffer: 64 * 1024 * 1024, env: { RISC0_PROVER: 'ipc', ...process.env } })
  const extra: string[] = []
  if (jet) {
    const { stdout: ref } = await exec(['ref', join(dir, 'module.wasm')])
    const trimmedRef = ref.trim()
    if (!PROVER_REF_RE.test(trimmedRef)) {
      throw new Error('ZK_PROVE_REF_INVALID')
    }
    const jetDir = join(dir, 'jets', `${trimmedRef.replace(/^cas:sha256-/u, '')}-${maxMemoryBytes}`)
    if (!existsSync(join(jetDir, 'jet.json'))) await exec(['jet-build', join(dir, 'module.wasm'), String(maxMemoryBytes), jetDir])
    extra.push('--jet', jetDir)
  }
  if (po2 !== undefined) extra.push('--po2', String(po2))
  const out = join(dir, 'out')
  const { stdout } = await exec(['prove', join(dir, 'request.json'), out, ...extra])
  const journal = await readFile(join(out, 'journal.json'), 'utf8')
  if (journal !== recorded.journal) throw new Error('ZK_PROOF_STATEMENT_MISMATCH: the prover committed another statement')
  const proof = JSON.parse(await readFile(join(out, 'proof.json'), 'utf8'))
  const certificate = await putWasiProcessProof(matCas, {
    engine: proof.engine, image: proof.image, receipt: new Uint8Array(await readFile(join(out, 'receipt.bin'))), journal,
    executables: recorded.invocation.executables, output: recorded.output, reads: recorded.observed,
    ...(proof.jet === undefined ? {} : { jet: proof.jet }),
  })
  return { bundle: await wasiProcessProofBundle(matCas, certificate), stats: JSON.parse(stdout.trim().split('\n').at(-1) ?? '') }
}

export interface ConnectSp1ProverOptions extends Sp1ProverClientOptions {
  baseUrl?: string
}

/**
 * Connect to a warm `wasi-sp1-prover serve` worker. Falls back to `CHRONOLOG_SP1_PROVER_URL` and
 * `CHRONOLOG_SP1_PROVER_TOKEN` when omitted.
 */
export function connectSp1Prover(
  baseUrlOrOptions?: string | ConnectSp1ProverOptions,
  options?: Sp1ProverClientOptions,
): Sp1ProverClient {
  const opts: Sp1ProverClientOptions = typeof baseUrlOrOptions === 'object' && baseUrlOrOptions !== null
    ? baseUrlOrOptions
    : (options ?? {})
  const rawUrl = typeof baseUrlOrOptions === 'string'
    ? baseUrlOrOptions
    : (baseUrlOrOptions?.baseUrl ?? process.env.CHRONOLOG_SP1_PROVER_URL)
  if (!rawUrl || !rawUrl.trim()) {
    throw new ZkProverUnavailableError(
      'ZK_SP1_PROVER_URL_MISSING: pass proverUrl or set CHRONOLOG_SP1_PROVER_URL to a warm wasi-sp1-prover serve endpoint',
    )
  }
  const bearerToken = opts.bearerToken ?? process.env.CHRONOLOG_SP1_PROVER_TOKEN
  return createSp1ProverClient(rawUrl, {
    ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(bearerToken !== undefined && bearerToken.length > 0 ? { bearerToken } : {}),
  })
}

export interface Sp1ClientRefOptions {
  proverUrl?: string
  bearerToken?: string
  client?: Sp1ProverClient
  fetch?: typeof fetch
  timeoutMs?: number
}

function resolveSp1Client(options: Sp1ClientRefOptions): Sp1ProverClient {
  if (options.client !== undefined) return options.client
  return connectSp1Prover(options.proverUrl, {
    ...(options.bearerToken !== undefined ? { bearerToken: options.bearerToken } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  })
}

/** A command to run (`wasmBytes`, with its arguments), or a recorded run (`run`, from `exportRun`). */
export interface RunSpec {
  wasmBytes?: Uint8Array
  run?: unknown
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  stdin?: Uint8Array
  timeMs?: number
  intentId?: string
  maxFuel?: number
  maxMemoryBytes?: number
  salt?: Parameters<typeof runWasiProcessForProof>[0]['salt']
  allowSp1HostImports?: boolean
  context?: Parameters<typeof runWasiProcessForProof>[0]['context']
  partition?: Parameters<typeof runWasiProcessForProof>[0]['partition']
}

/** Runs a command, or a recorded run again, with Chronolog's runtime: the statement its proof must commit, and the guest's witness. */
async function recordRun(cas: ContentAddressedStore, matCas: MatCas, spec: RunSpec): Promise<WasiProcessRun> {
  const {
    wasmBytes, args = [], env = {}, cwd = '/mnt', stdin = new Uint8Array(0), timeMs = 0,
    intentId = '0'.repeat(64), maxFuel = 1_000_000_000, maxMemoryBytes = 16 * 1024 * 1024,
    salt, allowSp1HostImports, context = {}, partition = 'public',
  } = spec
  if (spec.run !== undefined) {
    const bundle = readRunBundle(spec.run), { record } = bundle, answers = answersOfRecord(record)
    await putBundleContent(bundle, cas)
    const recorded = await runWasiProcessForProof({
      cas: matCas, descriptor: await readWasiProcV3Descriptor(matCas, record.fn, 'any'), inputs: record.inputs, context: record.context, partition: 'public',
      queryTopic: answers.queryTopic, ...(salt !== undefined ? { salt } : {}), ...(allowSp1HostImports === true ? { allowSp1HostImports } : {}),
    })
    answers.assertAnswered()
    return recorded
  }
  if (!(wasmBytes instanceof Uint8Array) || ![maxFuel, maxMemoryBytes].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('ZK_PROVE_INPUT_INVALID')
  const program = casRef((await putBlobDag(cas, wasmBytes, 'public')).hash)
  const descriptor = { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxFuel, maxMemoryBytes }
  const inputs = { args, env, cwd, stdinBase64: Buffer.from(stdin).toString('base64'), timeMs, intentId }
  return runWasiProcessForProof({
    cas: matCas,
    descriptor,
    inputs,
    context,
    partition,
    ...(salt !== undefined ? { salt } : {}),
    ...(allowSp1HostImports === true ? { allowSp1HostImports: true } : {}),
  })
}

export interface ProveProcessSp1Options extends RunSpec, Sp1ClientRefOptions {
  deferred?: readonly Sp1DeferredProofInput[]
}

/**
 * Prove one `wasi-proc-v3` run via a warm SP1 Hypercube prover worker (`wasi-sp1-prover serve`).
 * Returns a self-contained `chronolog-wasi-process-proof/v2` bundle plus the certificate, statement,
 * verifying key metadata, and a helper to build an on-log `claim` note.
 */
export async function proveProcessSp1(options: ProveProcessSp1Options) {
  const client = resolveSp1Client(options)
  const { cas, matCas } = createMaterializerCas()
  const recorded = await recordRun(cas, matCas, options)
  const proved = await client.proveRun(
    matCas,
    recorded,
    options.deferred !== undefined ? { deferred: options.deferred } : undefined,
  )
  const bundle = await wasiProcessProofBundle(matCas, proved.certificate)
  return {
    bundle,
    certificate: proved.certificate,
    statement: recorded.statement,
    vkHex: proved.vkHex,
    vkFullHex: proved.vkFullHex,
    receiptHex: proved.receiptHex,
    sp1: proved.sp1,
    claimNote: (drvHash: string) => wasiProcessProofClaimNote(drvHash, proved.certificate),
  }
}

/**
 * Prove 1..64 runs on a warm SP1 prover worker and fold them into ONE constant-size recursive
 * `chronolog-wasi-process-batch-proof/v1` bundle (`wasi-sp1-aggregator`).
 */
export async function proveProcessBatchSp1(
  runs: readonly RunSpec[],
  options: Sp1ClientRefOptions = {},
) {
  if (!Array.isArray(runs) || runs.length < 1 || runs.length > 64) {
    throw new Error('ZK_BATCH_RUNS_INVALID: expected 1..64 run specs')
  }
  const client = resolveSp1Client(options)
  const { cas, matCas } = createMaterializerCas()
  const recordedRuns: WasiProcessRun[] = []
  for (const spec of runs) {
    recordedRuns.push(await recordRun(cas, matCas, spec))
  }
  const certificate = await client.proveRunsBatch(matCas, recordedRuns)
  const bundle = await wasiProcessBatchProofBundle(matCas, certificate)
  const statements = recordedRuns.map(r => r.statement)
  return {
    bundle,
    certificate,
    statements,
    claimNote: (drvHashes: readonly string[]) => wasiProcessBatchProofClaimNote(drvHashes, certificate),
  }
}

export interface ProveQuantumChainSp1Options extends Sp1ClientRefOptions {
  wasmBytes: Uint8Array
  maxMemoryBytes?: number
  maxStepFuel?: number
  maxSteps: number
  stdinChunks?: readonly Uint8Array[]
}

export interface ZkClaimNote {
  readonly relation: string
  readonly value: Record<string, unknown>
}

export interface ProveQuantumChainSp1Result {
  readonly bundle: Awaited<ReturnType<typeof wasiProcessChainProofBundle>>
  readonly certificate: WasiProcessChainProof
  readonly steps: number
  readonly halted: boolean
  readonly claimNote: (drvHash: string) => ZkClaimNote
}

/**
 * Drive multi-quantum continuation proving (`proveQuantumStep` -> `proveChain`) against a warm
 * SP1 prover worker and return a self-contained `chronolog-wasi-process-chain-proof/v1` bundle.
 */
export async function proveQuantumChainSp1({
  wasmBytes,
  maxMemoryBytes = 16 * 1024 * 1024,
  maxStepFuel = 50_000_000,
  maxSteps,
  stdinChunks,
  proverUrl,
  bearerToken,
  client: explicitClient,
  fetch: fetchFn,
  timeoutMs,
}: ProveQuantumChainSp1Options): Promise<ProveQuantumChainSp1Result> {
  if (!(wasmBytes instanceof Uint8Array)) throw new Error('ZK_PROVE_INPUT_INVALID')
  const client = resolveSp1Client({ proverUrl, bearerToken, client: explicitClient, fetch: fetchFn, timeoutMs })
  const { matCas } = createMaterializerCas()
  const { bytes: proofModuleBytes } = wasiProcessProofModule(wasmBytes)
  const { certificate, steps, halted } = await proveQuantumChainViaClient(client, matCas, {
    module: proofModuleBytes,
    maxMemoryBytes,
    maxStepFuel,
    maxSteps,
    ...(stdinChunks !== undefined ? { stdinChunks } : {}),
  })
  const bundle = await wasiProcessChainProofBundle(matCas, certificate)
  return {
    bundle,
    certificate,
    steps,
    halted,
    claimNote: (drvHash: string) => wasiProcessChainProofClaimNote(certificate, drvHash) as unknown as ZkClaimNote,
  }
}

export interface ProveCompileSp1Options extends Sp1ClientRefOptions {
  wasmBytes: Uint8Array
  maxMemoryBytes?: number
}

export interface ProveCompileSp1Result {
  readonly bundle: Awaited<ReturnType<typeof wasiSp1CompileProofBundle>>
  readonly certificate: WasiSp1CompileProof
  readonly statement: ReturnType<typeof parseWasiSp1CompileJournal>
  readonly compilerVk: string
  readonly stampedElfSha256: string
  readonly vkHash: string
  readonly claimNote: (drvHash: string) => ZkClaimNote
}

/**
 * Generate a proof-carrying Mode B compilation certificate (`wasi-sp1-compiler`) binding a Wasm
 * module and memory cap to its stamped RV64IM ELF digest (`stampedElfSha256`) and VK hash.
 */
export async function proveCompileSp1({
  wasmBytes,
  maxMemoryBytes = 16 * 1024 * 1024,
  proverUrl,
  bearerToken,
  client: explicitClient,
  fetch: fetchFn,
  timeoutMs,
}: ProveCompileSp1Options): Promise<ProveCompileSp1Result> {
  if (!(wasmBytes instanceof Uint8Array) || !Number.isSafeInteger(maxMemoryBytes) || maxMemoryBytes <= 0) {
    throw new Error('ZK_PROVE_INPUT_INVALID')
  }
  const client = resolveSp1Client({ proverUrl, bearerToken, client: explicitClient, fetch: fetchFn, timeoutMs })
  const { bytes: proofModuleBytes } = wasiProcessProofModule(wasmBytes)
  const { cas, matCas } = createMaterializerCas()
  const proofModuleRef = casRef((await putBlobDag(cas, proofModuleBytes, 'public')).hash)
  const input: WasiProcessProofInput = {
    format: WASI_PROCESS_INPUT_FORMAT,
    module: `base64:${Buffer.from(proofModuleBytes).toString('base64')}`,
    args: [],
    env: {},
    cwd: '/mnt',
    stdinBase64: '',
    timeMs: 0,
    intentId: '0'.repeat(64),
    maxFuel: 1_000_000_000,
    maxMemoryBytes,
    saltHex: '00'.repeat(32),
    purposeHex: '00'.repeat(32),
    referenceHex: '00'.repeat(32),
    packageInodes: false,
    queriesLog: false,
    packages: {},
    executables: [],
    writes: [],
    drive: { mounted: false, entries: {}, dirs: {}, nodes: [] },
    answers: [],
    users: [],
  }
  const compiled = await client.proveCompile(input)
  const statement = parseWasiSp1CompileJournal(compiled.journal)
  if (
    compiled.stampedElfSha256 !== statement.stampedElfSha256
    || statement.maxMemoryBytes !== maxMemoryBytes
    || !statement.modules.includes(proofModuleRef)
  ) {
    throw new Error('ZK_COMPILE_STATEMENT_MISMATCH: prover compile journal does not match requested module or metadata')
  }
  const certificate = await putWasiSp1CompileProof(matCas, {
    receipt: compiled.receipt,
    journal: compiled.journal,
    compilerVk: compiled.compilerVk,
  })
  const bundle = await wasiSp1CompileProofBundle(matCas, certificate)
  return {
    bundle,
    certificate,
    statement,
    compilerVk: compiled.compilerVk,
    stampedElfSha256: compiled.stampedElfSha256,
    vkHash: compiled.vkHash,
    claimNote: (drvHash: string) => wasiSp1CompileProofClaimNote(certificate, drvHash) as unknown as ZkClaimNote,
  }
}

/** Parse a bundle of `expectedFormat` and load every blob into a fresh store, checking each against its CAS ref. */
async function loadBundleBlobs<TCert>(bundle: string | object, expectedFormat: string, into?: ContentAddressedStore): Promise<{
  cas: Parameters<typeof verifyWasiProcessProof>[0]
  certificate: TCert
  blobBytes: Map<string, Uint8Array>
}> {
  let parsed: {
    certificate?: { format?: unknown }
    blobs?: Record<string, unknown>
  } | null
  try {
    parsed = (typeof bundle === 'string' ? JSON.parse(bundle) : bundle) as {
      certificate?: { format?: unknown }
      blobs?: Record<string, unknown>
    } | null
  } catch (cause) {
    throw new Error('ZK_PROOF_FORMAT', { cause })
  }
  if (
    !isPlainRecord(parsed)
    || !isPlainRecord(parsed.certificate)
    || parsed.certificate.format !== expectedFormat
    || !isPlainRecord(parsed.blobs)
  ) {
    throw new Error('ZK_PROOF_FORMAT')
  }
  const { cas, matCas } = createMaterializerCas(into)
  const blobBytes = new Map<string, Uint8Array>()
  for (const [ref, base64] of Object.entries(parsed.blobs)) {
    if (typeof base64 !== 'string') throw new Error('ZK_PROOF_FORMAT')
    const bytes = new Uint8Array(Buffer.from(base64, 'base64'))
    const { hash } = await putBlobDag(cas, bytes, 'public')
    if (casRef(hash) !== ref) throw new Error('ZK_PROOF_BLOB_MISMATCH')
    blobBytes.set(ref, bytes)
  }
  return {
    cas: matCas,
    certificate: parsed.certificate as TCert,
    blobBytes,
  }
}

export interface VerifyProcessProofOptions {
  trustedJetImage?: string
  trustedJetImages?: ReadonlySet<string>
  vkAttestations?: readonly Sp1SignedClaim[]
  trustedVkSigners?: ReadonlySet<string> | '*'
  vkThreshold?: number
  compileProofs?: readonly WasiSp1CompileProof[]
  trustedVkBindings?: ReadonlyMap<string, string>
  salt?: Uint8Array
  expect?: {
    module?: string
    stdout?: string
  }
}

/** Which jets and keys a caller trusts, as Chronolog's verifier takes it. */
function trustedBy({ trustedJetImage, trustedJetImages, expect: _, ...rest }: VerifyProcessProofOptions) {
  const jets = [...(trustedJetImages ?? []), ...(trustedJetImage === undefined ? [] : [trustedJetImage])]
  return { ...rest, ...(jets.length === 0 ? {} : { trustedJetImages: new Set(jets) }) }
}

/**
 * Verify a bundle with Chronolog's pinned verifier: that the pinned proof guest made this run. The
 * runtime can answer otherwise in known cases (docs/ZK_PROCESSES.md, "What verified means"). A jet
 * or Mode B SP1 proof is accepted only when its image/VK is trusted via `trustedJetImage`,
 * `trustedJetImages`, on-log `vkAttestations` (`trustedVkSigners` / `vkThreshold`), or
 * `compileProofs` + `trustedVkBindings`. With `expect`, also binds the statement to a module (the
 * blob root of Chronolog's `wasiProcessProofModule` of the program) and the disclosed output to a
 * stdout.
 */
export async function verifyProcessProof(
  bundle: string | object,
  { expect = {}, ...trust }: VerifyProcessProofOptions = {},
): Promise<Pick<Awaited<ReturnType<typeof verifyWasiProcessProof>>, 'statement' | 'output' | 'reads'>> {
  const { cas, certificate } = await loadBundleBlobs<WasiProcessProof>(bundle, ZK_PROOF_FORMAT)
  let verdict: Awaited<ReturnType<typeof verifyWasiProcessProof>>
  try {
    verdict = await verifyWasiProcessProof(cas, certificate, trustedBy(trust))
  } catch (error) {
    throw new Error(`ZK_PROOF_INVALID: ${(error as Error).message}`, { cause: error })
  }
  if (expect.module !== undefined && verdict.statement.module !== expect.module) throw new Error('ZK_PROOF_MODULE_MISMATCH')
  if (expect.stdout !== undefined && (verdict.output as { stdout?: string } | null | undefined)?.stdout !== expect.stdout) throw new Error('ZK_PROOF_OUTPUT_MISMATCH')
  return { statement: verdict.statement, output: verdict.output, reads: verdict.reads }
}

export interface VerifyProcessBatchOptions {
  expectCount?: number
  expectModules?: readonly string[]
  trustedAggregatorVks?: ReadonlySet<string>
  trustedJetImages?: ReadonlySet<string>
  vkAttestations?: readonly Sp1SignedClaim[]
  trustedVkSigners?: ReadonlySet<string> | '*'
  vkThreshold?: number
  compileProofs?: readonly WasiSp1CompileProof[]
  trustedVkBindings?: ReadonlyMap<string, string>
  salt?: Uint8Array
}

async function isTrustedBatchSp1Entry(
  cas: Parameters<typeof verifyWasiSp1CompileProof>[0],
  sp1: WasiProcessSp1Build,
  stmt: WasiProcessStatement,
  options: Pick<
    VerifyProcessBatchOptions,
    'trustedJetImages' | 'vkAttestations' | 'trustedVkSigners' | 'vkThreshold' | 'compileProofs' | 'trustedVkBindings'
  >,
): Promise<boolean> {
  if (!isValidSp1Build(sp1) || !sp1.modules.includes(stmt.module) || sp1.maxMemoryBytes !== stmt.maxMemoryBytes) {
    return false
  }
  if (
    isTrustedSp1Build(sp1, {
      ...(options.trustedJetImages !== undefined ? { trustedJetImages: options.trustedJetImages } : {}),
      ...(options.vkAttestations !== undefined ? { vkAttestations: options.vkAttestations } : {}),
      ...(options.trustedVkSigners !== undefined ? { trustedVkSigners: options.trustedVkSigners } : {}),
      ...(options.vkThreshold !== undefined ? { vkThreshold: options.vkThreshold } : {}),
    })
  ) {
    return true
  }
  if (
    sp1.stampedElfSha256 === undefined
    || sp1.baseHost !== WASI_SP1_BASE_HOST_REF
    || options.compileProofs === undefined
    || options.compileProofs.length === 0
  ) {
    return false
  }
  let hasVkBinding = options.trustedVkBindings?.get(sp1.stampedElfSha256) === sp1.vkHash
  if (!hasVkBinding && options.vkAttestations !== undefined && options.vkAttestations.length > 0 && options.trustedVkSigners !== undefined) {
    const threshold = options.vkThreshold ?? 1
    if (Number.isSafeInteger(threshold) && threshold >= 1) {
      const validSigners = new Set<string>()
      for (const claim of options.vkAttestations) {
        const verified = verifyWasiSp1VkAttestation(claim, options.trustedVkSigners, { expectedBaseHost: WASI_SP1_BASE_HOST_REF })
        if (verified !== null && verified.sp1.stampedElfSha256 === sp1.stampedElfSha256 && verified.sp1.vkHash === sp1.vkHash) {
          validSigners.add(verified.signerId)
          if (validSigners.size >= threshold) {
            hasVkBinding = true
            break
          }
        }
      }
    }
  }
  if (!hasVkBinding) return false
  for (const cp of options.compileProofs) {
    try {
      const compileStmt = await verifyWasiSp1CompileProof(cas, cp, { expectedBaseHost: WASI_SP1_BASE_HOST_REF })
      if (
        compileStmt.stampedElfSha256 === sp1.stampedElfSha256
        && compileStmt.maxMemoryBytes === sp1.maxMemoryBytes
        && compileStmt.modules.length === sp1.modules.length
        && compileStmt.modules.every((m, idx) => m === sp1.modules[idx])
      ) {
        return true
      }
    } catch {
      // Try next compile proof candidate
    }
  }
  return false
}

/**
 * Verify a self-contained `chronolog-wasi-process-batch-proof/v1` recursive SP1 batch bundle:
 * checks every CAS blob against its ref, pins verifierRef and aggregatorVk, checks per-entry
 * engine/image trust and disclosed output/read digests, parses the batch and per-entry journals,
 * and verifies the recursive STARK receipt via `verifyWasiProcessBatchProof`.
 */
export async function verifyProcessBatchBundle(
  bundle: string | object,
  {
    expectCount,
    expectModules,
    trustedAggregatorVks,
    trustedJetImages,
    vkAttestations,
    trustedVkSigners,
    vkThreshold,
    compileProofs,
    trustedVkBindings,
    salt,
  }: VerifyProcessBatchOptions = {},
): Promise<{
  readonly statement: WasiProcessBatchStatement
  readonly statements: readonly WasiProcessStatement[]
  readonly aggregatorVk: string
}> {
  const { cas, certificate, blobBytes } = await loadBundleBlobs<WasiProcessBatchProof>(bundle, ZK_BATCH_PROOF_FORMAT)
  if (
    certificate.profile !== 'sp1-rv64-wasi/v1'
    || certificate.verifierRef !== SP1_RECEIPT_VERIFIER_CAS_REF
    || typeof certificate.aggregatorVk !== 'string'
    || !HEX64.test(certificate.aggregatorVk)
    || typeof certificate.receiptRef !== 'string'
    || typeof certificate.batchJournalRef !== 'string'
    || !Array.isArray(certificate.entries)
    || certificate.entries.length === 0
    || certificate.entries.length > 64
  ) {
    throw new Error('ZK_PROOF_FORMAT')
  }
  if (
    certificate.aggregatorVk !== WASI_SP1_AGGREGATOR_VK
    && trustedAggregatorVks?.has(certificate.aggregatorVk) !== true
  ) {
    throw new Error('ZK_PROOF_INVALID: WASI_PROCESS_AGGREGATOR_UNTRUSTED')
  }
  const receipt = blobBytes.get(certificate.receiptRef)
  const batchJournalBytes = blobBytes.get(certificate.batchJournalRef)
  if (receipt === undefined || batchJournalBytes === undefined) {
    throw new Error('ZK_PROOF_BLOB_MISSING')
  }
  const runs: { readonly vk: string, readonly journal: Uint8Array }[] = []
  const statements: WasiProcessStatement[] = []
  let statement: WasiProcessBatchStatement
  try {
    parseWasiProcessBatchJournal(batchJournalBytes)
    for (const entry of certificate.entries) {
      if (
        !isPlainRecord(entry)
        || typeof entry.journalRef !== 'string'
        || typeof entry.image !== 'string'
        || !HEX64.test(entry.image)
        || (entry.engine !== 'reference' && entry.engine !== 'aot')
      ) {
        throw new Error('WASI_PROCESS_PROOF_FORMAT')
      }
      const entryJournalBytes = blobBytes.get(entry.journalRef)
      if (entryJournalBytes === undefined) throw new Error('ZK_PROOF_BLOB_MISSING')
      const entryStmt = parseWasiProcessJournal(entryJournalBytes)

      if (entry.engine === 'reference') {
        if (entry.image !== WASI_SP1_REFERENCE_VK || !HEX64.test(WASI_SP1_REFERENCE_VK)) {
          throw new Error('WASI_PROCESS_IMAGE_MISMATCH')
        }
      } else {
        const sp1 = entry.sp1
        if (sp1 === undefined || !isValidSp1Build(sp1) || sp1.vkHash !== entry.image) {
          throw new Error('WASI_PROCESS_JET_UNTRUSTED')
        }
        const trusted = await isTrustedBatchSp1Entry(cas, sp1, entryStmt, {
          trustedJetImages,
          vkAttestations,
          trustedVkSigners,
          vkThreshold,
          compileProofs,
          trustedVkBindings,
        })
        if (!trusted) {
          throw new Error('WASI_PROCESS_JET_UNTRUSTED')
        }
      }

      if (entry.outputRef !== undefined) {
        if (typeof entry.outputRef !== 'string') throw new Error('WASI_PROCESS_PROOF_FORMAT')
        const outputBytes = blobBytes.get(entry.outputRef)
        if (outputBytes === undefined) throw new Error('ZK_PROOF_BLOB_MISSING')
        if (domainHashHex('chronolog-wasi-outputs/v1', outputBytes) !== entryStmt.outputs) {
          throw new Error('WASI_PROCESS_OUTPUT_MISMATCH')
        }
        const parsedOutput = JSON.parse(Buffer.from(outputBytes).toString('utf8'))
        if (wasiProcessPostStateDigest(parsedOutput) !== entryStmt.postState) {
          throw new Error('WASI_PROCESS_OUTPUT_MISMATCH')
        }
      }

      if (entry.readsRef !== undefined) {
        if (typeof entry.readsRef !== 'string') throw new Error('WASI_PROCESS_PROOF_FORMAT')
        const readsBytes = blobBytes.get(entry.readsRef)
        if (readsBytes === undefined) throw new Error('ZK_PROOF_BLOB_MISSING')
        const effectiveSalt = salt ?? new Uint8Array(32)
        if (domainHashHex('chronolog-wasi-reads/v1', effectiveSalt, readsBytes) !== entryStmt.reads) {
          throw new Error('WASI_PROCESS_READS_MISMATCH')
        }
        JSON.parse(Buffer.from(readsBytes).toString('utf8'))
      }

      statements.push(entryStmt)
      runs.push({ vk: entry.image, journal: entryJournalBytes })
    }
    statement = await verifyWasiProcessBatchProof({
      receipt,
      journal: batchJournalBytes,
      aggregatorVk: certificate.aggregatorVk,
      runs,
    })
  } catch (error) {
    throw new Error(`ZK_PROOF_INVALID: ${(error as Error).message}`, { cause: error })
  }
  if (expectCount !== undefined && statement.runs.length !== expectCount) {
    throw new Error('ZK_PROOF_BATCH_COUNT_MISMATCH')
  }
  if (expectModules !== undefined) {
    if (statements.length !== expectModules.length || statements.some((s, i) => s.module !== expectModules[i])) {
      throw new Error('ZK_PROOF_MODULE_MISMATCH')
    }
  }
  return { statement, statements, aggregatorVk: certificate.aggregatorVk }
}

export interface VerifyProcessChainOptions {
  trustedStepVks?: ReadonlySet<string>
  trustedAggregatorVks?: ReadonlySet<string>
  expect?: NonNullable<Parameters<typeof verifyWasiProcessChainProof>[2]>['expect']
}

/**
 * Verify a self-contained `chronolog-wasi-process-chain-proof/v1` recursive multi-quantum chain
 * bundle via `verifyWasiProcessChainProof`. Always pins `trustedStepVks` (defaulting to
 * `new Set([WASI_SP1_QUANTUM_VK])`).
 */
export async function verifyProcessChainBundle(
  bundle: string | object,
  { trustedStepVks, trustedAggregatorVks, expect }: VerifyProcessChainOptions = {},
): Promise<{ readonly statement: WasiProcessChainStatement }> {
  const { cas, certificate } = await loadBundleBlobs<WasiProcessChainProof>(bundle, ZK_CHAIN_PROOF_FORMAT)
  const effectiveStepVks = trustedStepVks ?? new Set([WASI_SP1_QUANTUM_VK])
  let statement: WasiProcessChainStatement
  try {
    statement = await verifyWasiProcessChainProof(cas, certificate, {
      trustedStepVks: effectiveStepVks,
      ...(trustedAggregatorVks !== undefined ? { trustedAggregatorVks } : {}),
      ...(expect !== undefined ? { expect } : {}),
    })
  } catch (error) {
    throw new Error(`ZK_PROOF_INVALID: ${(error as Error).message}`, { cause: error })
  }
  return { statement }
}

export interface VerifyCompileProofOptions {
  expectedBaseHost?: string
  trustedCompilerVks?: ReadonlySet<string>
}

/**
 * Verify a self-contained `chronolog-wasi-sp1-compile-proof/v1` proof-carrying Mode B compilation
 * bundle via `verifyWasiSp1CompileProof`.
 */
export async function verifyCompileProofBundle(
  bundle: string | object,
  { expectedBaseHost, trustedCompilerVks }: VerifyCompileProofOptions = {},
): Promise<{ readonly statement: WasiSp1CompileStatement }> {
  const { cas, certificate } = await loadBundleBlobs<WasiSp1CompileProof>(bundle, ZK_COMPILE_PROOF_FORMAT)
  let statement: WasiSp1CompileStatement
  try {
    statement = await verifyWasiSp1CompileProof(cas, certificate, {
      ...(expectedBaseHost !== undefined ? { expectedBaseHost } : {}),
      ...(trustedCompilerVks !== undefined ? { trustedCompilerVks } : {}),
    })
  } catch (error) {
    throw new Error(`ZK_PROOF_INVALID: ${(error as Error).message}`, { cause: error })
  }
  return { statement }
}

export interface SignSp1VkClaimResult {
  readonly claim: Sp1SignedClaim
  readonly drvRef: string
  readonly note: ZkClaimNote
}

/**
 * Sign an on-log `chronolog-wasi-sp1-vk/v1` attestation claim binding a Mode B SP1 build record to
 * its verifying key hash, along with its canonical build derivation ref and log entry claim note.
 */
export async function signSp1VkClaim(
  sp1: WasiProcessSp1Build,
  signerPublicKeyHex: string,
  privateKey: Sp1SigningPrivateKey,
): Promise<SignSp1VkClaimResult> {
  const claim = await signWasiSp1VkAttestation(sp1, signerPublicKeyHex, privateKey)
  const { vkHash: _vkHash, ...drvFields } = sp1
  const drvRef = wasiSp1BuildDrvRef(drvFields)
  const note = wasiSp1VkClaimNote(claim)
  return { claim, drvRef, note }
}

/** Verify one on-log `chronolog-wasi-sp1-vk/v1` attestation against `trustedSigners`. */
export function verifySp1VkClaim(
  claim: Sp1SignedClaim,
  trustedSigners: ReadonlySet<string> | '*',
  options?: { readonly expectedBaseHost?: string },
) {
  return verifyWasiSp1VkAttestation(claim, trustedSigners, options)
}

/** Check whether a Mode B SP1 build is trusted via `trustedJetImages` or on-log `vkAttestations`. */
export function checkSp1BuildTrust(
  sp1: WasiProcessSp1Build,
  options: Parameters<typeof isTrustedSp1Build>[1],
): boolean {
  return isTrustedSp1Build(sp1, options)
}

export interface SessionSp1ProverConfig {
  readonly url: string
  readonly bearerToken?: string
  readonly allowSp1HostImports?: boolean
  readonly onProved?: (info: {
    readonly domain: string
    readonly drvHash: string
    readonly vkHash: string
  }) => void
  readonly onError?: (error: unknown) => void
}

export interface BuildSessionDeriveProofConfigOptions {
  readonly sp1Prover?: SessionSp1ProverConfig
  readonly trustedJetImages?: ReadonlySet<string> | readonly string[]
  readonly vkAttestations?: readonly Sp1SignedClaim[]
  readonly trustedVkSigners?: ReadonlySet<string> | readonly string[] | '*'
  readonly vkThreshold?: number
  readonly compileProofs?: readonly WasiSp1CompileProof[]
  readonly trustedVkBindings?: ReadonlyMap<string, string> | Readonly<Record<string, string>>
}

export interface SessionDeriveProofConfig {
  readonly processProofs: NonNullable<DerivationTableOptions['processProofs']>
  readonly sp1Prover?: SessionSp1ProverConfig
}

/**
 * Build a validated `{ processProofs, sp1Prover }` fragment ready to spread into
 * `LogSessionOptions['modules']['derive']` for adopting `basis: 'proven'` derivations and running
 * background SP1 proving.
 */
export function buildSessionDeriveProofConfig(
  options: BuildSessionDeriveProofConfigOptions = {},
): SessionDeriveProofConfig {
  let sp1Prover: SessionSp1ProverConfig | undefined
  if (options.sp1Prover !== undefined) {
    const rawUrl = options.sp1Prover.url?.trim()
    if (!rawUrl) throw new Error('ZK_SP1_PROVER_URL_INVALID')
    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawUrl)
    } catch {
      throw new Error('ZK_SP1_PROVER_URL_INVALID')
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('ZK_SP1_PROVER_URL_INVALID')
    }
    sp1Prover = {
      url: rawUrl.replace(/\/+$/u, ''),
      ...(options.sp1Prover.bearerToken !== undefined ? { bearerToken: options.sp1Prover.bearerToken } : {}),
      ...(options.sp1Prover.allowSp1HostImports !== undefined ? { allowSp1HostImports: options.sp1Prover.allowSp1HostImports } : {}),
      ...(options.sp1Prover.onProved !== undefined ? { onProved: options.sp1Prover.onProved } : {}),
      ...(options.sp1Prover.onError !== undefined ? { onError: options.sp1Prover.onError } : {}),
    }
  }

  let trustedJetImages: ReadonlySet<string> | undefined
  if (options.trustedJetImages !== undefined) {
    const set = new Set<string>()
    for (const img of options.trustedJetImages) {
      if (typeof img !== 'string' || !HEX64.test(img)) throw new Error('ZK_TRUSTED_IMAGE_INVALID')
      set.add(img)
    }
    trustedJetImages = set
  }

  let trustedVkSigners: ReadonlySet<string> | '*' | undefined
  if (options.trustedVkSigners === '*') {
    trustedVkSigners = '*'
  } else if (options.trustedVkSigners !== undefined) {
    const set = new Set<string>()
    for (const signer of options.trustedVkSigners) {
      if (typeof signer !== 'string' || !HEX64.test(signer)) throw new Error('ZK_TRUSTED_SIGNER_INVALID')
      set.add(signer)
    }
    trustedVkSigners = set
  }

  if (options.vkThreshold !== undefined) {
    if (!Number.isSafeInteger(options.vkThreshold) || options.vkThreshold < 1) {
      throw new Error('ZK_VK_THRESHOLD_INVALID')
    }
  }

  let trustedVkBindings: ReadonlyMap<string, string> | undefined
  if (options.trustedVkBindings !== undefined) {
    const entries = options.trustedVkBindings instanceof Map
      ? [...options.trustedVkBindings.entries()]
      : Object.entries(options.trustedVkBindings)
    const map = new Map<string, string>()
    for (const [elfSha, vkHash] of entries) {
      if (typeof elfSha !== 'string' || !HEX64.test(elfSha) || typeof vkHash !== 'string' || !HEX64.test(vkHash)) {
        throw new Error('ZK_VK_BINDING_INVALID')
      }
      map.set(elfSha, vkHash)
    }
    trustedVkBindings = map
  }

  const processProofs: NonNullable<DerivationTableOptions['processProofs']> = {
    ...(trustedJetImages !== undefined ? { trustedJetImages } : {}),
    ...(options.vkAttestations !== undefined ? { vkAttestations: options.vkAttestations } : {}),
    ...(trustedVkSigners !== undefined ? { trustedVkSigners } : {}),
    ...(options.vkThreshold !== undefined ? { vkThreshold: options.vkThreshold } : {}),
    ...(options.compileProofs !== undefined ? { compileProofs: options.compileProofs } : {}),
    ...(trustedVkBindings !== undefined ? { trustedVkBindings } : {}),
  }

  return {
    processProofs,
    ...(sp1Prover !== undefined ? { sp1Prover } : {}),
  }
}

/**
 * Verify a bundle the way the shell does: run `zk verify -` (the pinned `zk` command) as a
 * `wasi-proc-v3` process with the pinned verifier behind `chronolog_proc.zk_verify`, on the
 * default fuel budget. Returns the statement the command printed and its resource usage.
 */
export async function verifyProcessProofInProcess(bundle: string | object, { trustedJetImage, maxFuel = ZK_VERIFY_FUEL }: { trustedJetImage?: string, maxFuel?: number } = {}) {
  if (trustedJetImage !== undefined && (typeof trustedJetImage !== 'string' || !HEX64_CI.test(trustedJetImage))) {
    throw new Error('ZK_TRUSTED_IMAGE_INVALID')
  }
  const text = typeof bundle === 'string' ? bundle : JSON.stringify(bundle)
  const { cas, matCas } = createMaterializerCas()
  const program = casRef((await putBlobDag(cas, zkWasm(), 'public')).hash)
  const ran = await executeWasiProcV3({
    cas: matCas, partition: 'public', context: {},
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxFuel, maxMemoryBytes: ZK_VERIFY_MEMORY },
    inputs: { args: ['zk', 'verify', '-', ...(trustedJetImage ? ['--jet-image', trustedJetImage] : [])], stdin: text },
  })
  // The run's output is the plain JSON the command wrote
  const output = (ran.output as { exitCode: number, stdout: string, stderr: string, rejected?: string, usage: unknown })
  if (output.exitCode !== 0 || !output.stdout.startsWith('verified ')) {
    throw new Error(`ZK_PROOF_INVALID: ${output.rejected ?? output.stderr.trim()}`)
  }
  return { statement: JSON.parse(output.stdout.slice('verified '.length).trim()), usage: output.usage }
}
