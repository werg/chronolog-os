//! The canonical machine's WebAssembly reactor, stepped synchronously, with no Node imports: the
//! same `ReactorMachine` in Node (`reactor.mjs`, which loads the module from this checkout) and in a
//! browser (which compiles the module from bytes it fetched). Guest RAM is a `MerklePageFile` over
//! the content store; a page the store does not hold stops the machine (`pageMissing`, with the node
//! to fetch) and `resume` continues it.

import { MerklePageFile } from '@chronolog/records'

// Tag 2 is reserved (`chronolog:machine@1` still names the retired 9P mailbox there); an unknown tag is fatal.
const STOP_KINDS = ['cycles', 'wfi', null, 'halted', 'fatal', 'virtioMmio9p', 'virtioMmioVsock', 'pageMissing', 'pageLost']
const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()
/** `chronolog_pages_read`'s answer for a page the store does not hold yet: the machine stops (`pageMissing`). */
const PAGE_MISSING = -2
const MISSING = Symbol('missing')
/** The emulator's RAM page: the unit RAM is handed over in. */
const RAM_PAGE_SIZE = 65536
/** The RAM tree's leaf, as Chronolog's MACHINE_PAGE_SIZE: what is stored, deduplicated and fetched. */
const RAM_TREE_PAGE_SIZE = 4096

/** The reactor refused this device input without consuming it. Retry the same bytes once the node is held. */
export class DevicePageMissing extends Error {
  constructor(hash) {
    super(`MACHINE_DEVICE_PAGE_MISSING:${hash}`)
    this.hash = hash
  }
}

/**
 * One machine instance. `snapshot` is a device snapshot (RAM excluded; empty for a fresh machine),
 * `ramRoot` the complete RAM image's page root (null: all zero). `usage` counts what the machine
 * did: guest cycles, RAM pages faulted in and written back.
 */
export class ReactorMachine {
  constructor(/** @type {{ cas?: any, ramRoot?: any, snapshot?: any, profile?: number, ramSize?: any, partition?: 'public' | 'private', module?: any }} */ { cas, ramRoot = null, snapshot = new Uint8Array(0), profile = 1, ramSize = 256 * 1024 * 1024, partition = 'public', module = null }) {
    if (!module) throw new Error('REACTOR_MODULE_REQUIRED')
    const { module: mod } = module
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
          pageSize: RAM_TREE_PAGE_SIZE,
          onMissingCas: h => {
            self.missingHash = h
            throw MISSING
          },
        })
        return 1
      },
      read(_h, offset, ptr, len) {
        // RAM past the end of the image is zero (`readInto` zero-fills); a missing node stops the machine (`pageMissing`)
        try {
          file.readInto(offset >>> 0, self._mem().subarray(ptr, ptr + len))
        } catch (e) {
          if (e !== MISSING) throw e
          if (typeof self.x?.cm_resume !== 'function') throw new Error(`MACHINE_RAM_PAGE_MISSING:${self.missingHash}`)
          return PAGE_MISSING
        }
        // A refused read will be retried. Count the delivered page only once.
        self.usage.pageReads += Math.ceil(len / RAM_PAGE_SIZE)
        return len
      },
      write(_h, offset, ptr, len) {
        self.usage.pageWrites += Math.ceil(len / RAM_PAGE_SIZE)
        file.writeFrom(offset >>> 0, self._mem().subarray(ptr, ptr + len))
        return len
      },
      commit(_h, outPtr) {
        const root = file.commit()
        self._mem().set(TEXT_ENCODER.encode(root), outPtr)
        return root.length
      },
      close() { return 0 },
    }
    this.instance = new WebAssembly.Instance(mod, { chronolog_pages: pages })
    /** @type {Record<string, any>} the module's exports: the `cm_*` functions and its memory */
    this.x = this.instance.exports
    this._memBuf = null
    this._memView = null
    const rc = this._withInput(snapshot, (p, n) => this.x.cm_init(p, n, profile, BigInt(ramSize)))
    if (rc !== 0) throw new Error(`MACHINE_RESTORE_FAILED:${rc}`)
  }

  _mem() {
    const buf = this.x.memory.buffer
    if (buf !== this._memBuf) {
      this._memBuf = buf
      this._memView = new Uint8Array(buf)
    }
    return this._memView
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
  step(/** @type {{ maxCycles?: any, advanceMtime?: any }} */ { maxCycles, advanceMtime = 0n }) {
    this.missingHash = null
    return this._stop(this.x.cm_step(BigInt(maxCycles), BigInt(advanceMtime)))
  }

  /**
   * After a `pageMissing` stop (`stop.hash`: the CAS node to fetch into `cas`), continue the step for
   * the cycles it had left: the two halves are the one step an uninterrupted run would have made.
   */
  resume(/** @type {{ maxCycles?: any }} */ { maxCycles }) {
    this.missingHash = null
    return this._stop(this.x.cm_resume(BigInt(maxCycles)))
  }

  _stop(tag) {
    const kind = STOP_KINDS[tag] ?? 'fatal'
    const mcycle = this.x.cm_cycles()
    const mtime = this.x.cm_mtime()
    if (kind === 'cycles') return { stop: { kind }, mcycle, mtime }
    const a0 = this.x.cm_stop_arg0()
    const a1 = kind === 'wfi' || kind === 'fatal' ? this.x.cm_stop_arg1() : 0n
    return {
      stop: {
        kind,
        ...(kind === 'halted' ? { exitCode: Number(BigInt.asIntN(32, a0)) } : {}),
        ...(kind === 'wfi' ? { wakeAtMtime: a1 === 1n ? a0 : null } : {}),
        ...(kind === 'virtioMmio9p' ? { reqLen: Number(a0) } : {}),
        ...(kind === 'virtioMmioVsock' ? { pendingTx: Number(a0) } : {}),
        ...(kind === 'fatal' ? { cause: a0, tval: a1 } : {}),
        ...(kind === 'pageMissing' || kind === 'pageLost' ? { page: Number(a0), hash: this.missingHash } : {}),
      },
      mcycle,
      mtime,
    }
  }

  read9pRequest() { return this._out(this.x.cm_9p_request()) }
  _deviceResult(rc, failure) {
    if (rc === PAGE_MISSING && this.missingHash) throw new DevicePageMissing(this.missingHash)
    if (rc === -3) throw new Error('MACHINE_DEVICE_PAGE_LOST')
    if (rc !== 0) throw new Error(failure)
  }
  complete9p(resp) {
    this.missingHash = null
    const rc = this._withInput(resp, (p, n) => this.x.cm_9p_complete(p, n))
    this._deviceResult(rc, 'MACHINE_9P_NOT_PENDING')
  }
  vsockPushRx(pkt) {
    this.missingHash = null
    const rc = this._withInput(pkt, (p, n) => this.x.cm_vsock_push(p, n))
    this._deviceResult(rc, 'MACHINE_VSOCK_PUSH_FAILED')
  }
  vsockDrainTx() {
    const buf = this._out(this.x.cm_vsock_drain())
    const out = []
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    for (let o = 0; o < buf.byteLength;) {
      const n = dv.getUint32(o, true)
      out.push(buf.subarray(o + 4, o + 4 + n))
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
    if (root.byteLength === 64) this.ramRoot = TEXT_DECODER.decode(root)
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
  const queued = new Set([ramRoot])
  let frontier = [ramRoot]
  while (frontier.length > 0) {
    const next = []
    await Promise.all(frontier.map(async h => {
      if (nodes.has(h)) return
      const node = await cas.get(h, partition === 'public' ? 'any' : partition)
      if (!node) throw new Error(`MACHINE_RAM_PAGE_MISSING:${h}`)
      nodes.set(h, node)
      for (const l of node.links) {
        if (!nodes.has(l) && !queued.has(l)) {
          queued.add(l)
          next.push(l)
        }
      }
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
