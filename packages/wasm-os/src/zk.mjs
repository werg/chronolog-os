// SPDX-License-Identifier: MIT
//! Zero-knowledge process proofs for `wasi-proc-v3` commands (docs/ZK_PROCESSES.md).
//!
//! `proveProcess` is owner-run and off-reducer: it drives Chronolog's native RISC Zero prover
//! (`chronolog-wasi-prover`, from `proofs/wasi` of the Chronolog checkout) over one command run
//! in the provable `stdio/v1` profile (arguments, environment, stdin, stdout, stderr, exit code).
//! `verifyProcessProof` runs the `zk` WASI command, the same bytes the shell's `/pkg/zk` runs,
//! inside the deterministic Wasm sandbox, so a replica or a reducer can check a proof instead of
//! re-executing the command.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { runWasiProcess } from '@chronolog/materializer'
import { optionalArtifactPath } from './optional-artifacts.mjs'

const run = promisify(execFile)

export const ZK_PROOF_FORMAT = 'chronolog-wasi-process-proof/v1'
export const ZK_WASM_PATH = optionalArtifactPath('wasm-os-tools', 'zk.wasm')
/**
 * The pinned `zk` command, built by Chronolog's `tools/build-wasi-process-proof.mjs` from
 * `proofs/wasi/verifier` (it embeds the reference image id). Verification never runs other bytes.
 */
export const ZK_WASM_SHA256 = 'c597499527e5a8d5cb1bc9f461e412645f630968d3d148a2e94fb3c07e260165'
/** Fuel for one verification in the sandbox (one fuel = one metered instruction). */
export const ZK_VERIFY_FUEL = 2_000_000_000
const ZK_VERIFY_MEMORY = 256 * 1024 * 1024

export class ZkProverUnavailableError extends Error {
  constructor(message) {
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

/**
 * Prove one command run. Returns the `chronolog-wasi-process-proof/v1` certificate (with the
 * disclosed output) and the prover's statistics. `jet: true` translates the module ahead of
 * time (wasm2c + clang to RV32IM, cached per module in `workDir/jets`) and proves on that image.
 */
export async function proveProcess({
  wasmBytes, args = [], env = {}, cwd = '/mnt', stdin = new Uint8Array(0), timeMs = 0,
  intentId = '0'.repeat(64), maxFuel = 1_000_000_000, maxMemoryBytes = 16 * 1024 * 1024, salt,
  jet = false, prover, workDir, po2,
}) {
  const binary = locateProver(prover)
  if (!(wasmBytes instanceof Uint8Array) || !workDir) throw new Error('ZK_PROVE_INPUT_INVALID')
  const dir = resolve(workDir)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'module.wasm'), wasmBytes)
  const request = {
    module: 'module.wasm', args, env, cwd, stdinBase64: Buffer.from(stdin).toString('base64'), timeMs, intentId,
    maxFuel, maxMemoryBytes, ...(salt ? { saltHex: Buffer.from(salt).toString('hex') } : {}),
  }
  await writeFile(join(dir, 'request.json'), JSON.stringify(request))
  const exec = (argv) => run(binary, argv, { maxBuffer: 64 * 1024 * 1024, env: { RISC0_PROVER: 'ipc', ...process.env } })
  const extra = []
  if (jet) {
    const { stdout: ref } = await exec(['ref', join(dir, 'module.wasm')])
    const jetDir = join(dir, 'jets', `${ref.trim().replace(/^cas:sha256-/u, '')}-${maxMemoryBytes}`)
    if (!existsSync(join(jetDir, 'jet.json'))) await exec(['jet-build', join(dir, 'module.wasm'), String(maxMemoryBytes), jetDir])
    extra.push('--jet', jetDir)
  }
  if (po2 !== undefined) extra.push('--po2', String(po2))
  const { stdout } = await exec(['prove', join(dir, 'request.json'), join(dir, 'out'), ...extra])
  const certificate = JSON.parse(await readFile(join(dir, 'out', 'proof.json'), 'utf8'))
  if (certificate.format !== ZK_PROOF_FORMAT) throw new Error('ZK_PROOF_FORMAT')
  return { certificate, stats: JSON.parse(stdout.trim().split('\n').at(-1)) }
}

let zkBytes
function zkWasm() {
  if (!zkBytes) {
    if (!existsSync(ZK_WASM_PATH)) throw new Error(`Missing ${ZK_WASM_PATH}; install @chronolog/wasm-os-tools`)
    const buf = readFileSync(ZK_WASM_PATH)
    if (createHash('sha256').update(buf).digest('hex') !== ZK_WASM_SHA256) throw new Error('ZK_VERIFIER_MISMATCH')
    zkBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  return zkBytes
}

/**
 * Verify a certificate with the `zk` WASI command in the metered sandbox. A jet proof is
 * accepted only for a `trustedJetImage` the caller vouches for (it rebuilt the jet or trusts
 * the build record). With `expect`, also binds the statement to a module and output.
 */
export async function verifyProcessProof(certificate, { trustedJetImage, expect = {}, maxFuel = ZK_VERIFY_FUEL } = {}) {
  const text = typeof certificate === 'string' ? certificate : JSON.stringify(certificate)
  const args = ['zk', 'verify', '-', ...(trustedJetImage ? ['--jet-image', trustedJetImage] : [])]
  const result = await runWasiProcess({
    wasmBytes: zkWasm(), args, stdin: new TextEncoder().encode(text), intentId: 'zk-verify', authorTimestampMs: 0,
    metering: 'bytecode', sovereign: true, maxFuel, maxMemoryBytes: ZK_VERIFY_MEMORY,
  })
  const out = new TextDecoder().decode(result.stdout)
  if (result.exitCode !== 0 || !out.startsWith('verified ')) {
    throw new Error(`ZK_PROOF_INVALID: ${new TextDecoder().decode(result.stderr).trim()}`)
  }
  const statement = JSON.parse(out.slice('verified '.length).trim())
  if (expect.module !== undefined && statement.module !== expect.module) throw new Error('ZK_PROOF_MODULE_MISMATCH')
  const cert = typeof certificate === 'string' ? JSON.parse(certificate) : certificate
  const output = cert.outputJson === undefined ? undefined : JSON.parse(cert.outputJson)
  if (expect.stdout !== undefined && output?.stdout !== expect.stdout) throw new Error('ZK_PROOF_OUTPUT_MISMATCH')
  return { statement, output, usage: result.usage }
}
