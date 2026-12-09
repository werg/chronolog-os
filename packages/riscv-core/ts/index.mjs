import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bytesToHex, decodeUtf8, sha256Sync, utf8 } from '../../os-runtime/src/bytes.mjs'
import { runWasiProcess, verifyJetEquivalence } from '@chronolog/materializer'
import {
  commitRamPages,
  diffRamPages,
  loadSparseRamPages,
  RAM_PAGE_SIZE,
} from './ram-merkle.mjs'

export {
  commitRamPages,
  diffRamPages,
  ingestGoldenFile,
  loadSparseRamPages,
  readGoldenFile,
} from './ram-merkle.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const CANONICAL_WASM_PATH = resolve(__dirname, '../target/wasm32-wasip1/release/chronolog-riscv-wasi.wasm')
export const NATIVE_JET_BIN_PATH = resolve(__dirname, '../target/release/chronolog-riscv-wasi')

export const GUEST_PROFILES = Object.freeze({
  'rv64gc-lp64d': 1,
  'rv32ima-soft': 2,
  /** ARMv8.0-A + FP/AdvSIMD + LSE + CRC32, EL0/EL1, GICv2 + generic timer, PSCI (deterministic). */
  aarch64: 3,
  arm64: 3,
})

/** Snapshot magic -> guest profile (`CRVSNP..` = RISC-V, `CA64SNP1` = AArch64). */
export function snapshotProfile(snapshot) {
  if (snapshot && snapshot.byteLength >= 8 && decodeUtf8(snapshot.subarray(0, 8)) === 'CA64SNP1') return 'aarch64'
  return 'rv64gc-lp64d'
}

/** Is `profile` an AArch64 guest? */
export function isArm64Profile(profile) {
  return GUEST_PROFILES[profile] === 3
}

/**
 * Encode a BOOT_LINUX bundle `[fw_len][img_len][initrd_len][args_len][fw][img][initrd][args]`
 * (daemon cmd 7, or the single-shot `program` with `bootBundle: true`). AArch64 needs no firmware.
 */
export function encodeBootBundle({ fwJump = new Uint8Array(0), kernelImage, initrd = new Uint8Array(0), bootargs }) {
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
  return out
}

/** Default kernel command lines per guest ISA. */
export function defaultBootargs(profile = 'rv64gc-lp64d') {
  return isArm64Profile(profile)
    ? 'console=ttyS0 earlycon=uart8250,mmio,0x10000000 rdinit=/init swiotlb=noforce'
    : 'console=ttyS0 earlycon=sbi rdinit=/init'
}

export function loadCanonicalRiscvWasm() {
  const bytes = new Uint8Array(readFileSync(CANONICAL_WASM_PATH))
  const hash = bytesToHex(sha256Sync(bytes))
  return { bytes, hash }
}

/** Encode the canonical binary stdin frame for `chronolog-riscv-wasi`. */
export function encodeStepRequest(req) {
  const baseProfile = GUEST_PROFILES[req.profile ?? 'rv64gc-lp64d'] ?? 1
  // `detached`: no host bridge (a browser peer). The step answers 9P with Rlerror(ENOSYS) and drops
  // vsock TX itself, so the guest runs to its budget with an empty /mnt instead of stopping each time.
  const profileByte = baseProfile | (req.usePages ? 0x80 : 0) | (req.bootBundle ? 0x40 : 0) | (req.detached ? 0x20 : 0)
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
 * Run a paged step, demand-loading the RAM nodes it faults on. Page reads inside the WASM are
 * synchronous, so they see only what the CAS holds in memory; nodes already written out to its
 * store (or never fetched by this peer) fault with `WASI_PAGES_MISSING_CAS`. The step is
 * deterministic, so it restarts after loading the node and its read-ahead. Reads are retained
 * for the whole step, and `warmPages` (the previous step's `pageReads`) are loaded up front:
 * consecutive steps mostly touch the same pages, so only new ones cost a restart.
 */
async function runWithPageFaults(cas, run, warmPages) {
  const release = cas.retainReads?.() ?? (() => {})
  const reads = new Set()
  const recording = new Proxy(cas, {
    get(target, prop) {
      if (prop === 'getSync') {
        return (hash, partition) => {
          const node = target.getSync(hash, partition)
          if (node !== null) reads.add(hash)
          return node
        }
      }
      const v = Reflect.get(target, prop, target)
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
  try {
    if (warmPages && typeof cas.ensureLoaded === 'function') {
      await Promise.all([...warmPages].map(h => cas.ensureLoaded(h, 'any', { prefetch: false })))
    }
    for (let faults = 0; ; faults++) {
      try {
        const res = await run(recording)
        return { res, pageReads: [...reads] }
      } catch (err) {
        const hash = /^WASI_PAGES_MISSING_CAS:([0-9a-f]{64})$/u.exec(err?.message ?? '')?.[1]
        if (!hash || typeof cas.ensureLoaded !== 'function' || faults >= 100_000) throw err
        if (!(await cas.ensureLoaded(hash))) throw new Error(`RISCV_RAM_NODE_MISSING:${hash}`, { cause: err })
      }
    }
  } finally {
    release()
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
  const run = cas => runWasiProcess({
    wasmBytes,
    programHash,
    intentId: options.intentId ?? 'riscv-step',
    authorTimestampMs: options.authorTimestampMs ?? 0,
    stdin,
    ...(usePages ? { cas, pageRoots: [options.ramRoot ?? null] } : {}),
    metering: options.metering ?? 'cooperative',
    sovereign: options.sovereign ?? false,
    maxFuel: options.maxFuel ?? 200_000_000,
    maxMemoryBytes: options.maxMemoryBytes ?? 128 * 1024 * 1024,
    // jets reproduce cooperative usage only (see createNativeRiscvJet): bytecode-metered runs stay canonical
    jetRegistry: usePages || (options.metering ?? 'cooperative') === 'bytecode' ? undefined : options.jetRegistry,
    auditMode: options.auditMode === true,
  })
  const { res, pageReads = null } = usePages
    ? await runWithPageFaults(options.cas, run, options.warmPages)
    : { res: await run(undefined) }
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
    // RAM nodes this step read: pass as the next step's `warmPages`.
    ...(pageReads !== null ? { pageReads } : {}),
  }
}

/**
 * Single-shot Native Rust Jet for `@chronolog/kernel`'s `JetRegistry` (stateless verification).
 *
 * A jet must return the canonical path's exact `JetOutcome` usage. That is reproducible for the
 * cooperative metering interactive steps use (no `wasmOps`; `casBytes` = stdin read + stdout and
 * stderr written, since the program reads its whole request), but not for sovereign bytecode
 * metering, whose `wasmOps` only the instrumented WASM knows: such runs must go canonical, and the
 * jet refuses them rather than report usage it cannot know.
 */
export function createNativeRiscvJet(programHash) {
  if (!existsSync(NATIVE_JET_BIN_PATH)) {
    throw new Error(`NATIVE_RISCV_JET_MISSING:${NATIVE_JET_BIN_PATH}`)
  }
  return {
    jetId: 'chronolog-riscv-native-jet-v1',
    version: '0.3.0',
    programHash,
    profileId: 'wasi-proc-v1',
    invoke(wasiOptions) {
      if ((wasiOptions.metering ?? 'bytecode') === 'bytecode') throw new Error('NATIVE_RISCV_JET_BYTECODE_METERING')
      const stdin = wasiOptions.stdin ?? new Uint8Array(0)
      const stdoutBuf = execFileSync(NATIVE_JET_BIN_PATH, [], { input: Buffer.from(stdin), maxBuffer: 32 * 1024 * 1024 })
      return {
        value: {
          exitCode: 0,
          stdout: new Uint8Array(stdoutBuf.buffer, stdoutBuf.byteOffset, stdoutBuf.byteLength),
          stderr: new Uint8Array(0),
          files: {},
          committedPageRoots: {},
        },
        usage: { wasmOps: 0, jsTicks: 0, sqlSteps: 0, pageReads: 0, pageWrites: 0, casBytes: stdin.byteLength + stdoutBuf.byteLength, bytesHashed: 0, sigVerifies: 0 },
        maxCallDepth: 0,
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
    if (snapshot.byteLength > 0) profile = snapshotProfile(snapshot)
    this.profile = profile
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

  async bootLinux({ fwJump = new Uint8Array(0), kernelImage, initrd = new Uint8Array(0), bootargs = defaultBootargs(this.profile) }) {
    const out = encodeBootBundle({ fwJump, kernelImage, initrd, bootargs })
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
   * Restore a CAS checkpoint (`deviceSnapRoot` + complete RAM `ramRoot`) into this daemon.
   *
   * With `golden = { path, ramRoot }` (a local `CGOLD01` file whose complete RAM root is known),
   * the golden RAM is loaded natively and only `diff(golden.ramRoot, ramRoot)` is applied, so restore
   * cost is O(pages changed since the golden). Any golden failure falls back to the exact full
   * sparse load. Returns `{ via: 'golden' | 'full', pagesLoaded }`.
   */
  async restoreFromCasSnapshot({ cas, deviceSnapRoot, ramRoot, ramSize = 64 * 1024 * 1024, partition = 'public', golden = null }) {
    const snapBytes = await getCasBlob(cas, deviceSnapRoot, partition)
    if (!snapBytes) throw new Error(`MACHINE_SNAPSHOT_MISSING:${deviceSnapRoot}`)
    if (golden?.path && golden.ramRoot && existsSync(golden.path)) {
      try {
        const pages = await diffRamPages(cas, golden.ramRoot, ramRoot, partition)
        await this.loadGoldenFile(golden.path, { clearDirty: true })
        await this._loadPages(pages)
        await this.restoreDeviceKeepRam(snapBytes)
        await this.markClean()
        return { via: 'golden', pagesLoaded: pages.length }
      } catch {
        // Golden unusable (e.g. its tree is not in this CAS): fall through to the exact full load.
      }
    }
    await this.init({ ramSize, snapshot: snapBytes })
    const pages = await loadSparseRamPages(cas, ramRoot, partition)
    await this._loadPages(pages)
    // Guest RAM is now byte-identical to `ramRoot`: future checkpoints only export pages touched after this.
    await this.markClean()
    return { via: 'full', pagesLoaded: pages.length }
  }

  /** Write sorted `{ pageIndex, bytes | null }` pages (null = zero page), coalescing contiguous runs. */
  async _loadPages(pages) {
    const MAX_RUN_PAGES = 64
    for (let i = 0; i < pages.length; ) {
      let j = i + 1
      while (j < pages.length && j - i < MAX_RUN_PAGES && pages[j].pageIndex === pages[j - 1].pageIndex + 1) j++
      const addr = 0x8000_0000n + BigInt(pages[i].pageIndex) * BigInt(RAM_PAGE_SIZE)
      if (j === i + 1 && pages[i].bytes) {
        await this.loadMem(addr, pages[i].bytes)
      } else {
        const chunk = new Uint8Array((j - i) * RAM_PAGE_SIZE)
        for (let k = i; k < j; k++) if (pages[k].bytes) chunk.set(pages[k].bytes, (k - i) * RAM_PAGE_SIZE)
        await this.loadMem(addr, chunk)
      }
      i = j
    }
  }

  /** Declare guest RAM equal to the host's committed `ramRoot` (clears dirty-page tracking). */
  async markClean() {
    await this._call(15, new Uint8Array(0))
  }

  /** Load a CGOLD01 golden snapshot directly from disk inside Rust (zero Node pipe transfer!). */
  async loadGoldenFile(path, { clearDirty = true } = {}) {
    const pathBytes = utf8(String(path))
    const out = new Uint8Array(1 + pathBytes.byteLength)
    out[0] = clearDirty ? 1 : 0
    out.set(pathBytes, 1)
    const resp = await this._call(16, out)
    if (resp[0] !== 0) {
      throw new Error(`LOAD_GOLDEN_FAILED:${decodeUtf8(resp.subarray(1))}`)
    }
    const bridgeJson = decodeUtf8(resp.subarray(1))
    return { bridgeState: bridgeJson && bridgeJson !== 'null' ? JSON.parse(bridgeJson) : null }
  }

  /** Save a CGOLD01 golden snapshot directly to disk inside Rust (zero 131 MiB stdout transfer!). */
  async saveGoldenFile(path, bridgeState = null) {
    const bridgeBytes = utf8(JSON.stringify(bridgeState ?? null))
    const pathBytes = utf8(String(path))
    const out = new Uint8Array(4 + bridgeBytes.byteLength + pathBytes.byteLength)
    new DataView(out.buffer).setUint32(0, bridgeBytes.byteLength, true)
    out.set(bridgeBytes, 4)
    out.set(pathBytes, 4 + bridgeBytes.byteLength)
    const resp = await this._call(17, out)
    if (resp[0] !== 0) {
      throw new Error(`SAVE_GOLDEN_FAILED:${decodeUtf8(resp.subarray(1))}`)
    }
    const pageCount = new DataView(resp.buffer, resp.byteOffset, resp.byteLength).getUint32(1, true)
    return { pageCount }
  }

  /** Restore a CRVSNP05 CPU/device snapshot onto the already-loaded PagedMemory (O(1) swap). */
  async restoreDeviceKeepRam(snapshotBytes) {
    await this._call(18, snapshotBytes)
  }

  /**
   * Step the persistent native VM; when `cas` is provided, flushes ONLY dirty 64 KiB pages into
   * `MerklePageFile` and returns the canonical `ramRoot`!
   */
  async step({ maxCycles = 1_000_000, advanceMtime = 0n, uartInput = new Uint8Array(0), cas = null, ramRoot = null, partition = 'public', fastStep = false } = {}) {
    const exportDirty = cas !== null
    const out = new Uint8Array(21 + uartInput.byteLength)
    const dv = new DataView(out.buffer)
    dv.setBigUint64(0, BigInt(maxCycles), true)
    dv.setBigUint64(8, BigInt(advanceMtime), true)
    out[16] = (exportDirty ? 1 : 0) | (fastStep && !exportDirty ? 2 : 0)
    dv.setUint32(17, uartInput.byteLength, true)
    out.set(uartInput, 21)
    const resp = await this._call(3, out)
    const decoded = decodeStepResponse(resp, { parseDirtyPages: exportDirty })
    let nextRamRoot = ramRoot
    if (exportDirty && decoded.dirtyPages && decoded.dirtyPages.length > 0) {
      nextRamRoot = await commitRamPages({ cas, partition, baseRoot: ramRoot, pages: decoded.dirtyPages })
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

export const CAS_BLOB_CHUNK_BYTES = 1024 * 1024
const CHUNKED_BLOB_FORMAT = 'chronolog-chunked-blob/v1'
const CHUNKED_BLOB_PREFIX = utf8(`{"format":"${CHUNKED_BLOB_FORMAT}"`)

/**
 * Put bytes of any size into the CAS (whose nodes are capped, 4 MiB by default). Up to
 * `CAS_BLOB_CHUNK_BYTES` they are one node, as `cas.put` would store them; larger blobs (a device
 * snapshot carrying a display's pixels) become 1 MiB chunks under a `chronolog-chunked-blob/v1`
 * index node. `children` are extra links of the returned root. Read back with `getCasBlob`.
 */
export async function putCasBlob(cas, bytes, { partition = 'public', children = [] } = {}) {
  if (bytes.byteLength <= CAS_BLOB_CHUNK_BYTES) return cas.put(bytes, children, partition)
  const chunks = []
  for (let off = 0; off < bytes.byteLength; off += CAS_BLOB_CHUNK_BYTES) {
    chunks.push(await cas.put(bytes.subarray(off, off + CAS_BLOB_CHUNK_BYTES), [], partition))
  }
  const index = utf8(JSON.stringify({ format: CHUNKED_BLOB_FORMAT, byteLength: bytes.byteLength, chunks }))
  return cas.put(index, [...chunks, ...children], partition)
}

/** The bytes `putCasBlob` stored under `hash` (or a plain node's bytes); `null` if the root is missing. */
export async function getCasBlob(cas, hash, partition = 'public') {
  const node = await cas.get(hash, partition)
  if (!node) return null
  const head = node.bytes.subarray(0, CHUNKED_BLOB_PREFIX.byteLength)
  if (head.byteLength < CHUNKED_BLOB_PREFIX.byteLength || head.some((b, i) => b !== CHUNKED_BLOB_PREFIX[i])) return node.bytes
  const { byteLength, chunks } = JSON.parse(decodeUtf8(node.bytes))
  const out = new Uint8Array(byteLength)
  let off = 0
  for (const chunk of chunks) {
    const part = await cas.get(chunk, partition)
    if (!part) throw new Error(`CAS_BLOB_CHUNK_MISSING:${chunk}`)
    if (off + part.bytes.byteLength > byteLength) throw new Error(`CAS_BLOB_LENGTH_MISMATCH:${hash}`)
    out.set(part.bytes, off)
    off += part.bytes.byteLength
  }
  if (off !== byteLength) throw new Error(`CAS_BLOB_LENGTH_MISMATCH:${hash}`)
  return out
}

/**
 * Save a self-contained, content-addressed `chronolog-machine-checkpoint/v2` CAS node linking:
 * - `deviceSnapRoot` (`CRVSNP05` RISC-V / `CA64SNP1` AArch64 CPU + device state)
 * - `ramRoot` (64 KiB `MerklePageFile` of the COMPLETE guest RAM image; absent pages are zero)
 * - `bridgeState` (`Virtio9pVfsBridge`: open fids, readSet, unlinked orphans, locks, staged overlay)
 */
export async function saveMachineCheckpoint({
  cas,
  deviceSnapBytes,
  ramRoot,
  ramSize = 64 * 1024 * 1024,
  bridge = null,
  partition = 'public',
  baseRamRoot = null,
  metadata = null,
}) {
  if (!ramRoot) throw new Error('MACHINE_CHECKPOINT_RAM_ROOT_REQUIRED')
  const deviceSnapRoot = await putCasBlob(cas, deviceSnapBytes, { partition })
  const manifest = {
    format: 'chronolog-machine-checkpoint/v2',
    deviceSnapRoot,
    // Complete guest RAM image (self-contained: restorable from this CAS closure alone).
    ramRoot,
    ramSize,
    // Optional acceleration hint: RAM root of the golden image this machine descends from.
    ...(baseRamRoot ? { baseRamRoot } : {}),
    bridgeState: bridge ? bridge.exportState() : null,
    ...(metadata ? { metadata } : {}),
  }
  const checkpointRoot = await cas.put(utf8(JSON.stringify(manifest)), [deviceSnapRoot, ramRoot], partition)
  return { checkpointRoot, deviceSnapRoot, ramRoot, manifest }
}

/** Read and validate a machine checkpoint manifest. */
export async function readMachineCheckpoint({ cas, checkpointRoot, partition = 'public' }) {
  const node = await cas.get(checkpointRoot, partition)
  if (!node) throw new Error(`MACHINE_CHECKPOINT_MISSING:${checkpointRoot}`)
  const manifest = JSON.parse(decodeUtf8(node.bytes))
  if (manifest.format === 'chronolog-machine-checkpoint/v1' && manifest.baseGoldenPath) {
    // v1 delta-over-local-file checkpoints are not self-contained: refuse instead of restoring corrupt RAM.
    throw new Error(`MACHINE_CHECKPOINT_NOT_SELF_CONTAINED:${checkpointRoot}`)
  }
  if (manifest.format !== 'chronolog-machine-checkpoint/v2' && manifest.format !== 'chronolog-machine-checkpoint/v1') {
    throw new Error(`MACHINE_CHECKPOINT_BAD_FORMAT:${manifest.format}`)
  }
  if (!manifest.ramRoot) throw new Error(`MACHINE_CHECKPOINT_RAM_ROOT_REQUIRED:${checkpointRoot}`)
  return manifest
}

/**
 * Restore a `chronolog-machine-checkpoint/v2` into a `PersistentNativeRiscvJet` and optional
 * `Virtio9pVfsBridge`. `resolveGolden(manifest)` may return a local `{ path, ramRoot }` golden to
 * accelerate the RAM load (see `restoreFromCasSnapshot`); correctness never depends on it.
 */
export async function restoreMachineCheckpoint({ cas, checkpointRoot, jet, bridge = null, partition = 'public', resolveGolden = null }) {
  const manifest = await readMachineCheckpoint({ cas, checkpointRoot, partition })
  const golden = resolveGolden ? await resolveGolden(manifest) : null
  const restore = await jet.restoreFromCasSnapshot({
    cas,
    deviceSnapRoot: manifest.deviceSnapRoot,
    ramRoot: manifest.ramRoot,
    ramSize: manifest.ramSize ?? 64 * 1024 * 1024,
    partition,
    golden,
  })
  if (bridge && manifest.bridgeState) {
    bridge.restoreState(manifest.bridgeState)
  }
  return { ...manifest, restore }
}

export { verifyJetEquivalence }
