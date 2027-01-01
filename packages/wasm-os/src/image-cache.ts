// SPDX-License-Identifier: MIT
//! Content-keyed local CAS pack cache for `osImageRoot()` (Node-only; never imported by browsers).
//!
//! Hydrates a fresh CAS in hundreds of milliseconds instead of re-unpacking wheels and re-hashing
//! gigabytes of CBOR/SHA-256 on every cold `createOs()`. Every node is re-verified on load through
//! `cas.putManyVerified()` (so tampered or corrupted cache files are rejected and rebuilt), and the
//! cache directory enforces strict user-only permissions (`0o700` dir, `0o600` files, no symlinks).
//!
//! Opt out with `CHRONOLOG_IMAGE_CACHE=0`, or set a custom private directory with
//! `CHRONOLOG_IMAGE_CACHE=/path/to/dir`.
//!
//! The directory is bounded: a hit marks its pack as used, and each save evicts the least recently
//! used packs past `CHRONOLOG_IMAGE_CACHE_MAX_BYTES` (default 8 GiB). Keys cover sources and file
//! times, so every rebuild and mutation copy writes a new pack; unbounded, they filled the disk.

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { STARTER_PACKAGES } from './starter-packages.ts'
import { toolJobFiles } from './optional-artifacts.ts'
import { TOOL_JOBS } from './effect-jobs.ts'

export const IMAGE_CAS_PACK_FORMAT = 'chronolog-image-cas-pack/v1'
const MAGIC = Buffer.from('CIMG1\0\0\0', 'ascii')
const HEX64 = /^[0-9a-f]{64}$/u
const PACK_NAME = /^[0-9a-f]{64}\.cimg$/u
const STALE_TMP_MS = 60 * 60 * 1000
const DEFAULT_MAX_BYTES = 8 * 1024 ** 3

/** The cache's byte budget: `CHRONOLOG_IMAGE_CACHE_MAX_BYTES`, else 8 GiB. */
export function imageCacheMaxBytes(env = process.env) {
  const value = Number(env.CHRONOLOG_IMAGE_CACHE_MAX_BYTES)
  return Number.isSafeInteger(value) && value >= 0 ? value : DEFAULT_MAX_BYTES
}

/**
 * Evict the least recently used packs of `dir` until the rest fit `maxBytes`, never `keep` (the
 * pack just written), and remove temporary files a killed save left over an hour ago. Returns the
 * names removed.
 */
export function pruneImageCache(dir: string, { maxBytes = imageCacheMaxBytes(), keep = null, now = Date.now() }: { maxBytes?: number, keep?: string | null, now?: number } = {}) {
  const removed: string[] = []
  const packs: { name: string, path: string, size: number, used: number }[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    let stat
    try { stat = lstatSync(path) } catch { continue }
    if (!stat.isFile()) continue
    if (name.endsWith('.tmp') && now - stat.mtimeMs > STALE_TMP_MS) {
      try { unlinkSync(path); removed.push(name) } catch {}
    } else if (PACK_NAME.test(name)) {
      packs.push({ name, path, size: stat.size, used: stat.mtimeMs })
    }
  }
  packs.sort((a, b) => b.used - a.used)
  const kept = keep ? packs.find(pack => pack.path === keep)?.size ?? 0 : 0
  let budget = maxBytes - kept
  for (const pack of packs) {
    if (pack.path === keep) continue
    // Strictly least recently used: once a pack does not fit, it and every older one go
    if (pack.size <= budget) { budget -= pack.size; continue }
    budget = -1
    try { unlinkSync(pack.path); removed.push(pack.name) } catch {}
  }
  return removed
}

function markUsed(file: string) {
  const now = new Date()
  try { utimesSync(file, now, now) } catch {}
}

/** Default private directory for cached OS image CAS packs. */
export function defaultImageCacheDir() {
  const env = process.env.CHRONOLOG_IMAGE_CACHE
  if (env === '0' || env === 'false') return null
  if (typeof env === 'string' && env.trim()) return resolve(env.trim())
  return resolve(join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'chronolog-os', 'image-cas'))
}

/** Return `dir` created with 0o700, or null if symlinked, group/world-accessible, or foreign-owned. */
export function privateImageCacheDir(dir: string | null) {
  if (!dir) return null
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null
    if (process.geteuid && (stat.uid !== process.geteuid() || (stat.mode & 0o077) !== 0)) return null
    return dir
  } catch {
    return null
  }
}

/** Return true iff `file` is a regular file owned by this user with no group/other access bits. */
function isPrivateFile(file: string) {
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink()) return false
    if (process.geteuid && (stat.uid !== process.geteuid() || (stat.mode & 0o077) !== 0)) return false
    return true
  } catch {
    return false
  }
}

function hashFileIfExists(hash: import('node:crypto').Hash, label: string, path: string) {
  hash.update(label)
  if (!existsSync(path)) {
    hash.update('\0missing\0')
    return null
  }
  const bytes = readFileSync(path)
  hash.update(`\0${bytes.byteLength}\0`)
  hash.update(bytes)
  return bytes
}

/** What decides an image besides the files that its indexes name: the modules that store and bind it, and what Python starts with. */
export const IMAGE_SOURCES = Object.freeze([
  'os.mjs', 'os-browser.mjs', 'os-name.mjs', 'os-topic.mjs', 'accounts.mjs', 'processes.mjs', 'preinstalled.mjs', 'program-forms.mjs', 'program-limits.mjs', 'continuation-file.mjs',
  'clang-image.mjs', 'rust-image.mjs', 'node-image.mjs', 'bun-image.mjs', 'jobs.mjs', 'nix-catalogue.mjs', 'wasi-package.mjs',
  'cpython.mjs', 'starter-packages.mjs', 'packages.mjs', 'zip.mjs', 'effect-jobs.mjs', 'start-files.mjs', 'start-files.generated.mjs',
  'chronolog.py', 'chronolog_ipython.py', 'chronolog_kernel.py', 'chronolog_pip.py',
  'sitecustomize.py', 'chronolog_pytest.py', 'chronolog_hot.py', 'chronolog_jit.py', 'chronolog_kernels.py', 'chronolog_adapt.py',
])

export interface ComputeImageCacheKeyOptions {
  dir: string
  shellWasmPath: string
  osTopicPath: string
  accountsPath: string
}
/**
 * Deterministic cache key covering every input to `osImageRoot(cas, { dir })`:
 * every index of the image (`preinstalled.json`, `python.json`, `node.json` and so on), job file stats,
 * `chronolog-shell.wasm` and IMAGE_SOURCES.
 */
export function computeImageCacheKey({ dir, shellWasmPath, osTopicPath, accountsPath }: ComputeImageCacheKeyOptions) {
  const hash = createHash('sha256')
  hash.update(IMAGE_CAS_PACK_FORMAT + '\0')
  let jobsBytes: Buffer | null = null
  for (const name of existsSync(dir) ? readdirSync(dir).filter(file => file.endsWith('.json') && file !== 'package.json').sort() : []) {
    const bytes = hashFileIfExists(hash, name, resolve(dir, name))
    if (name === 'jobs.json') jobsBytes = bytes
    try {
      // A toolchain that is named and not fetched is not in the image
      const at = (JSON.parse(bytes!.toString('utf8')) as { dir?: unknown } | null)?.dir
      if (typeof at === 'string') hash.update(`installed:${existsSync(resolve(dir, 'artifacts', at))}\0`)
    } catch { /* Its bytes are in the key */ }
  }
  if (jobsBytes) {
    try {
      const jobs = JSON.parse(jobsBytes.toString('utf8'))
      for (const [name, entry] of Object.entries(((jobs?.programs ?? {}) as Record<string, { file?: unknown } | null>)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
        const file = typeof entry?.file === 'string' ? resolve(dir, entry.file) : null
        if (file && existsSync(file)) {
          const st = statSync(file)
          hash.update(`job:${name}:${st.size}:${Math.trunc(st.mtimeMs)}\0`)
        } else {
          hash.update(`job:${name}:missing\0`)
        }
      }
    } catch {}
  }
  hashFileIfExists(hash, 'shell', shellWasmPath)
  const srcDir = dirname(osTopicPath)
  const srcExt = osTopicPath.endsWith('.ts') ? '.ts' : osTopicPath.endsWith('.mjs') ? '.mjs' : '.js'
  const customPaths: Record<string, string> = { 'os-topic.mjs': osTopicPath, 'accounts.mjs': accountsPath }
  for (const name of [...IMAGE_SOURCES, 'nix-catalogue.json']) {
    const file = customPaths[name] ?? resolve(srcDir, name.endsWith('.mjs') ? name.slice(0, -4) + srcExt : name)
    hashFileIfExists(hash, `src:${name}`, file)
  }
  for (const name of Object.keys(STARTER_PACKAGES).sort()) {
    const spec = STARTER_PACKAGES[name]
    const wasmPath = spec?.wasmPath
    if (wasmPath && existsSync(wasmPath)) {
      const st = statSync(wasmPath)
      hash.update(`starter:${name}:${st.size}:${Math.trunc(st.mtimeMs)}\0`)
    } else {
      hash.update(`starter:${name}:missing\0`)
    }
    const libZipPath = spec?.libZipPath
    if (libZipPath && existsSync(libZipPath)) {
      const st = statSync(libZipPath)
      hash.update(`starter-lib:${name}:${st.size}:${Math.trunc(st.mtimeMs)}\0`)
    }
  }
  for (const { program } of TOOL_JOBS) {
    const files = toolJobFiles(program)
    for (const path of files === null ? [] : [files.wasm, files.json]) {
      const st = statSync(path)
      hash.update(`job:${program}:${st.size}:${Math.trunc(st.mtimeMs)}\0`)
    }
    if (files === null) hash.update(`job:${program}:missing\0`)
  }
  return hash.digest('hex')
}

import type { ContentAddressedStore } from '@chronolog/peer-session/kernel'
/** What of an `osImageRoot` descriptor the cache reads. */
export type ImageRoot = { ref: string, builds?: string[] }
export type ImagePackMeta = { format: string, key: string, root: ImageRoot }

/** Encode `{ key, root }` metadata + array of `{ hash, bytes }` CAS nodes into one binary pack. */
export function encodeImageCasPack(meta: unknown, nodes: readonly { hash: string, bytes: Uint8Array }[]) {
  const metaBytes = Buffer.from(JSON.stringify(meta), 'utf8')
  let total = MAGIC.byteLength + 4 + metaBytes.byteLength + 4
  for (const node of nodes) total += 32 + 4 + node.bytes.byteLength
  const out = Buffer.allocUnsafe(total)
  let off = 0
  MAGIC.copy(out, off); off += MAGIC.byteLength
  out.writeUInt32BE(metaBytes.byteLength, off); off += 4
  metaBytes.copy(out, off); off += metaBytes.byteLength
  out.writeUInt32BE(nodes.length, off); off += 4
  for (const node of nodes) {
    Buffer.from(node.hash, 'hex').copy(out, off); off += 32
    out.writeUInt32BE(node.bytes.byteLength, off); off += 4
    out.set(node.bytes, off); off += node.bytes.byteLength
  }
  return out
}

/** Decode a binary CAS pack, validating framing strictly before returning `{ meta, items }`. */
/** `meta` is what the pack says: check it before use. */
export function decodeImageCasPack(buf: Uint8Array | ArrayBuffer): { meta: Partial<ImagePackMeta> | null, items: { hash: string, bytes: Uint8Array, partition: 'public' }[] } {
  const view = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  if (view.byteLength < MAGIC.byteLength + 8) throw new Error('IMAGE_CACHE_CORRUPT:truncated_header')
  for (let i = 0; i < MAGIC.byteLength; i++) {
    if (view[i] !== MAGIC[i]) throw new Error('IMAGE_CACHE_CORRUPT:bad_magic')
  }
  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength)
  let off = MAGIC.byteLength
  const metaLen = dv.getUint32(off); off += 4
  if (metaLen === 0 || off + metaLen + 4 > view.byteLength) throw new Error('IMAGE_CACHE_CORRUPT:bad_meta')
  const meta = JSON.parse(Buffer.from(view.buffer, view.byteOffset + off, metaLen).toString('utf8'))
  off += metaLen
  const count = dv.getUint32(off); off += 4
  const items = new Array(count)
  for (let i = 0; i < count; i++) {
    if (off + 36 > view.byteLength) throw new Error('IMAGE_CACHE_CORRUPT:truncated_frame')
    const hash = Buffer.from(view.buffer, view.byteOffset + off, 32).toString('hex')
    off += 32
    const len = dv.getUint32(off); off += 4
    if (off + len > view.byteLength) throw new Error('IMAGE_CACHE_CORRUPT:truncated_body')
    items[i] = { hash, bytes: view.subarray(off, off + len), partition: ('public' as const) }
    off += len
  }
  if (off !== view.byteLength) throw new Error('IMAGE_CACHE_CORRUPT:trailing_bytes')
  return { meta, items }
}

function packPath(dir: string, key: string) {
  if (!HEX64.test(key)) throw new Error('IMAGE_CACHE_KEY_INVALID')
  return join(dir, `${key}.cimg`)
}

/**
 * Try to hydrate `cas` from a local content-keyed CAS pack for `key`.
 * Returns the cached `osImageRoot` descriptor on a verified hit, or `null` on miss/invalid pack.
 */
export async function loadImageCasPack(cas: ContentAddressedStore, key: string, { cacheDir = defaultImageCacheDir() } = {}) {
  const dir = privateImageCacheDir(cacheDir)
  if (dir === null) return null
  const file = packPath(dir, key)
  if (!existsSync(file) || !isPrivateFile(file)) return null
  try {
    const { meta, items } = decodeImageCasPack(readFileSync(file))
    if (meta?.format !== IMAGE_CAS_PACK_FORMAT || meta?.key !== key || typeof meta?.root?.ref !== 'string') return null
    const rootHash = meta.root.ref.slice('cas:sha256-'.length)
    if (!HEX64.test(rootHash)) return null
    if (typeof cas.putManyVerified === 'function') {
      const BATCH = 256
      const hasBatch = typeof cas.beginBatch === 'function' && typeof cas.flushBatch === 'function'
      const tx = hasBatch ? cas.beginBatch() : null
      try {
        for (let i = 0; i < items.length; i += BATCH) {
          await cas.putManyVerified(items.slice(i, i + BATCH))
        }
        if (tx) await cas.flushBatch(tx)
      } catch (err) {
        if (tx) cas.rollbackBatch?.(tx)
        throw err
      }
    } else {
      for (const item of items) await cas.putRaw(item.hash, item.bytes, 'public')
    }
    if (!await cas.ensureLoaded(rootHash, 'public')) return null
    markUsed(file)
    return meta.root
  } catch {
    // Corrupted or tampered cache entry: unlink best-effort and fall back to cold build.
    try { unlinkSync(file) } catch {}
    return null
  }
}

/**
 * Persist all public CAS nodes reachable from `root.ref` and `root.builds` into a private
 * content-keyed pack file so future fresh CAS instances hydrate in < 500 ms.
 */
export async function saveImageCasPack(cas: ContentAddressedStore, key: string, root: ImageRoot, { cacheDir = defaultImageCacheDir() } = {}) {
  const dir = privateImageCacheDir(cacheDir)
  if (dir === null || typeof root?.ref !== 'string') return false
  const file = packPath(dir, key)
  if (existsSync(file) && isPrivateFile(file)) { markUsed(file); return true }
  try {
    // A pinned build the store lacks (a prebuilt tool build, which preparation pins without
    // storing: storeOsImageBuilds) is left out, not a reason to keep no pack.
    const buildCandidates = (Array.isArray(root.builds) ? root.builds : []).filter(h => HEX64.test(h))
    const loadedBuilds = buildCandidates.length > 0 && typeof cas.ensureLoadedMany === 'function'
      ? await cas.ensureLoadedMany(buildCandidates, 'public')
      : null
    const builds: string[] = []
    for (let i = 0; i < buildCandidates.length; i++) {
      const h = buildCandidates[i]!
      if (loadedBuilds !== null ? loadedBuilds[i] === true : await cas.get(h, 'public') !== null) builds.push(h)
    }
    const roots = [root.ref.slice('cas:sha256-'.length), ...builds].filter(h => HEX64.test(h))
    // The store's own stored bodies, as it holds them, neither hashed nor decoded again: this
    // process just wrote and checked them, and loadImageCasPack verifies every one against its
    // hash on import (putManyVerified), so a pack altered on disk is refused and rebuilt.
    const own = await cas.exportOwnBodies(roots)
    if (own === null) return false
    const nodes = own.map(({ hash, body }) => ({ hash, bytes: body }))
    nodes.sort((a, b) => a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0)
    const packed = encodeImageCasPack({ format: IMAGE_CAS_PACK_FORMAT, key, root }, nodes)
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, packed, { mode: 0o600 })
    renameSync(tmp, file)
    pruneImageCache(dir, { keep: file })
    return true
  } catch {
    return false
  }
}
