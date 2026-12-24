// SPDX-License-Identifier: MIT
// Reading the nixpkgs catalogue (nix-catalogue.mjs) in Node: the index this package ships, and its
// objects from the release the index names. The archive is one file of segments, one for each package;
// a package's segment is fetched on its own (an HTTP range), checked against its digest, and kept in
// `$XDG_CACHE_HOME/chronolog-os/nix-catalogue`. A package may have a release of its own instead (`nix`).
//
// `CHRONOLOG_NIX_CATALOGUE` names another index: a file (its archive may lie beside it) or an https URL.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, openSync, readFileSync, readSync, closeSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseCasRef } from '@chronolog/peer-session/kernel'
import { copyDags } from './converge.mjs'
import { decodeImageCasPack, privateImageCacheDir } from './image-cache.mjs'
import { checkNixCatalogue, putNixCatalogueRoot } from './nix-catalogue.mjs'

/** @import { Cas, CasRef, CasSource } from './shapes.mjs' */
/** @import { CataloguePackage, NixCatalogue } from './nix-catalogue.mjs' */
/** @typedef {{ catalogue: NixCatalogue, dir: string | null }} NixCatalogueSource an index, and the directory its archive may lie in */
/** @typedef {{ fetchFn?: typeof fetch, cacheDir?: string | null }} FetchOptions `cacheDir` null keeps nothing */

/** The index this package ships. */
export const NIX_CATALOGUE_PATH = resolve(import.meta.dirname, 'nix-catalogue.json')
const MAX_INDEX_BYTES = 16 * 1024 * 1024
const sha256 = (/** @type {Uint8Array} */ bytes) => createHash('sha256').update(bytes).digest('hex')

export function nixCatalogueCacheDir() {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'chronolog-os', 'nix-catalogue')
}

/** @type {Map<string, Promise<NixCatalogueSource>>} */
const loaded = new Map()
/**
 * The catalogue index: `from`, else `CHRONOLOG_NIX_CATALOGUE`, else the one this package ships.
 * @param {{ from?: string, fetchFn?: typeof fetch }} [options]
 * @returns {Promise<NixCatalogueSource>}
 */
export function loadNixCatalogue({ from = process.env.CHRONOLOG_NIX_CATALOGUE || NIX_CATALOGUE_PATH, fetchFn = globalThis.fetch } = {}) {
  const known = loaded.get(from)
  if (known) return known
  const load = (async () => {
    if (/^https:\/\//u.test(from)) {
      const bytes = await fetchRange(from, 0, null, MAX_INDEX_BYTES, fetchFn)
      return { catalogue: checkNixCatalogue(JSON.parse(new TextDecoder().decode(bytes))), dir: null }
    }
    return { catalogue: checkNixCatalogue(JSON.parse(readFileSync(resolve(from), 'utf8'))), dir: dirname(resolve(from)) }
  })()
  loaded.set(from, load)
  load.catch(() => loaded.delete(from))
  return load
}

/**
 * `bytes` bytes of `url` from `offset` (null: to its end). A server that ignores the range sends the whole file,
 * read only as far as needed. The caller checks the digest.
 * @param {string} url @param {number} offset @param {number | null} bytes @param {number} limit @param {typeof fetch} fetchFn
 */
async function fetchRange(url, offset, bytes, limit, fetchFn) {
  const response = await fetchFn(url, bytes === null ? {} : { headers: { Range: `bytes=${offset}-${offset + bytes - 1}` } })
  if (!response.ok || !response.body) throw new Error('HTTP ' + response.status)
  let skip = response.status === 206 || bytes === null ? 0 : offset
  const want = bytes ?? limit
  /** @type {Uint8Array[]} */
  const chunks = []
  let have = 0
  const reader = response.body.getReader()
  try {
    while (have < want) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = value.subarray(Math.min(skip, value.length), Math.min(value.length, skip + want - have))
      skip = Math.max(0, skip - value.length)
      if (chunk.length) { chunks.push(chunk); have += chunk.length }
    }
    if (bytes === null && have === want && !(await reader.read()).done) throw new Error('too large')
  } finally {
    await reader.cancel().catch(() => {})
  }
  return new Uint8Array(Buffer.concat(chunks, have))
}

/** @param {string} path @param {number} offset @param {number} bytes */
function readRange(path, offset, bytes) {
  const file = openSync(path, 'r')
  try {
    const out = new Uint8Array(bytes)
    let at = 0
    while (at < bytes) {
      const read = readSync(file, out, at, bytes - at, offset + at)
      if (read === 0) break
      at += read
    }
    return out.subarray(0, at)
  } finally { closeSync(file) }
}

/** @param {string} path @param {Uint8Array} bytes */
function writeWhole(path, bytes) {
  const tmp = `${path}.${randomUUID()}.tmp`
  writeFileSync(tmp, bytes, { mode: 0o600 })
  renameSync(tmp, path)
}

/**
 * An archive's file on this machine, if it is here whole.
 * @param {NixCatalogueSource} source @param {{ name: string, bytes: number }} archive @param {string | null} cache
 */
function localArchive({ dir }, archive, cache) {
  return [dir && join(dir, archive.name), cache && join(cache, archive.name)]
    .find(path => path && existsSync(path) && statSync(path).size === archive.bytes) ?? null
}

/**
 * The objects of one package: its segment, checked against the digest in the index.
 * @param {NixCatalogueSource} source @param {CataloguePackage} pkg @param {FetchOptions} options
 */
async function packageObjects(source, pkg, { fetchFn = globalThis.fetch, cacheDir = nixCatalogueCacheDir() }) {
  const { offset, bytes, sha256: digest, archive: own } = /** @type {NonNullable<CataloguePackage['objects']>} checkNixCatalogue */ (pkg.objects)
  const archive = own ? { ...own, bytes } : source.catalogue.archive
  const cache = privateImageCacheDir(cacheDir)
  const kept = cache && join(cache, digest + '.cimg')
  const file = localArchive(source, archive, cache)
  for (const read of [() => kept && existsSync(kept) ? new Uint8Array(readFileSync(kept)) : null, () => file && readRange(file, offset, bytes)]) {
    const segment = read()
    if (segment && sha256(segment) === digest) return decodeImageCasPack(segment).items
  }
  let segment
  try { segment = await fetchRange(archive.url, offset, bytes, bytes, fetchFn) } catch (error) {
    throw new Error(`NIX_CATALOGUE_UNAVAILABLE:${pkg.attr}: ${archive.url}: ${/** @type {Error} */ (error).message}`, { cause: error })
  }
  if (sha256(segment) !== digest) throw new Error(`NIX_CATALOGUE_DIGEST_MISMATCH:${pkg.attr}: ${archive.url}`)
  if (kept) writeWhole(kept, segment)
  return decodeImageCasPack(segment).items
}

/**
 * Where to copy catalogue objects from: a CasSource (converge.mjs `applyEnv` `sourceCas`) over the
 * packages `refs` name. A package's objects are fetched when a missing node asks for them.
 * @param {NixCatalogueSource} source @param {readonly CasRef[]} refs @param {FetchOptions} [options]
 * @returns {CasSource}
 */
export function nixCatalogueObjects(source, refs, options = {}) {
  const wanted = new Set(refs)
  const packages = source.catalogue.packages.filter(p => p.commands.some(c => wanted.has(c.ref)))
  /** @type {Map<string, Uint8Array>} */
  const nodes = new Map()
  let next = 0
  /** @type {Promise<void>} */
  let loading = Promise.resolve()
  return {
    async getRaw(hash) {
      while (!nodes.has(hash) && next < packages.length) {
        // One package at a time, the one that has the node first when it is a command's own
        loading = loading.then(async () => {
          if (nodes.has(hash) || next >= packages.length) return
          const own = packages.findIndex((p, i) => i >= next && p.commands.some(c => parseCasRef(c.ref) === hash))
          if (own > next) packages.splice(next, 0, ...packages.splice(own, 1))
          for (const item of await packageObjects(source, packages[next], options)) nodes.set(item.hash, item.bytes)
          next++
        })
        await loading
      }
      return nodes.get(hash) ?? null
    },
  }
}

/**
 * Bring the packages `refs` name into `cas`, whole and checked; nothing is fetched for what it holds.
 * @param {Cas} cas @param {NixCatalogueSource} source @param {readonly CasRef[]} refs @param {FetchOptions} [options]
 */
export async function provideNixPackages(cas, source, refs, options = {}) {
  await copyDags(cas, refs, nixCatalogueObjects(source, refs, options))
}

/**
 * Store the whole catalogue in `cas` and return its root: what a host does once, so that every page
 * it serves installs catalogue packages by ref (`applyEnv` `hostRoots`). Fetches the archive if it is
 * not on this machine. A host keeps the older roots its pages still name. `whole` tells what is
 * under the root, for Chronolog's `contentInStore({ store, whole })` in `LogServiceOptions.content`.
 * @param {Cas} cas
 * @param {FetchOptions & { source?: NixCatalogueSource }} [options]
 * @returns {Promise<{ root: CasRef, catalogue: NixCatalogue, whole: (hashes: readonly string[]) => Promise<boolean[]> }>}
 */
export async function storeNixCatalogue(cas, { source: given, ...options } = {}) {
  const source = given ?? await loadNixCatalogue(options)
  const { catalogue } = source
  const cache = privateImageCacheDir(options.cacheDir === undefined ? nixCatalogueCacheDir() : options.cacheDir)
  if (cache && !localArchive(source, catalogue.archive, cache)) {
    const { url, bytes, sha256: digest, name } = catalogue.archive
    let archive
    try { archive = await fetchRange(url, 0, null, bytes, options.fetchFn ?? globalThis.fetch) } catch (error) {
      throw new Error(`NIX_CATALOGUE_UNAVAILABLE: ${url}: ${/** @type {Error} */ (error).message}`, { cause: error })
    }
    if (sha256(archive) !== digest) throw new Error(`NIX_CATALOGUE_DIGEST_MISMATCH: ${url}`)
    writeWhole(join(cache, name), archive)
  }
  for (const pkg of catalogue.packages) await provideNixPackages(cas, source, pkg.commands.map(c => c.ref), options)
  const root = await putNixCatalogueRoot(cas, catalogue)
  if (root !== catalogue.root) throw new Error(`NIX_CATALOGUE_ROOT_MISMATCH:${root}`)
  const held = await cas.reachable([parseCasRef(root)])
  return { root, catalogue, whole: async hashes => hashes.map(hash => held.has(hash)) }
}
