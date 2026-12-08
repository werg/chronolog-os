import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bytesToHex, decodeUtf8, sha256Sync, utf8 } from '../../os-runtime/src/bytes.mjs'
import { runWasiProcess, verifyJetEquivalence } from '@chronolog/materializer'
import { MerklePageFile } from '@chronolog/records'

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
  const baseProfile = GUEST_PROFILES[req.profile ?? 'rv64gc-lp64d'] ?? 1
  const profileByte = baseProfile | (req.usePages ? 0x80 : 0)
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
export function decodeStepResponse(buf, { expectRamRoot = false, parseDirtyPages = false } = {}) {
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
  let off = 49
  const uartOut = buf.slice(off, off + uartLen); off += uartLen
  const snapshot = buf.slice(off, off + snapLen); off += snapLen

  let ramRoot = null
  if (expectRamRoot && buf.byteLength >= off + 64) {
    ramRoot = decodeUtf8(buf.subarray(off, off + 64))
    off += 64
  }

  let dirtyPages = null
  if (parseDirtyPages && buf.byteLength >= off + 4) {
    const count = dv.getUint32(off, true); off += 4
    dirtyPages = []
    for (let i = 0; i < count; i++) {
      const pageIndex = dv.getUint32(off, true); off += 4
      const bytes = buf.slice(off, off + 65536); off += 65536
      dirtyPages.push({ pageIndex, bytes })
    }
  }

  const stopKinds = ['cycles', 'wfi', 'virtio9p', 'halted', 'fatal', 'virtioMmio9p', 'virtioMmioVsock']
  const kind = stopKinds[stopTag] ?? 'fatal'
  return {
    stop: {
      kind,
      ...(kind === 'halted' ? { exitCode: Number(BigInt.asIntN(32, arg0)) } : {}),
      ...(kind === 'wfi' ? { wakeAtMtime: arg1 === 1n ? arg0 : null } : {}),
      ...(kind === 'virtio9p' ? { reqAddr: arg0, reqLen: Number(arg1) } : {}),
      ...(kind === 'virtioMmio9p' ? { reqLen: Number(arg0) } : {}),
      ...(kind === 'virtioMmioVsock' ? { pendingTx: Number(arg0) } : {}),
      ...(kind === 'fatal' ? { cause: arg0, tval: arg1 } : {}),
    },
    mcycle,
    mtime,
    ramDigest: ramDigest.toString(16).padStart(16, '0'),
    uartOut,
    snapshot,
    ...(ramRoot !== null ? { ramRoot } : {}),
    ...(dirtyPages !== null ? { dirtyPages } : {}),
  }
}

/**
 * Execute one deterministic RISC-V step through Chronolog's canonical `runWasiProcess` (`wasi-proc-v1`),
 * optionally backed by persistent 64 KiB `chronolog_pages` (`cas` + `ramRoot`) and/or accelerated via
 * `jetRegistry` (with `auditMode: true` always running canonical WASM).
 */
export async function stepRiscvMachine(req, options = {}) {
  const { bytes: wasmBytes, hash: programHash } = options.wasm ?? loadCanonicalRiscvWasm()
  const usePages = Boolean(options.cas && options.usePages !== false)
  const stdin = encodeStepRequest({ ...req, usePages })
  const res = await runWasiProcess({
    wasmBytes,
    programHash,
    intentId: options.intentId ?? 'riscv-step',
    authorTimestampMs: options.authorTimestampMs ?? 0,
    stdin,
    ...(usePages ? { cas: options.cas, pageRoots: [options.ramRoot ?? null] } : {}),
    metering: options.metering ?? 'cooperative',
    sovereign: options.sovereign ?? false,
    maxFuel: options.maxFuel ?? 200_000_000,
    maxMemoryBytes: options.maxMemoryBytes ?? 128 * 1024 * 1024,
    jetRegistry: usePages ? undefined : options.jetRegistry,
    auditMode: options.auditMode === true,
  })
  if (res.exitCode !== 0) {
    throw new Error(`RISCV_WASI_EXIT:${res.exitCode}`)
  }
  const decoded = decodeStepResponse(res.stdout, { expectRamRoot: usePages })
  const committedRoot = decoded.ramRoot ?? res.committedPageRoots?.[1] ?? null
  return {
    ...decoded,
    ...(committedRoot !== null ? { ramRoot: committedRoot } : {}),
    viaJet: res.viaJet,
    usage: res.usage,
    programHash,
  }
}

/**
 * Single-shot Native Rust Jet for `@chronolog/kernel`'s `JetRegistry` (stateless verification).
 */
export function createNativeRiscvJet(programHash) {
  if (!existsSync(NATIVE_JET_BIN_PATH)) {
    throw new Error(`NATIVE_RISCV_JET_MISSING:${NATIVE_JET_BIN_PATH}`)
  }
  return {
    jetId: 'chronolog-riscv-native-jet-v1',
    version: '0.2.0',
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

/**
 * Persistent long-lived native pipe-Jet (`chronolog-riscv-wasi --daemon`).
 * Eliminates per-step process spawn overhead for interactive Linux execution while committing
 * exact dirty 64 KiB pages into Chronolog's `MerklePageFile` (bit-identical `ramRoot` to WASM!).
 */
export class PersistentNativeRiscvJet {
  constructor() {
    if (!existsSync(NATIVE_JET_BIN_PATH)) {
      throw new Error(`NATIVE_RISCV_JET_MISSING:${NATIVE_JET_BIN_PATH}`)
    }
    this._proc = spawn(NATIVE_JET_BIN_PATH, ['--daemon'], { stdio: ['pipe', 'pipe', 'inherit'] })
    this._chunks = []
    this._bufferedBytes = 0
    this._expectedLen = -1
    this._waiters = []
    this._closed = false
    this._proc.stdout.on('data', chunk => {
      this._chunks.push(chunk)
      this._bufferedBytes += chunk.length
      this._drain()
    })
    this._proc.on('exit', () => {
      this._closed = true
      while (this._waiters.length > 0) {
        this._waiters.shift().reject(new Error('RISCV_DAEMON_EXITED'))
      }
    })
  }

  _drain() {
    while (this._waiters.length > 0) {
      if (this._expectedLen < 0) {
        if (this._bufferedBytes < 4) break
        if (this._chunks[0].length < 4) {
          this._chunks = [Buffer.concat(this._chunks, this._bufferedBytes)]
        }
        this._expectedLen = this._chunks[0].readUInt32LE(0)
      }
      if (this._bufferedBytes < 4 + this._expectedLen) break
      const full = this._chunks.length === 1 ? this._chunks[0] : Buffer.concat(this._chunks, this._bufferedBytes)
      const len = this._expectedLen
      const frame = new Uint8Array(full.subarray(4, 4 + len))
      const rem = full.subarray(4 + len)
      this._chunks = rem.length > 0 ? [rem] : []
      this._bufferedBytes = rem.length
      this._expectedLen = -1
      this._waiters.shift().resolve(frame)
    }
  }

  _call(cmd, payload) {
    if (this._closed) return Promise.reject(new Error('RISCV_DAEMON_CLOSED'))
    const header = Buffer.alloc(5)
    header.writeUInt32LE(1 + payload.byteLength, 0)
    header[4] = cmd
    this._proc.stdin.write(header)
    if (payload.byteLength > 0) this._proc.stdin.write(Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength))
    return new Promise((resolve, reject) => {
      this._waiters.push({ resolve, reject })
      this._drain()
    })
  }

  async init({ profile = 'rv64gc-lp64d', ramSize = 64 * 1024 * 1024, vmgenid = new Uint8Array(16), rngSeed = 1n, snapshot = new Uint8Array(0) } = {}) {
    const out = new Uint8Array(37 + snapshot.byteLength)
    const dv = new DataView(out.buffer)
    out[0] = GUEST_PROFILES[profile] ?? 1
    dv.setBigUint64(1, BigInt(ramSize), true)
    out.set(vmgenid, 9)
    dv.setBigUint64(25, BigInt(rngSeed), true)
    dv.setUint32(33, snapshot.byteLength, true)
    out.set(snapshot, 37)
    await this._call(1, out)
  }

  async loadMem(addr, data) {
    const out = new Uint8Array(8 + data.byteLength)
    new DataView(out.buffer).setBigUint64(0, BigInt(addr), true)
    out.set(data, 8)
    await this._call(2, out)
  }

  async readMem(addr, len) {
    const out = new Uint8Array(12)
    const dv = new DataView(out.buffer)
    dv.setBigUint64(0, BigInt(addr), true)
    dv.setUint32(8, len, true)
    return this._call(4, out)
  }

  async complete9p(respBytes) {
    await this._call(5, respBytes)
  }

  async readMmio9pRequest() {
    return this._call(6, new Uint8Array(0))
  }

  async bootLinux({ fwJump, kernelImage, initrd = new Uint8Array(0), bootargs = 'console=ttyS0 earlycon=sbi rdinit=/init' }) {
    const argsBytes = new TextEncoder().encode(bootargs)
    const out = new Uint8Array(16 + fwJump.byteLength + kernelImage.byteLength + initrd.byteLength + argsBytes.byteLength)
    const dv = new DataView(out.buffer)
    dv.setUint32(0, fwJump.byteLength, true)
    dv.setUint32(4, kernelImage.byteLength, true)
    dv.setUint32(8, initrd.byteLength, true)
    dv.setUint32(12, argsBytes.byteLength, true)
    let p = 16
    out.set(fwJump, p); p += fwJump.byteLength
    out.set(kernelImage, p); p += kernelImage.byteLength
    out.set(initrd, p); p += initrd.byteLength
    out.set(argsBytes, p)
    await this._call(7, out)
  }

  async readGpuScanout() {
    const resp = await this._call(8, new Uint8Array(0))
    const dv = new DataView(resp.buffer, resp.byteOffset, resp.byteLength)
    const width = dv.getUint32(0, true)
    const height = dv.getUint32(4, true)
    const frameSeq = dv.getBigUint64(8, true)
    return { width, height, frameSeq, bgra: resp.slice(16) }
  }

  async consoleWrite(bytes) {
    await this._call(9, bytes)
  }

  async consoleResize(cols, rows) {
    const out = new Uint8Array(4)
    const dv = new DataView(out.buffer)
    dv.setUint16(0, cols & 0xffff, true)
    dv.setUint16(2, rows & 0xffff, true)
    await this._call(10, out)
  }

  async consoleDrain() {
    return this._call(11, new Uint8Array(0))
  }

  async vsockPushRx(packetBytes) {
    await this._call(12, packetBytes)
  }

  async vsockDrainTx() {
    const resp = await this._call(13, new Uint8Array(0))
    const dv = new DataView(resp.buffer, resp.byteOffset, resp.byteLength)
    const count = dv.getUint32(0, true)
    const packets = []
    let off = 4
    for (let i = 0; i < count; i++) {
      const len = dv.getUint32(off, true); off += 4
      packets.push(resp.slice(off, off + len)); off += len
    }
    return packets
  }

  async activateFork(vmgenid, rngSeed) {
    if (vmgenid.byteLength !== 16) throw new Error('VMGENID_MUST_BE_16_BYTES')
    const out = new Uint8Array(24)
    out.set(vmgenid, 0)
    new DataView(out.buffer).setBigUint64(16, BigInt(rngSeed), true)
    await this._call(14, out)
  }

  /**
   * Instant restore from a verifiable Chronolog CAS snapshot (`deviceSnapRoot` + 64 KiB `MerklePageFile` `ramRoot`)
   * without rebooting OpenSBI or Linux!
   */
  async restoreFromCasSnapshot({ cas, deviceSnapRoot, ramRoot, ramSize = 64 * 1024 * 1024, partition = 'public' }) {
    const snapNode = await cas.get(deviceSnapRoot, partition)
    if (!snapNode) throw new Error(`GOLDEN_SNAP_MISSING:${deviceSnapRoot}`)
    await this.init({ profile: 'rv64gc-lp64d', ramSize, snapshot: snapNode.bytes })
    const pf = new MerklePageFile({
      dbRoot: ramRoot,
      cas,
      partition,
      allowedReadPartitions: partition === 'public' ? ['public'] : [partition, 'public'],
      pageSize: 65536,
    })
    const totalPages = Math.ceil(pf.byteLength / 65536)
    const buf = new Uint8Array(65536)
    for (let p = 0; p < totalPages; p++) {
      if (pf.readInto(p * 65536, buf)) {
        // Only send non-zero 64 KiB pages into guest RAM (sparse zero pages stay unallocated)
        let nonZero = false
        for (let i = 0; i < 65536; i++) {
          if (buf[i] !== 0) { nonZero = true; break }
        }
        if (nonZero) {
          await this.loadMem(0x8000_0000n + BigInt(p) * 65536n, buf)
        }
      }
    }
  }

  /**
   * Step the persistent native VM; when `cas` is provided, flushes ONLY dirty 64 KiB pages into
   * `MerklePageFile` and returns the canonical `ramRoot`!
   */
  async step({ maxCycles = 1_000_000, advanceMtime = 0n, uartInput = new Uint8Array(0), cas = null, ramRoot = null, partition = 'public' } = {}) {
    const exportDirty = cas !== null
    const out = new Uint8Array(21 + uartInput.byteLength)
    const dv = new DataView(out.buffer)
    dv.setBigUint64(0, BigInt(maxCycles), true)
    dv.setBigUint64(8, BigInt(advanceMtime), true)
    out[16] = exportDirty ? 1 : 0
    dv.setUint32(17, uartInput.byteLength, true)
    out.set(uartInput, 21)
    const resp = await this._call(3, out)
    const decoded = decodeStepResponse(resp, { parseDirtyPages: exportDirty })
    let nextRamRoot = ramRoot
    if (exportDirty && decoded.dirtyPages && decoded.dirtyPages.length > 0) {
      const pf = new MerklePageFile({
        dbRoot: ramRoot,
        cas,
        partition,
        allowedReadPartitions: partition === 'public' ? ['public'] : [partition, 'public'],
        pageSize: 65536,
      })
      for (const p of decoded.dirtyPages) {
        pf.writeFrom(p.pageIndex * 65536, p.bytes)
      }
      nextRamRoot = pf.commit()
    }
    return {
      ...decoded,
      ...(nextRamRoot !== null ? { ramRoot: nextRamRoot } : {}),
      viaJet: true,
    }
  }

  close() {
    if (!this._closed) {
      this._closed = true
      this._proc.stdin.end()
      this._proc.kill()
    }
  }
}

/**
 * Save a unified, content-addressed `chronolog-machine-checkpoint/v1` CAS node linking:
 * - `deviceSnapRoot` (`CRVSNP04`: CPU/CSRs/PMP/CLINT/PLIC/UART/VirtIO-9P-inflight/VirtIO-GPU)
 * - `ramRoot` (64 KiB `MerklePageFile` sparse guest RAM)
 * - `bridgeState` (`Virtio9pVfsBridge`: open fids, readSet, unlinked orphans, locks, staged overlay)
 */
export async function saveMachineCheckpoint({
  cas,
  deviceSnapBytes,
  ramRoot = null,
  ramSize = 64 * 1024 * 1024,
  bridge = null,
  partition = 'public',
  metadata = null,
}) {
  const deviceSnapRoot = await cas.put(deviceSnapBytes, [], partition)
  const links = [deviceSnapRoot]
  if (ramRoot) links.push(ramRoot)
  const manifest = {
    format: 'chronolog-machine-checkpoint/v1',
    deviceSnapRoot,
    ramRoot,
    ramSize,
    bridgeState: bridge ? bridge.exportState() : null,
    ...(metadata ? { metadata } : {}),
  }
  const checkpointRoot = await cas.put(utf8(JSON.stringify(manifest)), links, partition)
  return { checkpointRoot, deviceSnapRoot, ramRoot, manifest }
}

/**
 * Restore a unified `chronolog-machine-checkpoint/v1` CAS node into a `PersistentNativeRiscvJet`
 * and optional `Virtio9pVfsBridge` (preserving open file descriptors, orphans, and staged overlay!).
 */
export async function restoreMachineCheckpoint({
  cas,
  checkpointRoot,
  jet,
  bridge = null,
  partition = 'public',
}) {
  const node = await cas.get(checkpointRoot, partition)
  if (!node) throw new Error(`MACHINE_CHECKPOINT_MISSING:${checkpointRoot}`)
  const manifest = JSON.parse(decodeUtf8(node.bytes))
  if (manifest.format !== 'chronolog-machine-checkpoint/v1') {
    throw new Error(`MACHINE_CHECKPOINT_BAD_FORMAT:${manifest.format}`)
  }
  await jet.restoreFromCasSnapshot({
    cas,
    deviceSnapRoot: manifest.deviceSnapRoot,
    ramRoot: manifest.ramRoot,
    ramSize: manifest.ramSize ?? 64 * 1024 * 1024,
    partition,
  })
  if (bridge && manifest.bridgeState) {
    bridge.restoreState(manifest.bridgeState)
  }
  return manifest
}

export { verifyJetEquivalence }
