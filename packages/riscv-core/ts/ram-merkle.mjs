//! Guest RAM as a content-addressed 64 KiB `MerklePageFile`.
//!
//! Invariant: every `ramRoot` this module produces commits to the *complete* guest RAM image
//! (pages absent from the tree are zero). Checkpoints are therefore self-contained, verifiable and
//! portable: any peer holding the CAS closure of a checkpoint can restore it bit-exactly.
//!
//! Local golden files (`CGOLD01`) are a pure *accelerator*: a golden is identified by the complete
//! `ramRoot` of its RAM image, and restoring checkpoint `R` on top of golden `G` loads the golden
//! natively and then applies exactly `diff(G, R)` (including pages that became zero). A missing,
//! mismatched or unreadable golden only costs speed, never correctness.
//!
//! Integrity comes from the CAS itself: `ContentAddressedStore` verifies every node it reads from
//! its byte store (`CAS_CORRUPT`), and peers replicate closures with `putManyVerified`, so a restore
//! never consumes bytes that do not hash to their address (tests/checkpoint-transfer-chaos.test.mjs).

import { readFileSync } from 'node:fs'
import { bytesToHex, decodeUtf8 } from '../../os-runtime/src/bytes.mjs'
import { MerklePageFile } from '@chronolog/records'

export const RAM_PAGE_SIZE = 65536
const ZERO_HASH_64 = '0'.repeat(64)
const FANOUT = 64
const HASH_BYTES = 32

export class CasSyncMissError extends Error {
  constructor(hash) {
    super(`CAS_SYNC_MISS:${hash}`)
    this.hash = hash
  }
}

/** Run a synchronous `MerklePageFile` operation, hydrating CAS nodes it faults on and retrying. */
export async function runWithCasHydration(cas, partition, fn) {
  for (;;) {
    try {
      return fn()
    } catch (err) {
      if (err instanceof CasSyncMissError) {
        const node = await cas.get(err.hash, partition)
        if (!node) throw new Error(`CAS_NODE_MISSING:${err.hash}`)
        continue
      }
      throw err
    }
  }
}

/**
 * Commit full 64 KiB `pages` (`{ pageIndex, bytes }`) on top of `baseRoot` (null = all-zero RAM)
 * and return the new complete RAM root. `byteLength` pins the file length (guest RAM size).
 */
export async function commitRamPages({ cas, partition = 'public', baseRoot = null, pages, byteLength = null }) {
  const batch = typeof cas.beginBatch === 'function' ? cas.beginBatch() : null
  try {
    const root = await runWithCasHydration(cas, partition, () => {
      const pf = new MerklePageFile({
        dbRoot: baseRoot,
        cas,
        partition,
        allowedReadPartitions: partition === 'public' ? ['public'] : [partition, 'public'],
        pageSize: RAM_PAGE_SIZE,
        onMissingCas: hash => { throw new CasSyncMissError(hash) },
      })
      for (const p of pages) pf.writeFrom(p.pageIndex * RAM_PAGE_SIZE, p.bytes)
      if (byteLength !== null && pf.byteLength < byteLength) pf.truncate(byteLength)
      return pf.commit()
    })
    if (batch && typeof cas.flushBatch === 'function') await cas.flushBatch(batch)
    return root
  } catch (err) {
    if (batch && typeof cas.rollbackBatch === 'function') cas.rollbackBatch(batch)
    throw err
  }
}

async function readManifest(cas, root, partition) {
  if (!root) return null
  const node = await cas.get(root, partition)
  if (!node) throw new Error(`MERKLE_RAM_MANIFEST_MISSING:${root}`)
  const m = JSON.parse(decodeUtf8(node.bytes))
  if (m.v !== 1 || m.pageSize !== RAM_PAGE_SIZE) throw new Error(`MERKLE_RAM_MANIFEST_UNSUPPORTED:${root}`)
  return m
}

/** Subtree reference `{ hash, depth }` viewed at a (possibly higher) tree level. */
async function childrenAt(cas, partition, ref, level) {
  const out = new Array(FANOUT).fill(null)
  if (ref === null) return out
  if (level > ref.depth) {
    // A shallower tree occupies slot 0 of every higher level.
    out[0] = ref
    return out
  }
  const node = await cas.get(ref.hash, partition)
  if (!node) throw new Error(`MERKLE_RAM_NODE_MISSING:${ref.hash}`)
  const raw = node.bytes
  if (raw.byteLength !== FANOUT * HASH_BYTES) throw new Error(`MERKLE_RAM_INTERIOR_CORRUPT:${ref.hash}`)
  for (let slot = 0; slot < FANOUT; slot++) {
    const off = slot * HASH_BYTES
    let zero = true
    for (let j = 0; j < HASH_BYTES; j++) if (raw[off + j] !== 0) { zero = false; break }
    if (!zero) out[slot] = { hash: bytesToHex(raw.subarray(off, off + HASH_BYTES)), depth: ref.depth - 1 }
  }
  return out
}

function sameRef(a, b) {
  return a === b || (a !== null && b !== null && a.hash === b.hash && a.depth === b.depth)
}

/**
 * Pages whose contents differ between RAM roots `baseRoot` and `nextRoot` (either may be null =
 * all-zero RAM), in ascending order: `{ pageIndex, bytes }` with `bytes === null` meaning the page
 * is zero in `nextRoot`. Cost is O(changed subtrees): identical subtree hashes are skipped.
 */
export async function diffRamPages(cas, baseRoot, nextRoot, partition = 'public') {
  if (baseRoot === nextRoot) return []
  const [bm, nm] = await Promise.all([readManifest(cas, baseRoot, partition), readManifest(cas, nextRoot, partition)])
  const toRef = m => (m && m.treeRoot && m.treeRoot !== ZERO_HASH_64 ? { hash: m.treeRoot, depth: m.depth } : null)
  const baseRef = toRef(bm)
  const nextRef = toRef(nm)
  const level = Math.max(bm?.depth ?? 0, nm?.depth ?? 0)
  const pages = []
  const walk = async (a, b, lvl, basePage) => {
    if (sameRef(a, b)) return
    if (lvl === 0) {
      if (b === null) {
        pages.push({ pageIndex: basePage, bytes: null })
      } else {
        const leaf = await cas.get(b.hash, partition)
        if (!leaf) throw new Error(`MERKLE_RAM_NODE_MISSING:${b.hash}`)
        if (leaf.bytes.byteLength !== RAM_PAGE_SIZE) throw new Error(`MERKLE_RAM_LEAF_CORRUPT:${b.hash}`)
        pages.push({ pageIndex: basePage, bytes: leaf.bytes })
      }
      return
    }
    const [ac, bc] = await Promise.all([childrenAt(cas, partition, a, lvl), childrenAt(cas, partition, b, lvl)])
    const stride = FANOUT ** (lvl - 1)
    const tasks = []
    for (let slot = 0; slot < FANOUT; slot++) {
      if (!sameRef(ac[slot], bc[slot])) tasks.push(walk(ac[slot], bc[slot], lvl - 1, basePage + slot * stride))
    }
    await Promise.all(tasks)
  }
  await walk(baseRef, nextRef, level, 0)
  pages.sort((x, y) => x.pageIndex - y.pageIndex)
  return pages
}

/** All non-zero pages of `ramRoot` (restore onto zeroed RAM). */
export async function loadSparseRamPages(cas, ramRoot, partition = 'public') {
  return (await diffRamPages(cas, null, ramRoot, partition)).filter(p => p.bytes !== null && !isZeroPage(p.bytes))
}

export function isZeroPage(bytes) {
  const words = new BigUint64Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 3)
  for (let i = 0; i < words.length; i++) if (words[i] !== 0n) return false
  return true
}

/**
 * Parse a `CGOLD01` golden file: `[magic:8][snap_len:u32][snap][bridge_len:u32][bridge_json]
 * [run_count:u32]{[start_page:u32][page_count:u32][pages...]}`.
 */
export function readGoldenFile(path) {
  const buf = readFileSync(path)
  if (buf.length < 12 || buf.subarray(0, 8).toString('latin1') !== 'CGOLD01\0') throw new Error('GOLDEN_BAD_MAGIC')
  let off = 8
  const snapLen = buf.readUInt32LE(off); off += 4
  const deviceSnapBytes = new Uint8Array(buf.buffer, buf.byteOffset + off, snapLen); off += snapLen
  const bridgeLen = buf.readUInt32LE(off); off += 4
  const bridgeJson = buf.subarray(off, off + bridgeLen).toString('utf8'); off += bridgeLen
  const runCount = buf.readUInt32LE(off); off += 4
  const pages = []
  for (let r = 0; r < runCount; r++) {
    const start = buf.readUInt32LE(off); off += 4
    const count = buf.readUInt32LE(off); off += 4
    for (let k = 0; k < count; k++) {
      if (off + RAM_PAGE_SIZE > buf.length) throw new Error('GOLDEN_TRUNCATED')
      pages.push({ pageIndex: start + k, bytes: new Uint8Array(buf.buffer, buf.byteOffset + off, RAM_PAGE_SIZE) })
      off += RAM_PAGE_SIZE
    }
  }
  return {
    deviceSnapBytes,
    bridgeState: bridgeJson && bridgeJson !== 'null' ? JSON.parse(bridgeJson) : null,
    pages,
  }
}

/**
 * Commit a golden file's complete RAM image into CAS and return its `ramRoot` (same root as one
 * commit of all pages: MerklePageFile roots depend only on final content + length).
 */
export async function ingestGoldenFile({ cas, path, partition = 'public', chunkPages = 128 }) {
  const { pages } = readGoldenFile(path)
  // Commit in chunks, yielding between them, so ingesting ~100 MiB never stalls the event loop
  // (the VM pump, vsock and SSH keep running while a golden's tree is built in the background).
  let root = null
  for (let i = 0; i < pages.length; i += chunkPages) {
    root = await commitRamPages({ cas, partition, baseRoot: root, pages: pages.slice(i, i + chunkPages) })
    await new Promise(r => setImmediate(r))
  }
  return root ?? commitRamPages({ cas, partition, baseRoot: null, pages: [] })
}
