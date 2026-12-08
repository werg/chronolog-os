import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bytesToHex, sha256Sync } from '../../os-runtime/src/bytes.mjs'
import { runWasiProcess, verifyJetEquivalence } from '@chronolog/materializer'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const CANONICAL_WASM_PATH = resolve(__dirname, '../target/wasm32-wasip1/release/chronolog-riscv-wasi.wasm')
export const NATIVE_JET_BIN_PATH = resolve(__dirname, '../target/release/chronolog-riscv-wasi')

export const GUEST_PROFILES = Object.freeze({
  'rv64gc-lp64d': 1,
  'rv32ima-soft': 2,
})

export function loadCanonicalRiscvWasm() {
  const bytes = new Uint8Array(readFileSync(CANONICAL_WASM_PATH))
  const hash = bytesToHex(sha256Sync(bytes))
  return { bytes, hash }
}

/** Encode the canonical binary stdin frame for `chronolog-riscv-wasi`. */
export function encodeStepRequest(req) {
  const profileByte = GUEST_PROFILES[req.profile ?? 'rv64gc-lp64d'] ?? 1
  const maxCycles = BigInt(req.maxCycles ?? 100_000)
  const ramSize = BigInt(req.ramSize ?? 4 * 1024 * 1024)
  const vmgenid = req.vmgenid ?? new Uint8Array(16)
  if (vmgenid.byteLength !== 16) throw new Error('VMGENID_MUST_BE_16_BYTES')
  const rngSeed = BigInt(req.rngSeed ?? 1)
  const advanceMtime = BigInt(req.advanceMtime ?? 0)
  const snapBytes = req.snapshot ?? new Uint8Array(0)
  const progBytes = req.program ?? new Uint8Array(0)
  const uartIn = req.uartInput ?? new Uint8Array(0)

  const total = 61 + snapBytes.byteLength + progBytes.byteLength + uartIn.byteLength
  const out = new Uint8Array(total)
  const dv = new DataView(out.buffer)
  out[0] = profileByte
  dv.setBigUint64(1, maxCycles, true)
  dv.setBigUint64(9, ramSize, true)
  out.set(vmgenid, 17)
  dv.setBigUint64(33, rngSeed, true)
  dv.setBigUint64(41, advanceMtime, true)
  dv.setUint32(49, snapBytes.byteLength, true)
  dv.setUint32(53, progBytes.byteLength, true)
  dv.setUint32(57, uartIn.byteLength, true)
  let off = 61
  out.set(snapBytes, off); off += snapBytes.byteLength
  out.set(progBytes, off); off += progBytes.byteLength
  out.set(uartIn, off)
  return out
}

/** Decode the canonical binary stdout frame returned by `chronolog-riscv-wasi`. */
export function decodeStepResponse(buf) {
  if (buf.byteLength < 49) throw new Error(`RISCV_BAD_RESPONSE_LEN:${buf.byteLength}`)
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const stopTag = buf[0]
  const arg0 = dv.getBigUint64(1, true)
  const arg1 = dv.getBigUint64(9, true)
  const mcycle = dv.getBigUint64(17, true)
  const mtime = dv.getBigUint64(25, true)
  const ramDigest = dv.getBigUint64(33, true)
  const uartLen = dv.getUint32(41, true)
  const snapLen = dv.getUint32(45, true)
  const uartOut = buf.slice(49, 49 + uartLen)
  const snapshot = buf.slice(49 + uartLen, 49 + uartLen + snapLen)

  const stopKinds = ['cycles', 'wfi', 'virtio9p', 'halted', 'fatal']
  const kind = stopKinds[stopTag] ?? 'fatal'
  return {
    stop: {
      kind,
      ...(kind === 'halted' ? { exitCode: Number(BigInt.asIntN(32, arg0)) } : {}),
      ...(kind === 'wfi' ? { wakeAtMtime: arg1 === 1n ? arg0 : null } : {}),
      ...(kind === 'virtio9p' ? { reqAddr: arg0, reqLen: Number(arg1) } : {}),
      ...(kind === 'fatal' ? { cause: arg0, tval: arg1 } : {}),
    },
    mcycle,
    mtime,
    ramDigest: ramDigest.toString(16).padStart(16, '0'),
    uartOut,
    snapshot,
  }
}

/**
 * Execute one deterministic RISC-V step through Chronolog's canonical `runWasiProcess` (`wasi-proc-v1`),
 * optionally accelerated via `jetRegistry` (with `auditMode: true` always running canonical WASM).
 */
export async function stepRiscvMachine(req, options = {}) {
  const { bytes: wasmBytes, hash: programHash } = options.wasm ?? loadCanonicalRiscvWasm()
  const stdin = encodeStepRequest(req)
  const res = await runWasiProcess({
    wasmBytes,
    programHash,
    intentId: options.intentId ?? 'riscv-step',
    authorTimestampMs: options.authorTimestampMs ?? 0,
    stdin,
    metering: options.metering ?? 'cooperative',
    sovereign: options.sovereign ?? false,
    maxFuel: options.maxFuel ?? 200_000_000,
    maxMemoryBytes: options.maxMemoryBytes ?? 128 * 1024 * 1024,
    jetRegistry: options.jetRegistry,
    auditMode: options.auditMode === true,
  })
  if (res.exitCode !== 0) {
    throw new Error(`RISCV_WASI_EXIT:${res.exitCode}`)
  }
  return {
    ...decodeStepResponse(res.stdout),
    viaJet: res.viaJet,
    usage: res.usage,
    programHash,
  }
}

/**
 * Build a conforming Native Rust Jet for `@chronolog/kernel`'s `JetRegistry`.
 * Runs the exact same Rust `chronolog-riscv-core` compiled natively for near-native speed,
 * while remaining 100% differentially verifiable against canonical `wasm32-wasip1`!
 */
export function createNativeRiscvJet(programHash) {
  if (!existsSync(NATIVE_JET_BIN_PATH)) {
    throw new Error(`NATIVE_RISCV_JET_MISSING:${NATIVE_JET_BIN_PATH}`)
  }
  return {
    jetId: 'chronolog-riscv-native-jet-v1',
    version: '0.1.0',
    programHash,
    profileId: 'wasi-proc-v1',
    invoke(wasiOptions) {
      const stdoutBuf = execFileSync(NATIVE_JET_BIN_PATH, [], {
        input: Buffer.from(wasiOptions.stdin ?? new Uint8Array(0)),
        maxBuffer: 32 * 1024 * 1024,
      })
      return {
        exitCode: 0,
        stdout: new Uint8Array(stdoutBuf.buffer, stdoutBuf.byteOffset, stdoutBuf.byteLength),
        stderr: new Uint8Array(0),
        files: {},
        committedPageRoots: {},
        usage: { wasmOps: 0, jsTicks: 0, sqlSteps: 0, pageReads: 0, pageWrites: 0, casBytes: stdoutBuf.byteLength, bytesHashed: 0, sigVerifies: 0 },
        viaJet: true,
      }
    },
  }
}

export { verifyJetEquivalence }
