// SPDX-License-Identifier: MIT
//! Proofs of `wasi-proc-v3` command runs (docs/ZK_PROCESSES.md).
//!
//! `proveProcess` runs a command once with Chronolog's runtime (`runWasiProcessForProof`) and proves
//! that run with Chronolog's Wasm-native prover. The result is a self-contained
//! `chronolog-wasi-process-proof/v3` bundle: the certificate, its proof, and the run, of which the
//! proof shows only the name. The prover on this thread takes only programs that use their arguments,
//! standard input and the two outputs. With the machine's own prover (`prover`) a run may use files,
//! packages and processes.
//!
//! `verifyProcessProof` checks a bundle with Chronolog's pinned checker. `verifyProcessProofInProcess`
//! runs the `zk` WASI command, the same bytes the shell's `/pkg/zk` runs, as a `wasi-proc-v3` process
//! whose `chronolog_proc.zk_verify_module` call runs the checker for a fixed charge.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  adoptWasiProcessProof,
  checkWasmNative,
  executeWasiProcV3,
  parseModuleRoots,
  proveWasmNative,
  putWasiProcessProof,
  readWasiProcV3Descriptor,
  runWasiProcessForProof,
  validateWasiProcV3Reads,
  verifyWasiProcessProof,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
  WASI_PROCESS_PROOF_FORMAT,
  WASI_PROCESS_ZK_COMMAND_SHA256,
  wasiProcessFuel,
  wasiProcessOutput,
  wasiProcessProofBundle,
  wasiProcessReads,
  wasmNativeAsk,
  type ModuleRoots,
  type OpenFields,
  type WasiProcessProof,
  type WasiProcessRun,
} from '@chronolog/materializer'
import { checkWasmNativeWith, proveWasmNativeWith } from '@chronolog/materializer/native-prover'
import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import type { ContentAddressedStore as KernelCas } from '@chronolog/peer-session/kernel'
import { optionalArtifactPath } from './optional-artifacts.ts'
import { PREINSTALLED_DIR } from './os.ts'
import { answersOfRecord, outputRootOf, putBundleContent, readRunBundle, storeOfBundle, verdictOn, type RunCheck } from './run-record.ts'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export const ZK_PROOF_FORMAT = WASI_PROCESS_PROOF_FORMAT

export const ZK_WASM_PATH = optionalArtifactPath('wasm-os-tools', 'zk.wasm')
/** The pinned `zk` command, built by Chronolog's `tools/build-wasm-native-checker.ts`. Verification never runs other bytes. */
export const ZK_WASM_SHA256 = WASI_PROCESS_ZK_COMMAND_SHA256
/** The default `wasi-proc-v3` budget: `zk verify` fits it through `chronolog_proc.zk_verify_module`. */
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

const zkWasm = (() => {
  let bytes: Uint8Array | undefined
  return () => {
    if (bytes) return bytes
    if (!existsSync(ZK_WASM_PATH)) throw new Error(`Missing ${ZK_WASM_PATH}; install @chronolog/wasm-os-tools`)
    const read = readFileSync(ZK_WASM_PATH)
    if (createHash('sha256').update(read).digest('hex') !== ZK_WASM_SHA256) throw new Error('ZK_COMMAND_MISMATCH')
    return (bytes = new Uint8Array(read.buffer, read.byteOffset, read.byteLength))
  }
})()

/** A run as its certificate shows it, in the runtime's own terms. What is missing, whoever proved the run keeps to themselves. */
export interface DescribedRun {
  /** The run's name: all that a proof shows. */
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
  /**
   * The path of this machine's `chronolog-wasm-native-prover` (Chronolog's `proofs/wasm-native/native`, built with
   * cargo). Without it the prover on this thread is asked, which takes less.
   */
  prover?: string
}

/** Runs a command, or a recorded run again, with Chronolog's runtime: the run its proof must name. */
async function recordRun(cas: ContentAddressedStore, matCas: MatCas, spec: RunSpec): Promise<WasiProcessRun> {
  const {
    wasmBytes, args = [], env = {}, cwd = '/mnt', stdin = new Uint8Array(0), timeMs = 0,
    intentId = '0'.repeat(64), maxFuel = 1_000_000_000, maxMemoryBytes = 16 * 1024 * 1024,
    salt, place, context = {}, partition = 'public',
  } = spec
  const as = { ...(salt !== undefined ? { salt } : {}), ...(place !== undefined ? { place } : {}) }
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
  return runWasiProcessForProof({ cas: matCas, descriptor, inputs, context, partition, ...as })
}

/** The module that the proof is about: of a program that throws or catches, the plain one the runtime runs in its place. */
const moduleOf = (run: WasiProcessRun) => new Uint8Array(Buffer.from(run.input.module.slice('base64:'.length), 'base64'))

/**
 * Whether this run can be proved, in seconds: runs it, and has the prover run it too without making
 * the proof. Returns the run as a proof would show it, or throws `WASI_PROCESS_NOT_PROVABLE`,
 * `WASM_NATIVE_NO_PROOF` or `WASM_NATIVE_TOO_LARGE` with the reason.
 */
export async function checkProvable(spec: RunSpec): Promise<DescribedRun> {
  const { cas, matCas } = createMaterializerCas()
  const recorded = await recordRun(cas, matCas, spec)
  if (spec.prover === undefined) await checkWasmNative(wasmNativeAsk(recorded, moduleOf(recorded)))
  else await checkWasmNativeWith(spec.prover, recorded, { workDir: tmpdir() })
  return describeRun(recorded.stated.run, recorded.fields)
}

export interface ProveProcessOptions extends RunSpec {
  /** The fields that the certificate shows: by default all but the input. A run with a `salt` has to say which, `program` among them. */
  open?: OpenRunFields
}

/**
 * Prove one command run. Returns the `chronolog-wasi-process-proof/v3` bundle (certificate and
 * blobs, what `zk verify` reads) and the run as the bundle's owner knows it. On this thread proving
 * takes seconds to a minute and up to 3 GB of memory; with `prover` up to many minutes and more.
 */
export async function proveProcess({ open, ...spec }: ProveProcessOptions) {
  const { cas, matCas } = createMaterializerCas()
  const recorded = await recordRun(cas, matCas, spec)
  const certify = ({ proof, modules }: { proof: Uint8Array, modules?: Parameters<typeof putWasiProcessProof>[1]['modules'] }) =>
    putWasiProcessProof(matCas, { proof, run: recorded, ...(modules === undefined ? {} : { modules }), ...(open === undefined ? {} : { open }) })
  // A certificate that cannot be made is refused here, not after the proving
  await certify({ proof: new Uint8Array() })
  const proved = spec.prover === undefined
    ? await proveHere(recorded)
    : await proveWasmNativeWith(spec.prover, recorded, matCas, { workDir: tmpdir() })
  return {
    bundle: await wasiProcessProofBundle(matCas, await certify(proved)),
    run: describeRun(recorded.stated.run, recorded.fields),
  }
}

async function proveHere(recorded: WasiProcessRun): Promise<{ proof: Uint8Array }> {
  const proved = await proveWasmNative(wasmNativeAsk(recorded, moduleOf(recorded)))
  // The prover ran the program itself
  if (!Buffer.from(proved.run).equals(recorded.stated.run)) throw new Error('ZK_PROOF_RUN_MISMATCH: the prover proved another run')
  return { proof: proved.proof }
}

/** Parse a bundle and load every blob into a fresh store, checking each against its CAS ref. */
async function loadBundle(bundle: string | object, into?: ContentAddressedStore): Promise<{ cas: MatCas, certificate: WasiProcessProof }> {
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
    || parsed.certificate.format !== ZK_PROOF_FORMAT
    || !isPlainRecord(parsed.blobs)
  ) {
    throw new Error('ZK_PROOF_FORMAT')
  }
  const { cas, matCas } = createMaterializerCas(into)
  const blobEntries = Object.entries(parsed.blobs)
  await Promise.all(blobEntries.map(async ([ref, base64]) => {
    if (typeof base64 !== 'string') throw new Error('ZK_PROOF_FORMAT')
    const bytes = new Uint8Array(Buffer.from(base64, 'base64'))
    const { hash } = await putBlobDag(cas, bytes, 'public')
    if (casRef(hash) !== ref) throw new Error('ZK_PROOF_BLOB_MISMATCH')
  }))
  return { cas: matCas, certificate: parsed.certificate as unknown as WasiProcessProof }
}

type LibraryProofOptions = NonNullable<Parameters<typeof verifyWasiProcessProof>[2]>

/** What a caller trusts beside the checker: hidden programs, and roots of modules too large for it. */
export type ProofTrust = Pick<LibraryProofOptions, 'hiddenPrograms' | 'moduleRoots'>
const moduleRootsMemo = new Map<string, { mtimeMs: number, size: number, roots: ModuleRoots }>()
/**
 * The list by which a device knows the image's larger programs and libraries when it checks a proof (Chronolog's
 * `moduleRoots`), from the image in `dir`: without it a proof of a shell, Node.js or CPython is refused. It is trusted
 * like the checker, so it comes with the image and never from a log. A session takes it as
 * `derive.processProofs.moduleRoots`. Undefined where the image has none.
 */
export function imageModuleRoots(dir = PREINSTALLED_DIR): ModuleRoots | undefined {
  const path = join(dir, 'module-roots.txt')
  if (!existsSync(path)) {
    moduleRootsMemo.delete(path)
    return undefined
  }
  const st = statSync(path)
  const cached = moduleRootsMemo.get(path)
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.roots
  const roots = parseModuleRoots(readFileSync(path, 'utf8'))
  moduleRootsMemo.set(path, { mtimeMs: st.mtimeMs, size: st.size, roots })
  return roots
}

/** What the caller trusts, and the image's list where they name none. */
function withImageRoots<T extends ProofTrust>(trust: T): T {
  const moduleRoots = trust.moduleRoots ?? imageModuleRoots()
  return moduleRoots === undefined ? trust : { ...trust, moduleRoots }
}

/** `expect`: fields the run has to have, byte for byte (`wasiProcessQuestion` makes those of a command). `place`: what the proof has to be for. */
export interface VerifyProcessProofOptions extends Pick<LibraryProofOptions, 'hiddenPrograms' | 'moduleRoots' | 'expect' | 'place'> {}

/**
 * What a proof says about a recorded run, without running it: `confirmed` when the proof is of this
 * record and its outcome is the claimed one. A proof of anything else throws. It takes the record,
 * its program and the drive entries the run looked up; no part of a drive's files.
 */
export async function checkRunProof(value: unknown, proof: string | object, { known, ...trust }: Pick<VerifyProcessProofOptions, 'hiddenPrograms' | 'moduleRoots' | 'place'> & { known?: KernelCas } = {}): Promise<RunCheck> {
  const bundle = readRunBundle(value), { record } = bundle
  const cas = await storeOfBundle(bundle, known)
  const { cas: matCas, certificate } = await loadBundle(proof, cas as unknown as ContentAddressedStore)
  return verdictOn(bundle, async () => {
    const descriptor = await readWasiProcV3Descriptor(matCas, record.fn, 'any')
    const { output, observed } = await adoptWasiProcessProof(matCas, 'any', descriptor, record.inputs, certificate, withImageRoots(trust))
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
 * Verify a bundle with Chronolog's pinned checker (docs/ZK_PROCESSES.md, "What verified means").
 * Returns the run as the certificate shows it, with the bytes of its open fields.
 */
export async function verifyProcessProof(bundle: string | object, options: VerifyProcessProofOptions = {}): Promise<DescribedRun & { readonly open: OpenFields }> {
  const { cas, certificate } = await loadBundle(bundle)
  const { run, open } = await verifyWasiProcessProof(cas, certificate, withImageRoots(options)).catch((error: unknown) => {
    throw new Error(`ZK_PROOF_INVALID: ${(error as Error).message}`, { cause: error })
  })
  return { ...describeRun(run.run, open), open }
}

/**
 * Verify a bundle the way the shell does: run `zk verify - --json` (the pinned `zk` command) as a
 * `wasi-proc-v3` process on the default fuel budget. `trust`: what a hidden program is known by.
 * Returns the run as the command shows it, with its resource usage.
 */
export async function verifyProcessProofInProcess(bundle: string | object, { trust, maxFuel = ZK_VERIFY_FUEL }: { trust?: string, maxFuel?: number } = {}): Promise<{ run: string, place: string, opened: Record<string, unknown>, usage: unknown }> {
  const { cas, matCas } = createMaterializerCas()
  const program = casRef((await putBlobDag(cas, zkWasm(), 'public')).hash)
  const ran = await executeWasiProcV3({
    cas: matCas, partition: 'public', context: {},
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxFuel, maxMemoryBytes: ZK_VERIFY_MEMORY },
    inputs: { args: ['zk', 'verify', '-', '--json', ...(trust === undefined ? [] : ['--trust', trust])], stdin: typeof bundle === 'string' ? bundle : JSON.stringify(bundle) },
  })
  // The run's output is the plain JSON the command wrote
  const { exitCode, stdout, stderr, rejected, usage } = ran.output as { exitCode: number, stdout: string, stderr: string, rejected?: string, usage: unknown }
  if (exitCode !== 0) throw new Error(`ZK_PROOF_INVALID: ${rejected ?? stderr.trim()}`)
  return { ...JSON.parse(stdout), usage }
}
