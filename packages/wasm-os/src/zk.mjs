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
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  executeWasiProcV3, putWasiProcessProof, runWasiProcessForProof, wasiProcessProofModule, verifyWasiProcessProof, wasiProcessProofBundle,
  WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE, RECEIPT_VERIFIER_SHA256, WASI_PROCESS_ZK_COMMAND_SHA256,
} from '@chronolog/materializer'
import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { optionalArtifactPath } from './optional-artifacts.mjs'

const run = promisify(execFile)

export const ZK_PROOF_FORMAT = 'chronolog-wasi-process-proof/v2'
export const ZK_WASM_PATH = optionalArtifactPath('wasm-os-tools', 'zk.wasm')
// The verifier ships with the pinned Chronolog release (its provenance manifest lists the digest
// the materializer pins), so it always matches the materializer that checks it.
export const ZK_VERIFIER_WASM_PATH = fileURLToPath(import.meta.resolve('@chronolog/peer-session/receipt-verifier.wasm'))
/**
 * The pinned `zk` command and verifier, built by Chronolog's `tools/build-wasi-process-proof.mjs`
 * (they embed the reference image id) and pinned by the vendored Chronolog release. Verification
 * never runs other bytes.
 */
export const ZK_WASM_SHA256 = WASI_PROCESS_ZK_COMMAND_SHA256
export const ZK_VERIFIER_SHA256 = RECEIPT_VERIFIER_SHA256
/** The default `wasi-proc-v3` budget: `zk verify` fits it through `chronolog_proc.zk_verify`. */
export const ZK_VERIFY_FUEL = 500_000_000
const ZK_VERIFY_MEMORY = 64 * 1024 * 1024

export class ZkProverUnavailableError extends Error {
  constructor(/** @type {string} */ message) {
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

const pinned = (/** @type {string} */ path, /** @type {string} */ sha256, /** @type {string} */ what) => {
  if (!existsSync(path)) throw new Error(`Missing ${path}; install @chronolog/wasm-os-tools`)
  const buf = readFileSync(path)
  if (createHash('sha256').update(buf).digest('hex') !== sha256) throw new Error(`ZK_${what}_MISMATCH`)
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}
/** @type {Uint8Array | undefined} */
let zkBytes
/** @type {Uint8Array | undefined} */
let verifierBytes
const zkWasm = () => (zkBytes ??= pinned(ZK_WASM_PATH, ZK_WASM_SHA256, 'COMMAND'))
/** The pinned process-proof verifier (Chronolog also refuses any other bytes). */
export const zkVerifierWasm = () => (verifierBytes ??= pinned(ZK_VERIFIER_WASM_PATH, ZK_VERIFIER_SHA256, 'VERIFIER'))

/** @type {Promise<Uint8Array> | null} */
let verifierLoad = null
/** The pinned verifier, read and checked when first asked for (a failed read is not kept). */
export function loadZkVerifier() {
  if (verifierBytes) return Promise.resolve(verifierBytes)
  return (verifierLoad ??= readFile(ZK_VERIFIER_WASM_PATH).then(buf => {
    if (createHash('sha256').update(buf).digest('hex') !== ZK_VERIFIER_SHA256) throw new Error('ZK_VERIFIER_MISMATCH')
    return (verifierBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
  }).catch(error => {
    verifierLoad = null
    throw error.code === 'ENOENT' ? new Error(`Missing ${ZK_VERIFIER_WASM_PATH}; install @chronolog/wasm-os-tools`) : error
  }))
}

/**
 * Session options that let this replica's derivations verify process proofs in-process: pass them
 * in `derive` (`LogApplicationSession.open({ derive: { policy, ...zkDeriveOptions() } })`), and the
 * shell's `/pkg/zk verify` answers through `chronolog_proc.zk_verify`. The verifier is read only
 * when a run first calls `zk_verify` or a process proof is adopted (`processProofs.loadVerifier`),
 * not at open. A replica that executes such a run without these options stops there with a host fault,
 * so every session that executes others' runs needs them. (A page passes `zkVerifierLoader` from
 * `zk-verifier.mjs`.)
 */
export function zkDeriveOptions(/** @type {{ trustedJetImages?: Iterable<string> }} */ { trustedJetImages } = {}) {
  return { processProofs: { loadVerifier: loadZkVerifier, ...(trustedJetImages ? { trustedJetImages: new Set(trustedJetImages) } : {}) } }
}

/**
 * @typedef {object} ProveProcessOptions
 * @property {Uint8Array} wasmBytes
 * @property {string[]} [args]
 * @property {Record<string, string>} [env]
 * @property {string} [cwd]
 * @property {Uint8Array} [stdin]
 * @property {number} [timeMs]
 * @property {string} [intentId]
 * @property {number} [maxFuel]
 * @property {number} [maxMemoryBytes]
 * @property {Parameters<typeof runWasiProcessForProof>[0]['salt']} [salt]
 * @property {boolean} [jet]
 * @property {string} [prover]
 * @property {string} workDir
 * @property {number} [po2]
 */
/**
 * Prove one command run. Returns the `chronolog-wasi-process-proof/v2` bundle (certificate and
 * blobs, what `zk verify` reads) and the prover's statistics. `jet: true` translates the module
 * ahead of time (wasm2c + clang to RV32IM, cached per module in `workDir/jets`) and proves on that
 * image; a run that starts a child process needs the reference image.
 */
export async function proveProcess(/** @type {ProveProcessOptions} */ {
  wasmBytes, args = [], env = {}, cwd = '/mnt', stdin = new Uint8Array(0), timeMs = 0,
  intentId = '0'.repeat(64), maxFuel = 1_000_000_000, maxMemoryBytes = 16 * 1024 * 1024, salt,
  jet = false, prover, workDir, po2,
}) {
  const binary = locateProver(prover)
  if (!(wasmBytes instanceof Uint8Array) || !workDir) throw new Error('ZK_PROVE_INPUT_INVALID')
  const dir = resolve(workDir)
  await mkdir(dir, { recursive: true })
  // Run once with Chronolog's runtime: the statement the proof must commit and the guest witness.
  /** @type {any} each vendored package declares its own ContentAddressedStore class */
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const program = casRef((await putBlobDag(cas, wasmBytes, 'public')).hash)
  const descriptor = { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxFuel, maxMemoryBytes }
  const inputs = { args, env, cwd, stdinBase64: Buffer.from(stdin).toString('base64'), timeMs, intentId }
  const recorded = await runWasiProcessForProof({ cas, descriptor, inputs, context: {}, partition: 'public', ...(salt ? { salt } : {}) })
  // What the proof is about: of a program that throws or catches, the plain module the runtime runs in its place
  await writeFile(join(dir, 'module.wasm'), wasiProcessProofModule(wasmBytes).bytes)
  await writeFile(join(dir, 'request.json'), JSON.stringify(recorded.input))
  const exec = (/** @type {string[]} */ argv) => run('nice', ['-n', '15', binary, ...argv], { maxBuffer: 64 * 1024 * 1024, env: { RISC0_PROVER: 'ipc', ...process.env } })
  const extra = []
  if (jet) {
    const { stdout: ref } = await exec(['ref', join(dir, 'module.wasm')])
    const jetDir = join(dir, 'jets', `${ref.trim().replace(/^cas:sha256-/u, '')}-${maxMemoryBytes}`)
    if (!existsSync(join(jetDir, 'jet.json'))) await exec(['jet-build', join(dir, 'module.wasm'), String(maxMemoryBytes), jetDir])
    extra.push('--jet', jetDir)
  }
  if (po2 !== undefined) extra.push('--po2', String(po2))
  const out = join(dir, 'out')
  const { stdout } = await exec(['prove', join(dir, 'request.json'), out, ...extra])
  const journal = await readFile(join(out, 'journal.json'), 'utf8')
  if (journal !== recorded.journal) throw new Error('ZK_PROOF_STATEMENT_MISMATCH: the prover committed another statement')
  const proof = JSON.parse(await readFile(join(out, 'proof.json'), 'utf8'))
  const certificate = await putWasiProcessProof(cas, {
    engine: proof.engine, image: proof.image, receipt: new Uint8Array(await readFile(join(out, 'receipt.bin'))), journal,
    executables: recorded.invocation.executables, output: recorded.output, reads: recorded.observed,
    ...(proof.jet === undefined ? {} : { jet: proof.jet }),
  })
  return { bundle: await wasiProcessProofBundle(cas, certificate), stats: JSON.parse(stdout.trim().split('\n').at(-1) ?? '') }
}

/** Parse a bundle and load its blobs into a fresh store, checking each against its reference. */
async function loadBundle(/** @type {string | object} */ bundle) {
  const parsed = typeof bundle === 'string' ? JSON.parse(bundle) : bundle
  if (parsed?.certificate?.format !== ZK_PROOF_FORMAT || typeof parsed.blobs !== 'object' || parsed.blobs === null) throw new Error('ZK_PROOF_FORMAT')
  /** @type {any} each vendored package declares its own ContentAddressedStore class */
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  for (const [ref, base64] of Object.entries(parsed.blobs)) {
    const { hash } = await putBlobDag(cas, new Uint8Array(Buffer.from(/** @type {string} */ (base64), 'base64')), 'public')
    if (casRef(hash) !== ref) throw new Error('ZK_PROOF_BLOB_MISMATCH')
  }
  return { cas, certificate: parsed.certificate }
}

/**
 * Verify a bundle with Chronolog's pinned verifier: that the pinned proof guest made this run. The
 * runtime can answer otherwise in known cases (docs/ZK_PROCESSES.md, "What verified means"). A jet proof is accepted only for a
 * `trustedJetImage` the caller vouches for (it rebuilt the jet or trusts the build record). With
 * `expect`, also binds the statement to a module (the blob root of Chronolog's `wasiProcessProofModule`
 * of the program) and the disclosed output to a stdout.
 * @param {string | object} bundle
 * @param {{ trustedJetImage?: string, expect?: { module?: string, stdout?: string } }} [options]
 * @returns {Promise<Pick<Awaited<ReturnType<typeof verifyWasiProcessProof>>, 'statement' | 'output' | 'reads'>>}
 */
export async function verifyProcessProof(bundle, { trustedJetImage, expect = {} } = {}) {
  const { cas, certificate } = await loadBundle(bundle)
  /** @type {Awaited<ReturnType<typeof verifyWasiProcessProof>>} */
  let verdict
  try {
    verdict = await verifyWasiProcessProof(cas, certificate, {
      verifierWasm: zkVerifierWasm(), ...(trustedJetImage ? { trustedJetImages: new Set([trustedJetImage]) } : {}),
    })
  } catch (error) {
    throw new Error(`ZK_PROOF_INVALID: ${/** @type {Error} */ (error).message}`, { cause: error })
  }
  if (expect.module !== undefined && verdict.statement.module !== expect.module) throw new Error('ZK_PROOF_MODULE_MISMATCH')
  if (expect.stdout !== undefined && /** @type {{ stdout?: string } | null | undefined} */ (verdict.output)?.stdout !== expect.stdout) throw new Error('ZK_PROOF_OUTPUT_MISMATCH')
  return { statement: verdict.statement, output: verdict.output, reads: verdict.reads }
}

/**
 * Verify a bundle the way the shell does: run `zk verify -` (the pinned `zk` command) as a
 * `wasi-proc-v3` process with the pinned verifier behind `chronolog_proc.zk_verify`, on the
 * default fuel budget. Returns the statement the command printed and its resource usage.
 * @param {string | object} bundle
 * @param {{ trustedJetImage?: string, maxFuel?: number }} [options]
 */
export async function verifyProcessProofInProcess(bundle, { trustedJetImage, maxFuel = ZK_VERIFY_FUEL } = {}) {
  const text = typeof bundle === 'string' ? bundle : JSON.stringify(bundle)
  /** @type {any} each vendored package declares its own ContentAddressedStore class */
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const program = casRef((await putBlobDag(cas, zkWasm(), 'public')).hash)
  const ran = await executeWasiProcV3({
    cas, partition: 'public', context: {}, zkVerifier: { verifierWasm: zkVerifierWasm() },
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxFuel, maxMemoryBytes: ZK_VERIFY_MEMORY },
    inputs: { args: ['zk', 'verify', '-', ...(trustedJetImage ? ['--jet-image', trustedJetImage] : [])], stdin: text },
  })
  // The run's output is the plain JSON the command wrote
  const output = /** @type {{ exitCode: number, stdout: string, stderr: string, rejected?: string, usage: unknown }} */ (ran.output)
  if (output.exitCode !== 0 || !output.stdout.startsWith('verified ')) {
    throw new Error(`ZK_PROOF_INVALID: ${output.rejected ?? output.stderr.trim()}`)
  }
  return { statement: JSON.parse(output.stdout.slice('verified '.length).trim()), usage: output.usage }
}
