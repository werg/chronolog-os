//! Browser Web Worker runner for canonical `chronolog-riscv-wasi.wasm`.
//!
//! Features:
//! - Real `chronolog_pages` (`MerklePageFile`-compatible 64 KiB CAS page table) over IndexedDB
//! - Zero COOP/COEP headers / zero SharedArrayBuffer: uses synchronous in-worker CAS cache +
//!   `MissingCasNodeError` demand-fault restart (`hydrateCasRead` from IndexedDB or main-thread RPC)
//! - Deterministic pure-JS SHA-256 so `chronolog_pages.commit()` runs synchronously inside WASM

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function sha256HexSync(data) {
  const len = data.byteLength
  const bitLen = len * 8
  const paddedLen = Math.ceil((len + 9) / 64) * 64
  const buf = new Uint8Array(paddedLen)
  buf.set(data, 0)
  buf[len] = 0x80
  const dv = new DataView(buf.buffer)
  dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  dv.setUint32(paddedLen - 4, bitLen >>> 0, false)
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19
  const w = new Uint32Array(64)
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3)
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (S0 + maj) >>> 0
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(v => v.toString(16).padStart(8, '0')).join('')
}

const enc = new TextEncoder()
const dec = new TextDecoder()

class MissingCasNodeError extends Error {
  constructor(hash) { super(`CAS_MISSING_NODE:${hash}`); this.hash = hash }
}
class WasiExit extends Error {
  constructor(code) { super(`WASI_EXIT:${code}`); this.code = code }
}

// ---------------------------------------------------------------------------
// IndexedDB-backed CAS cache (zero SharedArrayBuffer / zero COOP/COEP!)
// ---------------------------------------------------------------------------

const IDB_NAME = 'chronolog-os-cas-v1'
const IDB_STORE = 'nodes'
let idbPromise = null

function openIdb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  if (idbPromise) return idbPromise
  idbPromise = new Promise(resolve => {
    const req = indexedDB.open(IDB_NAME, 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => resolve(null)
  })
  return idbPromise
}

const memCas = new Map() // hash -> Uint8Array
const pendingFetchResolvers = new Map()
let fetchSeq = 1

async function idbGet(hash) {
  const db = await openIdb()
  if (!db) return null
  return new Promise(resolve => {
    const tx = db.transaction(IDB_STORE, 'readonly')
    const req = tx.objectStore(IDB_STORE).get(hash)
    req.onsuccess = () => resolve(req.result ? new Uint8Array(req.result) : null)
    req.onerror = () => resolve(null)
  })
}

async function idbPut(hash, bytes) {
  const db = await openIdb()
  if (!db) return
  await new Promise(resolve => {
    const tx = db.transaction(IDB_STORE, 'readwrite')
    tx.objectStore(IDB_STORE).put(bytes, hash)
    tx.oncomplete = () => resolve()
    tx.onerror = () => resolve()
  })
}

function casGetSync(hash) {
  const hit = memCas.get(hash)
  if (!hit) throw new MissingCasNodeError(hash)
  return hit
}

function casPutSync(bytes, dirtyOut) {
  const hash = sha256HexSync(bytes)
  if (!memCas.has(hash)) {
    const copy = bytes.slice()
    memCas.set(hash, copy)
    dirtyOut.push([hash, copy])
  }
  return hash
}

async function hydrateMissingNode(hash) {
  if (memCas.has(hash)) return true
  const fromIdb = await idbGet(hash)
  if (fromIdb) {
    memCas.set(hash, fromIdb)
    return true
  }
  // Ask main thread for missing CAS node if running in Worker
  if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
    const reqId = fetchSeq++
    const bytes = await new Promise(resolve => {
      pendingFetchResolvers.set(reqId, resolve)
      self.postMessage({ type: 'fetchCasNode', reqId, hash })
    })
    if (bytes) {
      const u8 = new Uint8Array(bytes)
      memCas.set(hash, u8)
      await idbPut(hash, u8)
      return true
    }
  }
  return false
}

// ---------------------------------------------------------------------------
// Synchronous 64 KiB Merkle Page File over `memCas` (demand-faulting!)
// ---------------------------------------------------------------------------

class WorkerMerklePageFile {
  constructor(rootHash, pageSize = 65536) {
    this.pageSize = pageSize
    this.pageHashes = new Map()
    this.dirtyPages = new Map()
    this.byteLength = 0
    if (rootHash) {
      const manifest = JSON.parse(dec.decode(casGetSync(rootHash)))
      this.pageSize = manifest.pageSize ?? pageSize
      this.byteLength = manifest.byteLength ?? 0
      for (const [k, h] of Object.entries(manifest.pages ?? {})) {
        this.pageHashes.set(Number(k), h)
      }
    }
  }

  read(offset, length) {
    const out = new Uint8Array(length)
    let off = offset
    let dst = 0
    let rem = length
    while (rem > 0) {
      const pIdx = Math.floor(off / this.pageSize)
      const pOff = off - pIdx * this.pageSize
      const take = Math.min(rem, this.pageSize - pOff)
      let page = this.dirtyPages.get(pIdx)
      if (!page) {
        const h = this.pageHashes.get(pIdx)
        if (h) page = casGetSync(h)
      }
      if (page) {
        out.set(page.subarray(pOff, pOff + take), dst)
      }
      off += take; dst += take; rem -= take
    }
    return out
  }

  write(offset, src) {
    let off = offset
    let sOff = 0
    let rem = src.byteLength
    while (rem > 0) {
      const pIdx = Math.floor(off / this.pageSize)
      const pOff = off - pIdx * this.pageSize
      const take = Math.min(rem, this.pageSize - pOff)
      let page = this.dirtyPages.get(pIdx)
      if (!page) {
        const h = this.pageHashes.get(pIdx)
        page = h ? casGetSync(h).slice() : new Uint8Array(this.pageSize)
        this.dirtyPages.set(pIdx, page)
      }
      page.set(src.subarray(sOff, sOff + take), pOff)
      off += take; sOff += take; rem -= take
    }
    if (offset + src.byteLength > this.byteLength) {
      this.byteLength = offset + src.byteLength
    }
  }

  truncate(nextLen) {
    this.byteLength = Math.max(0, nextLen)
    const maxPage = Math.ceil(this.byteLength / this.pageSize)
    for (const k of [...this.pageHashes.keys()]) if (k >= maxPage) this.pageHashes.delete(k)
    for (const k of [...this.dirtyPages.keys()]) if (k >= maxPage) this.dirtyPages.delete(k)
  }

  commit(dirtyOut) {
    for (const [pIdx, page] of this.dirtyPages.entries()) {
      const h = casPutSync(page, dirtyOut)
      this.pageHashes.set(pIdx, h)
    }
    this.dirtyPages.clear()
    const sortedPages = {}
    for (const k of [...this.pageHashes.keys()].sort((a, b) => a - b)) {
      sortedPages[String(k)] = this.pageHashes.get(k)
    }
    const manifestBytes = enc.encode(JSON.stringify({
      format: 'chronolog-worker-pages/v1',
      pageSize: this.pageSize,
      byteLength: this.byteLength,
      pages: sortedPages,
    }))
    return casPutSync(manifestBytes, dirtyOut)
  }
}

let compiledModule = null

async function runStepWithDemandFaults(msg) {
  if (!compiledModule) throw new Error('WASM_WORKER_NOT_INITIALIZED')
  const pageRoots = Array.isArray(msg.pageRoots) ? msg.pageRoots : [msg.ramRoot ?? null]

  for (let attempt = 0; attempt < 1024; attempt++) {
    const stdin = new Uint8Array(msg.stdin)
    let stdinOff = 0
    const stdoutChunks = []
    const dirtyCasWrites = []
    const handles = new Map()
    let nextHandle = 1
    let lastCommittedRoot = null
    let mem = null
    const dv = () => new DataView(mem.buffer)
    const u8 = () => new Uint8Array(mem.buffer)

    const imports = {
      wasi_snapshot_preview1: {
        args_sizes_get: (a, b) => { dv().setUint32(a, 0, true); dv().setUint32(b, 0, true); return 0 },
        args_get: () => 0,
        environ_sizes_get: (a, b) => { dv().setUint32(a, 0, true); dv().setUint32(b, 0, true); return 0 },
        environ_get: () => 0,
        clock_time_get: (_id, _p, ptr) => { dv().setBigUint64(ptr, BigInt(msg.authorTimestampMs || 0) * 1000000n, true); return 0 },
        clock_res_get: (_id, ptr) => { dv().setBigUint64(ptr, 1000000n, true); return 0 },
        random_get: (ptr, len) => { u8().fill(0, ptr, ptr + len); return 0 },
        proc_exit: code => { throw new WasiExit(code) },
        fd_prestat_get: () => 8,
        fd_prestat_dir_name: () => 8,
        fd_fdstat_get: () => 0,
        fd_close: () => 0,
        fd_read: (fd, iovsPtr, iovsLen, nreadPtr) => {
          if (fd !== 0) return 8
          const d = dv(); const b = u8(); let total = 0
          for (let i = 0; i < iovsLen; i++) {
            const ptr = d.getUint32(iovsPtr + i * 8, true)
            const len = d.getUint32(iovsPtr + i * 8 + 4, true)
            const take = Math.min(len, Math.max(0, stdin.length - stdinOff))
            if (take > 0) { b.set(stdin.subarray(stdinOff, stdinOff + take), ptr); stdinOff += take; total += take }
          }
          d.setUint32(nreadPtr, total, true)
          return 0
        },
        fd_write: (fd, iovsPtr, iovsLen, nwrittenPtr) => {
          if (fd !== 1 && fd !== 2) return 8
          const d = dv(); const b = u8(); let total = 0
          for (let i = 0; i < iovsLen; i++) {
            const ptr = d.getUint32(iovsPtr + i * 8, true)
            const len = d.getUint32(iovsPtr + i * 8 + 4, true)
            if (fd === 1) stdoutChunks.push(b.slice(ptr, ptr + len))
            total += len
          }
          d.setUint32(nwrittenPtr, total, true)
          return 0
        },
      },
      chronolog_pages: {
        open: (slotIndex, pageSize) => {
          const root = slotIndex >= 0 ? (pageRoots[slotIndex] ?? null) : null
          const pf = new WorkerMerklePageFile(root, pageSize > 0 ? pageSize : 65536)
          const h = nextHandle++
          handles.set(h, pf)
          return h
        },
        size: h => handles.get(h)?.byteLength ?? -1,
        read: (h, offset, destPtr, length) => {
          const pf = handles.get(h)
          if (!pf) return -1
          const bytes = pf.read(offset, length)
          u8().set(bytes, destPtr)
          return bytes.byteLength
        },
        write: (h, offset, srcPtr, length) => {
          const pf = handles.get(h)
          if (!pf) return -1
          pf.write(offset, u8().slice(srcPtr, srcPtr + length))
          return length
        },
        truncate: (h, nextLen) => {
          const pf = handles.get(h)
          if (!pf) return -1
          pf.truncate(nextLen)
          return 0
        },
        commit: (h, outHashPtr) => {
          const pf = handles.get(h)
          if (!pf) return -1
          const rootHex = pf.commit(dirtyCasWrites)
          lastCommittedRoot = rootHex
          const hexBytes = enc.encode(rootHex)
          u8().set(hexBytes, outHashPtr)
          return hexBytes.byteLength
        },
        close: h => { handles.delete(h); return 0 },
      },
    }

    const inst = await WebAssembly.instantiate(compiledModule, imports)
    mem = inst.exports.memory
    let exitCode = 0
    try {
      inst.exports._start()
    } catch (e) {
      if (e instanceof WasiExit) {
        exitCode = e.code
      } else if (e instanceof MissingCasNodeError) {
        const ok = await hydrateMissingNode(e.hash)
        if (!ok) throw e
        continue // Deterministic restart with hydrated page in `memCas`!
      } else {
        throw e
      }
    }

    // Persist newly committed 64 KiB pages + manifest into IndexedDB asynchronously
    for (const [hash, bytes] of dirtyCasWrites) {
      await idbPut(hash, bytes)
    }

    const totalLen = stdoutChunks.reduce((s, c) => s + c.byteLength, 0)
    const stdout = new Uint8Array(totalLen)
    let o = 0
    for (const c of stdoutChunks) { stdout.set(c, o); o += c.byteLength }
    return { exitCode, stdout, ramRoot: lastCommittedRoot, pagesPersisted: dirtyCasWrites.length, faultsHydrated: attempt }
  }
  throw new Error('WASM_WORKER_FAULT_LIMIT_EXCEEDED')
}

self.onmessage = async event => {
  const msg = event.data
  try {
    if (msg.type === 'fetchCasNodeResult') {
      const resolve = pendingFetchResolvers.get(msg.reqId)
      if (resolve) {
        pendingFetchResolvers.delete(msg.reqId)
        resolve(msg.bytes ?? null)
      }
      return
    }
    if (msg.type === 'init') {
      compiledModule = await WebAssembly.compile(msg.wasmBytes)
      self.postMessage({ type: 'ready' })
      return
    }
    if (msg.type === 'putCasNodes') {
      for (const { hash, bytes } of msg.nodes ?? []) {
        const u8 = new Uint8Array(bytes)
        memCas.set(hash, u8)
        await idbPut(hash, u8)
      }
      self.postMessage({ type: 'putCasNodesOk', id: msg.id, count: (msg.nodes ?? []).length })
      return
    }
    if (msg.type === 'getCasNode') {
      const bytes = memCas.get(msg.hash) ?? (await idbGet(msg.hash))
      self.postMessage({ type: 'casNode', id: msg.id, hash: msg.hash, bytes: bytes ? bytes.slice() : null })
      return
    }
    if (msg.type === 'step') {
      const res = await runStepWithDemandFaults(msg)
      self.postMessage(
        {
          type: 'stepResult',
          id: msg.id,
          exitCode: res.exitCode,
          stdout: res.stdout,
          ramRoot: res.ramRoot,
          pagesPersisted: res.pagesPersisted,
          faultsHydrated: res.faultsHydrated,
        },
        [res.stdout.buffer],
      )
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: msg.id, error: err?.message ?? String(err) })
  }
}
