//! The canonical machine, stepped synchronously: the RISC-V core's WebAssembly reactor build
//! (`reactor/`, `wasm32-unknown-unknown`), with guest RAM in a `MerklePageFile` over the content
//! store. Every call is synchronous, so a pinned device host can drive it from inside a reducer
//! sandbox. The reactor and the native jet (`PersistentNativeRiscvJet`) are the same core: from the
//! same checkpoint and the same calls they reach the same device snapshot and the same `ramRoot`.

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MerklePageFile } from '@chronolog/records'
import { bytesToHex, decodeUtf8, sha256Sync } from '../../os-runtime/src/bytes.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const REACTOR_WASM_PATH = resolve(__dirname, '../reactor/target/wasm32-unknown-unknown/release/chronolog_riscv_reactor.wasm')

const STOP_KINDS = ['cycles', 'wfi', 'virtio9p', 'halted', 'fatal', 'virtioMmio9p', 'virtioMmioVsock']
const PAGE_SIZE = 65536

let defaultModule = null
/** The reactor module built in this checkout, and the hash that pins it. */
export function loadReactorModule(bytes = null) {
  if (bytes === null && defaultModule) return defaultModule
  const wasm = bytes ?? new Uint8Array(readFileSync(REACTOR_WASM_PATH))
  const loaded = { module: new WebAssembly.Module(wasm), hash: bytesToHex(sha256Sync(wasm)) }
  if (bytes === null) defaultModule = loaded
  return loaded
}

/**
 * One machine instance. `snapshot` is a device snapshot (RAM excluded; empty for a fresh machine),
 * `ramRoot` the complete RAM image's page root (null: all zero). `usage` counts what the machine
 * did: guest cycles, RAM pages faulted in and written back.
 */
export class ReactorMachine {
  constructor({ cas, ramRoot = null, snapshot = new Uint8Array(0), profile = 1, ramSize = 256 * 1024 * 1024, partition = 'public', module = null }) {
    const { module: mod } = module ?? loadReactorModule()
    this.usage = { pageReads: 0, pageWrites: 0 }
    this.ramRoot = ramRoot
    let file = null
    const self = this
    const pages = {
      open(slot) {
        if (slot !== 0) return -1
        file = new MerklePageFile({
          dbRoot: ramRoot,
          cas,
          partition,
          pageSize: PAGE_SIZE,
          onMissingCas: h => { throw new Error(`MACHINE_RAM_PAGE_MISSING:${h}`) },
        })
        return 1
      },
      read(_h, offset, ptr, len) {
        self.usage.pageReads += Math.ceil(len / PAGE_SIZE)
        // RAM past the end of the image is zero (`readInto` zero-fills; a missing node throws)
        file.readInto(offset >>> 0, self._mem().subarray(ptr, ptr + len))
        return len
      },
      write(_h, offset, ptr, len) {
        self.usage.pageWrites += Math.ceil(len / PAGE_SIZE)
        file.writeFrom(offset >>> 0, self._mem().subarray(ptr, ptr + len))
        return len
      },
      commit(_h, outPtr) {
        const root = file.commit()
        self._mem().set(new TextEncoder().encode(root), outPtr)
        return root.length
      },
      close() { return 0 },
    }
    this.instance = new WebAssembly.Instance(mod, { chronolog_pages: pages })
    this.x = this.instance.exports
    const rc = this._withInput(snapshot, (p, n) => this.x.cm_init(p, n, profile, BigInt(ramSize)))
    if (rc !== 0) throw new Error(`MACHINE_RESTORE_FAILED:${rc}`)
  }

  _mem() {
    return new Uint8Array(this.x.memory.buffer)
  }

  _withInput(bytes, fn) {
    const n = bytes.byteLength
    const p = this.x.cm_alloc(n)
    this._mem().set(bytes, p)
    try {
      return fn(p, n)
    } finally {
      this.x.cm_free(p, n)
    }
  }

  _out(len) {
    const p = this.x.cm_out_ptr()
    return this._mem().slice(p, p + len)
  }

  /** Boot Linux from a `[fw_len][img_len][initrd_len][args_len][fw][img][initrd][args]` bundle. */
  boot(bundle) {
    const rc = this._withInput(bundle, (p, n) => this.x.cm_boot(p, n))
    if (rc !== 0) throw new Error(`MACHINE_BOOT_FAILED:${rc}`)
  }

  /** Run up to `maxCycles` guest cycles (after moving the timer to `advanceMtime`, when given). */
  step({ maxCycles, advanceMtime = 0n }) {
    const tag = this.x.cm_step(BigInt(maxCycles), BigInt(advanceMtime))
    const kind = STOP_KINDS[tag] ?? 'fatal'
    const a0 = this.x.cm_stop_arg0()
    const a1 = this.x.cm_stop_arg1()
    return {
      stop: {
        kind,
        ...(kind === 'halted' ? { exitCode: Number(BigInt.asIntN(32, a0)) } : {}),
        ...(kind === 'wfi' ? { wakeAtMtime: a1 === 1n ? a0 : null } : {}),
        ...(kind === 'virtioMmio9p' ? { reqLen: Number(a0) } : {}),
        ...(kind === 'virtioMmioVsock' ? { pendingTx: Number(a0) } : {}),
        ...(kind === 'fatal' ? { cause: a0, tval: a1 } : {}),
      },
      mcycle: this.x.cm_cycles(),
      mtime: this.x.cm_mtime(),
    }
  }

  read9pRequest() { return this._out(this.x.cm_9p_request()) }
  complete9p(resp) {
    const rc = this._withInput(resp, (p, n) => this.x.cm_9p_complete(p, n))
    if (rc !== 0) throw new Error('MACHINE_9P_NOT_PENDING')
  }
  vsockPushRx(pkt) { this._withInput(pkt, (p, n) => this.x.cm_vsock_push(p, n)) }
  vsockDrainTx() {
    const buf = this._out(this.x.cm_vsock_drain())
    const out = []
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    for (let o = 0; o < buf.byteLength;) {
      const n = dv.getUint32(o, true)
      out.push(buf.slice(o + 4, o + 4 + n))
      o += 4 + n
    }
    return out
  }
  drainUart() { return this._out(this.x.cm_uart_drain()) }
  drainConsole() { return this._out(this.x.cm_console_drain()) }
  pushConsole(bytes) { this._withInput(bytes, (p, n) => this.x.cm_console_push(p, n)) }

  /** The device snapshot (RAM excluded). */
  snapshot() { return this._out(this.x.cm_snapshot()) }

  /** Write back RAM pages changed since the last commit; the complete RAM image's root. */
  commit() {
    const root = this._out(this.x.cm_commit())
    if (root.byteLength === 64) this.ramRoot = decodeUtf8(root)
    return this.ramRoot
  }
}

/**
 * The RAM image's page tree, read ahead: every node under `ramRoot`, so the synchronous machine never
 * waits on storage. (The native jet loads the same sparse image before it runs.)
 */
export async function preloadRamTree(cas, ramRoot, partition = 'public') {
  const nodes = new Map()
  if (!ramRoot) return nodes
  let frontier = [ramRoot]
  while (frontier.length > 0) {
    const next = []
    await Promise.all(frontier.map(async h => {
      if (nodes.has(h)) return
      const node = await cas.get(h, partition === 'public' ? 'any' : partition)
      if (!node) throw new Error(`MACHINE_RAM_PAGE_MISSING:${h}`)
      nodes.set(h, node)
      for (const l of node.links) if (!nodes.has(l)) next.push(l)
    }))
    frontier = next
  }
  return nodes
}

/** `cas` with `nodes` readable synchronously. */
export function withPreloaded(cas, nodes) {
  return new Proxy(cas, {
    get(target, prop) {
      if (prop === 'getSync') {
        return (hash, partition) => {
          const n = nodes.get(hash)
          return n ? { bytes: n.bytes, links: [...n.links] } : target.getSync(hash, partition)
        }
      }
      if (prop === 'hasSync') return (hash, partition) => nodes.has(hash) || target.hasSync(hash, partition)
      const v = Reflect.get(target, prop, target)
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
}

/**
 * The reactor behind the native jet's interface (`PersistentNativeRiscvJet`), so code written for the
 * jet (`restoreMachineCheckpoint`, `runMachineCommand`) runs the canonical machine unchanged.
 */
export class ReactorJet {
  constructor({ module = null } = {}) {
    this.module = module
    this.machine = null
  }

  async restoreFromCasSnapshot({ cas, deviceSnapRoot, ramRoot, ramSize = 64 * 1024 * 1024, partition = 'public' }) {
    const { getCasBlob } = await import('./index.mjs')
    const snapshot = await getCasBlob(cas, deviceSnapRoot, partition)
    if (!snapshot) throw new Error(`MACHINE_SNAPSHOT_MISSING:${deviceSnapRoot}`)
    const nodes = await preloadRamTree(cas, ramRoot, partition)
    this.machine = new ReactorMachine({ cas: withPreloaded(cas, nodes), ramRoot, snapshot, ramSize, partition, module: this.module })
    return { via: 'reactor', pagesLoaded: nodes.size }
  }

  /** As the jet: `maxCycles: 0` with `cas` exports the machine (device snapshot and RAM root). */
  async step({ maxCycles = 1_000_000, advanceMtime = 0n, cas = null } = {}) {
    if (BigInt(maxCycles) === 0n && cas) {
      const snapshot = this.machine.snapshot()
      return { stop: { kind: 'cycles' }, snapshot, ramRoot: this.machine.commit(), mcycle: this.machine.x.cm_cycles(), mtime: this.machine.x.cm_mtime() }
    }
    return this.machine.step({ maxCycles, advanceMtime })
  }

  async readMmio9pRequest() { return this.machine.read9pRequest() }
  async complete9p(resp) { this.machine.complete9p(resp) }
  async vsockPushRx(pkt) { this.machine.vsockPushRx(pkt) }
  async vsockDrainTx() { return this.machine.vsockDrainTx() }
  close() { this.machine = null }
}
