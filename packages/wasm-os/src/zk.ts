// SPDX-License-Identifier: MIT
//! Zero-knowledge process proofs for `wasi-proc-v3` commands (docs/ZK_PROCESSES.md).
//!
//! `proveProcess` is owner-run and off-reducer: it runs the command once with Chronolog's runtime
//! to state the run and record the guest's witness (`runWasiProcessForProof`), then drives
//! Chronolog's native RISC Zero prover (`chronolog-wasi-prover`, from `proofs/wasi` of the
//! Chronolog checkout) over that witness. The result is a self-contained
//! `chronolog-wasi-process-proof/v3` bundle: the certificate, its receipt, and the run, of which
//! the receipt shows only the name.
//!
//! SP1 Hypercube helpers (`connectSp1Prover`, `proveProcessSp1`, `proveProcessBatchSp1`,
//! `proveQuantumChainSp1`, `proveCompileSp1`) drive a warm `wasi-sp1-prover serve` worker for
//! single runs, recursive 1..64 N-to-1 batches, multi-quantum continuation chains, and
//! proof-carrying Mode B compilation.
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
  parseWasiSp1CompileJournal,
  proveQuantumChainViaClient,
  putWasiProcessProof,
  putWasiSp1CompileProof,
  RECEIPT_VERIFIER_SHA256,
  readWasiProcV3Descriptor,
  runWasiProcessForProof,
  validateWasiProcV3Reads,
  verifyWasiProcessChainProof,
  verifyWasiProcessProof,
  verifyWasiSp1CompileProof,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
  WASI_PROCESS_BATCH_PROOF_FORMAT,
  WASI_PROCESS_CHAIN_PROOF_FORMAT,
  WASI_PROCESS_INPUT_FORMAT,
  WASI_PROCESS_PROOF_FORMAT,
  WASI_PROCESS_ZK_COMMAND_SHA256,
  WASI_SP1_BASE_HOST_REF,
  WASI_SP1_COMPILE_PROOF_FORMAT,
  wasiProcessBatchProofBundle,
  wasiProcessBatchProofClaimNote,
  wasiProcessChainProofBundle,
  wasiProcessChainProofClaimNote,
  wasiProcessFuel,
  wasiProcessOutput,
  wasiProcessProofBundle,
  wasiProcessProofClaimNote,
  wasiProcessProofModule,
  wasiProcessReads,
  wasiSp1CompileProofBundle,
  wasiSp1CompileProofClaimNote,
  type OpenFields,
  type Sp1DeferredProofInput,
  type Sp1ProverClient,
  type Sp1ProverClientOptions,
  type WasiProcessBatchProof,
  type WasiProcessBatchStatement,
  type WasiProcessChainProof,
  type WasiProcessChainStatement,
  type WasiProcessEngine,
  type WasiProcessProof,
  type WasiProcessProofInput,
  type WasiProcessRun,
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
const PROVER_REF_RE = /^(?:cas:sha256-)?[0-9a-f]{64}$/u

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export const ZK_PROOF_FORMAT = WASI_PROCESS_PROOF_FORMAT
export const ZK_BATCH_PROOF_FORMAT = WASI_PROCESS_BATCH_PROOF_FORMAT
export const ZK_CHAIN_PROOF_FORMAT = WASI_PROCESS_CHAIN_PROOF_FORMAT
export const ZK_COMPILE_PROOF_FORMAT = WASI_SP1_COMPILE_PROOF_FORMAT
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

type MatCas = Parameters<typeof runWasiProcessForProof>[0]['cas']
/** The fields of a run that its certificate shows. */
export type OpenRunFields = NonNullable<Parameters<typeof putWasiProcessProof>[1]['open']>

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

/** A run as its certificate shows it, in the runtime's own terms. What is missing, whoever proved the run keeps to themselves. */
export interface DescribedRun {
  /** The run's name: all that a receipt shows. */
  readonly run: string
  /** The module that was proved (`wasiProcessProofModule` of the program). */
  readonly program?: string
  readonly args?: readonly string[]
  /** What the proof is for, in hex: empty for nothing in particular. */
  readonly place?: string
  readonly output?: ReturnType<typeof wasiProcessOutput>
  readonly reads?: ReturnType<typeof wasiProcessReads>
  readonly fuel?: ReturnType<typeof wasiProcessFuel>
}

function describeRun(name: Uint8Array, open: OpenFields): DescribedRun {
  const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
  const ifOpen = <K extends string, T>(key: K, read: (fields: OpenFields) => T) => {
    try {
      return { [key]: read(open) } as Record<K, T>
    } catch (error) {
      if ((error as Error).message.startsWith('WASI_PROCESS_FIELD_CLOSED:')) return {}
      throw error
    }
  }
  return {
    run: hex(name),
    ...(open.program === undefined ? {} : { program: casRef(hex(open.program)) }),
    // Each argument ends with a zero
    ...(open.args === undefined ? {} : { args: Buffer.from(open.args).toString('utf8').split('\0').slice(0, -1) }),
    ...(open.place === undefined ? {} : { place: hex(open.place) }),
    ...ifOpen('output', wasiProcessOutput),
    ...ifOpen('reads', wasiProcessReads),
    ...ifOpen('fuel', wasiProcessFuel),
  }
}

export interface ProveProcessOptions extends RunSpec {
  /** The fields that the certificate shows: by default all but the input. A run with a `salt` has to say which. */
  open?: OpenRunFields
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
export async function checkRunProof(value: unknown, proof: string | object, { known, ...trust }: ProofTrust & { known?: KernelCas } = {}): Promise<RunCheck> {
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
 * minutes). Returns the run as a proof would show it, or throws `WASI_PROCESS_NOT_PROVABLE:<why>`.
 * `sp1`: by an SP1 prover, which hides nothing and takes other proofs of its own kind.
 */
export async function checkProvable(spec: RunSpec, { sp1 = false }: { sp1?: boolean } = {}): Promise<DescribedRun> {
  const { cas, matCas } = createMaterializerCas()
  const { stated, fields } = await recordRun(cas, matCas, spec, sp1)
  return describeRun(stated.run, fields)
}

/**
 * Prove one command run. Returns the `chronolog-wasi-process-proof/v3` bundle (certificate and
 * blobs, what `zk verify` reads), the run as the bundle's owner knows it, and the prover's statistics. `jet: true` translates the module
 * ahead of time (wasm2c + clang to RV32IM, cached per module in `workDir/jets`) and proves on that
 * image; a run that starts a child process needs the reference image.
 */
export async function proveProcess({ jet = false, prover, workDir, po2, open, ...spec }: ProveProcessOptions) {
  const binary = locateProver(prover)
  if (!workDir) throw new Error('ZK_PROVE_INPUT_INVALID')
  if (po2 !== undefined && (!Number.isSafeInteger(po2) || po2 <= 0)) {
    throw new Error('ZK_PROVE_PO2_INVALID')
  }
  const dir = resolve(workDir)
  await mkdir(dir, { recursive: true })
  const { cas, matCas } = createMaterializerCas()
  const recorded = await recordRun(cas, matCas, spec), { maxMemoryBytes } = recorded.invocation
  // What the proof is about: of a program that throws or catches, the plain module the runtime runs in its place
  await writeFile(join(dir, 'module.wasm'), Buffer.from(recorded.input.module.slice('base64:'.length), 'base64'))
  const certify = (by: WasiProcessEngine, receipt: Uint8Array) =>
    putWasiProcessProof(matCas, { ...by, receipt, run: recorded, ...(open === undefined ? {} : { open }) })
  await writeFile(join(dir, 'request.json'), JSON.stringify(recorded.input))
  const exec = (argv: string[]) => run('nice', ['-n', '15', binary, ...argv], { maxBuffer: 64 * 1024 * 1024, env: { RISC0_PROVER: 'ipc', ...process.env } })
  const extra: string[] = []
  let by: WasiProcessEngine = { profile: 'risc0-wasi/v1', engine: 'reference', image: '' }
  if (jet) {
    const { stdout: ref } = await exec(['ref', join(dir, 'module.wasm')])
    const trimmedRef = ref.trim()
    if (!PROVER_REF_RE.test(trimmedRef)) {
      throw new Error('ZK_PROVE_REF_INVALID')
    }
    const jetDir = join(dir, 'jets', `${trimmedRef.replace(/^cas:sha256-/u, '')}-${maxMemoryBytes}`)
    if (!existsSync(join(jetDir, 'jet.json'))) await exec(['jet-build', join(dir, 'module.wasm'), String(maxMemoryBytes), jetDir])
    const build = JSON.parse(await readFile(join(jetDir, 'jet.json'), 'utf8'))
    by = { profile: 'risc0-wasi/v1', engine: 'jet', image: build.imageId, jet: build }
    extra.push('--jet', jetDir)
  }
  if (po2 !== undefined) extra.push('--po2', String(po2))
  // A certificate that cannot be made is refused here, not after the proving
  await certify(by, new Uint8Array())
  // It shows the program and the limits, which the image of a jet names
  if (jet && open !== undefined) extra.push('--public-program')
  const out = join(dir, 'out')
  const { stdout } = await exec(['prove', join(dir, 'request.json'), out, ...extra])
  if (!(await readFile(join(out, 'journal.bin'))).equals(recorded.journal)) throw new Error('ZK_PROOF_RUN_MISMATCH: the prover proved another run')
  const certificate = await certify(JSON.parse(await readFile(join(out, 'proof.json'), 'utf8')), new Uint8Array(await readFile(join(out, 'receipt.bin'))))
  return {
    bundle: await wasiProcessProofBundle(matCas, certificate),
    run: describeRun(recorded.stated.run, recorded.fields),
    stats: JSON.parse(stdout.trim().split('\n').at(-1) ?? ''),
  }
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
  /** 32 random bytes, new for each run, to hide it. */
  salt?: Uint8Array
  /** What the proof is for: a checker names the same bytes. */
  place?: Uint8Array
  context?: Parameters<typeof runWasiProcessForProof>[0]['context']
  partition?: Parameters<typeof runWasiProcessForProof>[0]['partition']
}

/** Runs a command, or a recorded run again, with Chronolog's runtime: the run its proof must name, and the guest's witness. */
async function recordRun(cas: ContentAddressedStore, matCas: MatCas, spec: RunSpec, sp1 = false): Promise<WasiProcessRun> {
  const {
    wasmBytes, args = [], env = {}, cwd = '/mnt', stdin = new Uint8Array(0), timeMs = 0,
    intentId = '0'.repeat(64), maxFuel = 1_000_000_000, maxMemoryBytes = 16 * 1024 * 1024,
    salt, place, context = {}, partition = 'public',
  } = spec
  const as = { ...(salt !== undefined ? { salt } : {}), ...(place !== undefined ? { place } : {}), ...(sp1 ? { allowSp1HostImports: true } : {}) }
  if (spec.run !== undefined) {
    const bundle = readRunBundle(spec.run), { record } = bundle, answers = answersOfRecord(record)
    await putBundleContent(bundle, cas)
    const recorded = await runWasiProcessForProof({
      cas: matCas, descriptor: await readWasiProcV3Descriptor(matCas, record.fn, 'any'), inputs: record.inputs, context: record.context, partition: 'public',
      queryTopic: answers.queryTopic, ...as,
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
    ...as,
  })
}

export interface ProveProcessSp1Options extends RunSpec, Sp1ClientRefOptions {
  deferred?: readonly Sp1DeferredProofInput[]
}

/**
 * Prove one `wasi-proc-v3` run via a warm SP1 Hypercube prover worker (`wasi-sp1-prover serve`).
 * Returns a self-contained `chronolog-wasi-process-proof/v3` bundle plus the certificate, the run,
 * verifying key metadata, and a helper to build an on-log `claim` note.
 */
export async function proveProcessSp1(options: ProveProcessSp1Options) {
  const client = resolveSp1Client(options)
  const { cas, matCas } = createMaterializerCas()
  const recorded = await recordRun(cas, matCas, options, true)
  const proved = await client.proveRun(
    matCas,
    recorded,
    options.deferred !== undefined ? { deferred: options.deferred } : undefined,
  )
  const bundle = await wasiProcessProofBundle(matCas, proved.certificate)
  return {
    bundle,
    certificate: proved.certificate,
    run: describeRun(recorded.stated.run, recorded.fields),
    vkHex: proved.vkHex,
    vkFullHex: proved.vkFullHex,
    receiptHex: proved.receiptHex,
    sp1: proved.sp1,
    claimNote: (drvHash: string) => wasiProcessProofClaimNote(drvHash, proved.certificate),
  }
}

/**
 * Prove 1..64 runs on a warm SP1 prover worker and fold them into ONE constant-size recursive
 * `chronolog-wasi-process-batch-proof/v2` bundle (`wasi-sp1-aggregator`).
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
    recordedRuns.push(await recordRun(cas, matCas, spec, true))
  }
  const certificate = await client.proveRunsBatch(matCas, recordedRuns)
  const bundle = await wasiProcessBatchProofBundle(matCas, certificate)
  return {
    bundle,
    certificate,
    runs: recordedRuns.map(r => describeRun(r.stated.run, r.fields)),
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
    placeHex: '',
    byHex: '00'.repeat(32),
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

type LibraryProofOptions = NonNullable<Parameters<typeof verifyWasiProcessProof>[2]>

/** Whose translated programs a caller trusts, as Chronolog's verifier takes it, and one image by itself. */
export interface ProofTrust extends Omit<LibraryProofOptions, 'fuel' | 'expect' | 'place'> {
  trustedJetImage?: string
}
/** `expect`: fields the run has to have, byte for byte (`wasiProcessQuestion` makes those of a command). `place`: what the proof has to be for. */
export interface VerifyProcessProofOptions extends ProofTrust, Pick<LibraryProofOptions, 'expect' | 'place'> {}

function trustedBy<T extends ProofTrust>({ trustedJetImage, trustedJetImages, ...rest }: T) {
  const jets = [...(trustedJetImages ?? []), ...(trustedJetImage === undefined ? [] : [trustedJetImage])]
  return { ...rest, ...(jets.length === 0 ? {} : { trustedJetImages: new Set(jets) }) }
}

async function checked<T>(verify: Promise<T>): Promise<T> {
  try {
    return await verify
  } catch (error) {
    throw new Error(`ZK_PROOF_INVALID: ${(error as Error).message}`, { cause: error })
  }
}

/**
 * Verify a bundle with Chronolog's pinned verifier: that the pinned proof guest made this run
 * (docs/ZK_PROCESSES.md, "What verified means"). A jet
 * or Mode B SP1 proof is accepted only when its image/VK is trusted via `trustedJetImage`,
 * `trustedJetImages`, what members said in a log (`vkWords`, with `trustedVkSigners` and
 * `vkThreshold`), or `compileProofs` + `trustedVkBindings`. Returns the run as the certificate
 * shows it, with the bytes of its open fields and how far its proof system hides the others.
 */
export async function verifyProcessProof(bundle: string | object, options: VerifyProcessProofOptions = {}): Promise<DescribedRun & Pick<Awaited<ReturnType<typeof verifyWasiProcessProof>>, 'open' | 'hiding'>> {
  const { cas, certificate } = await loadBundleBlobs<WasiProcessProof>(bundle, ZK_PROOF_FORMAT)
  const { run, open, hiding } = await checked(verifyWasiProcessProof(cas, certificate, trustedBy(options)))
  return { ...describeRun(run.run, open), open, hiding }
}

export interface VerifyProcessBatchOptions extends Pick<ProofTrust, 'trustedJetImages' | 'vkWords' | 'trustedVkSigners' | 'vkThreshold'> {
  trustedAggregatorVks?: ReadonlySet<string>
}

/**
 * Verify a self-contained `chronolog-wasi-process-batch-proof/v2` recursive SP1 batch bundle with
 * the pinned `zk` command: Chronolog's check of a whole batch, that every entry's run is the one
 * the receipt names in its place. Which keys count besides the reference guest's is decided here.
 */
export async function verifyProcessBatchBundle(
  bundle: string | object,
  { trustedAggregatorVks, ...trust }: VerifyProcessBatchOptions = {},
): Promise<{ readonly statement: WasiProcessBatchStatement, readonly aggregatorVk: string }> {
  const { certificate } = await loadBundleBlobs<WasiProcessBatchProof>(bundle, ZK_BATCH_PROOF_FORMAT)
  const { aggregatorVk } = certificate, entries: readonly unknown[] = Array.isArray(certificate.entries) ? certificate.entries : []
  const vks = (entries as (WasiProcessBatchProof['entries'][number] | null)[])
    .flatMap(entry => entry?.engine === 'aot' && isPlainRecord(entry.sp1) && isTrustedSp1Build(entry.sp1, trust) ? [entry.sp1.vkHash] : [])
  const { stdout } = await runZkVerify(bundle, [
    ...(trustedAggregatorVks?.has(aggregatorVk) === true ? ['--aggregator-vk', image(aggregatorVk)] : []),
    ...(vks.length === 0 ? [] : ['--vk', [...new Set(vks.map(image))].join(',')]),
  ])
  const journal = /^verified batch \(\d+ runs\) (.*)\n$/u.exec(stdout)?.[1]
  if (journal === undefined) throw new Error('ZK_PROOF_INVALID: ' + stdout.trim())
  return { statement: parseWasiProcessBatchJournal(new TextEncoder().encode(journal)), aggregatorVk }
}

/**
 * Verify a self-contained `chronolog-wasi-process-chain-proof/v1` recursive multi-quantum chain
 * bundle via `verifyWasiProcessChainProof`, which takes only steps of the pinned guest unless
 * `trustedStepVks` names others.
 */
export async function verifyProcessChainBundle(
  bundle: string | object,
  options: Omit<NonNullable<Parameters<typeof verifyWasiProcessChainProof>[2]>, 'fuel'> = {},
): Promise<{ readonly statement: WasiProcessChainStatement }> {
  const { cas, certificate } = await loadBundleBlobs<WasiProcessChainProof>(bundle, ZK_CHAIN_PROOF_FORMAT)
  return { statement: await checked(verifyWasiProcessChainProof(cas, certificate, options)) }
}

/**
 * Verify a self-contained `chronolog-wasi-sp1-compile-proof/v1` proof-carrying Mode B compilation
 * bundle via `verifyWasiSp1CompileProof`.
 */
export async function verifyCompileProofBundle(
  bundle: string | object,
  options: Omit<NonNullable<Parameters<typeof verifyWasiSp1CompileProof>[2]>, 'fuel'> = {},
): Promise<{ readonly statement: WasiSp1CompileStatement }> {
  const { cas, certificate } = await loadBundleBlobs<WasiSp1CompileProof>(bundle, ZK_COMPILE_PROOF_FORMAT)
  return { statement: await checked(verifyWasiSp1CompileProof(cas, certificate, options)) }
}

/** An image or key that goes into the command's arguments. */
function image(hex: string): string {
  if (typeof hex !== 'string' || !HEX64.test(hex)) throw new Error('ZK_TRUSTED_IMAGE_INVALID')
  return hex
}

/** Runs `zk verify -`, the pinned `zk` command, on a bundle: what it wrote, or `ZK_PROOF_INVALID`. */
async function runZkVerify(bundle: string | object, flags: readonly string[], maxFuel = ZK_VERIFY_FUEL): Promise<{ stdout: string, usage: unknown }> {
  const { cas, matCas } = createMaterializerCas()
  const program = casRef((await putBlobDag(cas, zkWasm(), 'public')).hash)
  const ran = await executeWasiProcV3({
    cas: matCas, partition: 'public', context: {},
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxFuel, maxMemoryBytes: ZK_VERIFY_MEMORY },
    inputs: { args: ['zk', 'verify', '-', ...flags], stdin: typeof bundle === 'string' ? bundle : JSON.stringify(bundle) },
  })
  // The run's output is the plain JSON the command wrote
  const output = (ran.output as { exitCode: number, stdout: string, stderr: string, rejected?: string, usage: unknown })
  if (output.exitCode !== 0) throw new Error(`ZK_PROOF_INVALID: ${output.rejected ?? output.stderr.trim()}`)
  return output
}

/**
 * Verify a bundle the way the shell does: run `zk verify - --json` (the pinned `zk` command) as a
 * `wasi-proc-v3` process with the pinned verifier behind `chronolog_proc.zk_verify`, on the
 * default fuel budget. Returns the run as the command shows it, with its resource usage.
 */
export async function verifyProcessProofInProcess(bundle: string | object, { trustedJetImage, maxFuel }: { trustedJetImage?: string, maxFuel?: number } = {}): Promise<{ run: string, place: string, opened: Record<string, unknown>, usage: unknown }> {
  const { stdout, usage } = await runZkVerify(bundle, ['--json', ...(trustedJetImage === undefined ? [] : ['--jet-image', image(trustedJetImage)])], maxFuel)
  return { ...JSON.parse(stdout), usage }
}
