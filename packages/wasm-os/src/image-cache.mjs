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

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { STARTER_PACKAGES } from './starter-packages.mjs'
import { optionalArtifactPath } from './optional-artifacts.mjs'

export const IMAGE_CAS_PACK_FORMAT = 'chronolog-image-cas-pack/v1'
const MAGIC = Buffer.from('CIMG1\0\0\0', 'ascii')
const HEX64 = /^[0-9a-f]{64}$/u

/** Default private directory for cached OS image CAS packs. */
export function defaultImageCacheDir() {
  const env = process.env.CHRONOLOG_IMAGE_CACHE
  if (env === '0' || env === 'false') return null
  if (typeof env === 'string' && env.trim()) return resolve(env.trim())
  return resolve(join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'chronolog-os', 'image-cas'))
}

/** Return `dir` created with 0o700, or null if symlinked, group/world-accessible, or foreign-owned. */
export function privateImageCacheDir(dir) {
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
function isPrivateFile(file) {
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink()) return false
    if (process.geteuid && (stat.uid !== process.geteuid() || (stat.mode & 0o077) !== 0)) return false
    return true
  } catch {
    return false
  }
}

function hashFileIfExists(hash, label, path) {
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

/**
 * Deterministic cache key covering every input to `osImageRoot(cas, { exceptions, dir })`:
 * the image manifests (`preinstalled.json`, `python.json`, `tool-builds.json`, `jobs.json`, `clang.json`), job file
 * stats, `chronolog-shell.wasm`, `os-topic.mjs`, `accounts.mjs`, and the exceptions profile.
 */
export function computeImageCacheKey({ dir, exceptions, shellWasmPath, osTopicPath, accountsPath }) {
  const hash = createHash('sha256')
  hash.update(IMAGE_CAS_PACK_FORMAT + '\0')
  hash.update(exceptions === 'wasm-eh-v1' ? 'wasm-eh-v1\0' : 'base\0')
  hashFileIfExists(hash, 'preinstalled', resolve(dir, 'preinstalled.json'))
  hashFileIfExists(hash, 'python', resolve(dir, 'python.json'))
  hashFileIfExists(hash, 'toolBuilds', resolve(dir, 'tool-builds.json'))
  const jobsBytes = hashFileIfExists(hash, 'jobs', resolve(dir, 'jobs.json'))
  if (jobsBytes) {
    try {
      const jobs = JSON.parse(jobsBytes.toString('utf8'))
      for (const [name, entry] of Object.entries(jobs?.programs ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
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
  const clangBytes = hashFileIfExists(hash, 'clang', resolve(dir, 'clang.json'))
  if (clangBytes) {
    try {
      const clang = JSON.parse(clangBytes.toString('utf8'))
      const installed = typeof clang?.dir === 'string' && existsSync(resolve(dir, 'artifacts', clang.dir))
      hash.update(`clangInstalled:${installed ? '1' : '0'}\0`)
    } catch {}
  }
  hashFileIfExists(hash, 'shell', shellWasmPath)
  hashFileIfExists(hash, 'osTopic', osTopicPath)
  hashFileIfExists(hash, 'accounts', accountsPath)
  const srcDir = dirname(osTopicPath)
  for (const name of ['os-browser.mjs', 'os.mjs', 'jobs.mjs', 'preinstalled.mjs', 'wasi-package.mjs', 'clang-image.mjs', 'effect-jobs.mjs', 'chronolog_pytest.py']) {
    hashFileIfExists(hash, `src:${name}`, resolve(srcDir, name))
  }
  for (const name of Object.keys(STARTER_PACKAGES).sort()) {
    if (name === 'filter') continue
    const wasmPath = STARTER_PACKAGES[name]?.wasmPath
    if (wasmPath && existsSync(wasmPath)) {
      const st = statSync(wasmPath)
      hash.update(`starter:${name}:${st.size}:${Math.trunc(st.mtimeMs)}\0`)
    } else {
      hash.update(`starter:${name}:missing\0`)
    }
  }
  const toolsContWasm = optionalArtifactPath('wasm-os-tools', 'chronolog-tools.continuation.wasm')
  const toolsContJson = optionalArtifactPath('wasm-os-tools', 'chronolog-tools.continuation.json')
  for (const [label, path] of [['toolsContWasm', toolsContWasm], ['toolsContJson', toolsContJson]]) {
    if (path && existsSync(path)) {
      const st = statSync(path)
      hash.update(`${label}:${st.size}:${Math.trunc(st.mtimeMs)}\0`)
    } else {
      hash.update(`${label}:missing\0`)
    }
  }
  return hash.digest('hex')
}

/** Encode `{ key, root }` metadata + array of `{ hash, bytes }` CAS nodes into one binary pack. */
export function encodeImageCasPack(meta, nodes) {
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
export function decodeImageCasPack(buf) {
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
    items[i] = { hash, bytes: view.subarray(off, off + len), partition: 'public' }
    off += len
  }
  if (off !== view.byteLength) throw new Error('IMAGE_CACHE_CORRUPT:trailing_bytes')
  return { meta, items }
}

function packPath(dir, key) {
  if (!HEX64.test(key)) throw new Error('IMAGE_CACHE_KEY_INVALID')
  return join(dir, `${key}.cimg`)
}

/**
 * Try to hydrate `cas` from a local content-keyed CAS pack for `key`.
 * Returns the cached `osImageRoot` descriptor on a verified hit, or `null` on miss/invalid pack.
 */
export async function loadImageCasPack(cas, key, { cacheDir = defaultImageCacheDir() } = {}) {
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
export async function saveImageCasPack(cas, key, root, { cacheDir = defaultImageCacheDir() } = {}) {
  const dir = privateImageCacheDir(cacheDir)
  if (dir === null || typeof root?.ref !== 'string') return false
  const file = packPath(dir, key)
  if (existsSync(file) && isPrivateFile(file)) return true
  try {
    // A pinned build the store lacks (a prebuilt tool build, which preparation pins without
    // storing: storeOsImageBuilds) is left out, not a reason to keep no pack.
    const builds = []
    for (const h of Array.isArray(root.builds) ? root.builds : []) {
      if (HEX64.test(h) && await cas.get(h, 'public') !== null) builds.push(h)
    }
    const roots = [root.ref.slice('cas:sha256-'.length), ...builds].filter(h => HEX64.test(h))
    const nodes = []
    if (typeof cas.exportOwnBodies === 'function') {
      // The store's own stored bodies, as it holds them, neither hashed nor decoded again: this
      // process just wrote and checked them, and loadImageCasPack verifies every one against its
      // hash on import (putManyVerified), so a pack altered on disk is refused and rebuilt.
      const own = await cas.exportOwnBodies(roots)
      if (own === null) return false
      for (const { hash, body } of own) nodes.push({ hash, bytes: body })
      nodes.sort((a, b) => a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0)
    } else if (typeof cas.getTransferBodies === 'function') {
      // Before Chronolog's exportOwnBodies (chronolog 32adff90): delete with the pin bump.
      // One read of each node: its stored body, checked against its hash once, with the links read
      // from those same bytes. A separate walk first (`cas.reachable`) read, hashed and decoded every
      // node of the image a second time: on a cold miss, one more pass over the whole image (bench-os
      // create-os-cold: +0.67 GB sha256Sync, +23k store reads).
      const BATCH = 256
      const seen = new Set(roots)
      let frontier = [...seen]
      while (frontier.length > 0) {
        const next = []
        for (let i = 0; i < frontier.length; i += BATCH) {
          const slice = frontier.slice(i, i + BATCH)
          const outcomes = await cas.getTransferBodies(slice, 'deflate-raw', { links: true })
          for (let j = 0; j < slice.length; j++) {
            const outcome = outcomes[j]
            if (!outcome?.ok || !outcome.value?.body) return false
            nodes.push({ hash: slice[j], bytes: outcome.value.body })
            for (const link of outcome.value.links ?? []) {
              if (!seen.has(link)) { seen.add(link); next.push(link) }
            }
          }
        }
        frontier = next
      }
      nodes.sort((a, b) => a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0)
    } else {
      for (const hash of [...await cas.reachable(roots)].sort()) {
        const raw = await cas.getRaw(hash, 'public')
        if (!raw) return false
        nodes.push({ hash, bytes: raw })
      }
    }
    const packed = encodeImageCasPack({ format: IMAGE_CAS_PACK_FORMAT, key, root }, nodes)
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, packed, { mode: 0o600 })
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}
