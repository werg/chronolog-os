// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { extract } from 'tar-stream'
import semver from 'semver'
import { putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'

const maxSize = 64 * 1024 * 1024
const maxNpmPackages = 64
const maxNpmAttempts = 128
/** @param {string | Uint8Array} bytes @param {string} [algo] @param {'hex' | 'base64' | 'base64url'} [format] */
const hash = (bytes, algo = 'sha256', format = 'hex') => createHash(algo).update(bytes).digest(format)

/** @param {string} url @param {typeof fetch} fetchFn @param {number} [limit] @param {RequestInit} [init] */
export async function download(url, fetchFn, limit = maxSize, init = undefined) {
  const response = await fetchFn(url, { ...init, redirect: 'error' })
  if (!response.ok) throw new Error('IMPORT_HTTP_' + response.status)
  if (!response.body || Number(response.headers.get('content-length')) > limit) throw new Error('IMPORT_SIZE')
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) throw new Error('IMPORT_SIZE')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

export function validMember(/** @type {string} */ name) {
  return name.length <= 512 && !/[\\\0]/u.test(name) &&
    name.split('/').every(part => part && part !== '.' && part !== '..' && part !== '__proto__')
}

/** @import { ContentAddressedStore } from '@chronolog/peer-session/kernel' */
/**
 * One npm release as an environment locks it.
 * @typedef {object} NpmRelease
 * @property {string} version
 * @property {string} [entry] The ESM entry, when the package has one.
 * @property {string} ref
 * @property {string} sha256
 * @property {string} integrity
 * @property {string} url
 * @property {Record<string, string>} [dependencies] name -> semver range
 */
/** @typedef {{ tarball: string, integrity: string }} NpmDist What the registry index says of one version's archive. */

/**
 * @param {ContentAddressedStore} cas
 * @param {{ name: string, version: string, archive: Uint8Array, integrity: string }} release
 */
export async function importNpmTarballToCas(cas, { name, version, archive, integrity }) {
  const match = /^(sha512|sha256)-([a-zA-Z0-9+/]+=*)$/u.exec(integrity)
  if (!match || hash(archive, match[1], 'base64') !== match[2]) throw new Error('NPM_INTEGRITY_MISMATCH')
  const tar = extract()
  tar.end(gunzipSync(archive, { maxOutputLength: maxSize }))
  /** @type {Record<string, Buffer>} */
  const files = Object.create(null)
  let count = 0
  for await (const entry of tar) {
    const { name: path, type } = entry.header
    if (type === 'directory') { entry.resume(); continue }
    const key = path.slice('package/'.length)
    if (++count > 16384 || type !== 'file' || !path.startsWith('package/') ||
        !validMember(key) || Object.hasOwn(files, key) || key.endsWith('.node')) throw new Error('NPM_INVALID_FILE:' + key)
    /** @type {Buffer[]} */
    const chunks = []
    for await (const chunk of entry) chunks.push(/** @type {Buffer} */ (chunk))
    files[key] = Buffer.concat(chunks)
  }
  const pkg = JSON.parse(files['package.json']?.toString() ?? 'null')
  if (pkg?.name !== name || pkg.version !== version) throw new Error('NPM_PACKAGE_MISMATCH')
  // Trust dependency declarations only from the integrity-checked package.json.
  // An optional dependency overrides a regular declaration of the same name.
  const declared = pkg.dependencies ?? {}
  if (typeof declared !== 'object' || Array.isArray(declared)) throw new Error('NPM_INVALID_DEPENDENCIES:' + name)
  const dependencies = Object.fromEntries(Object.keys(declared).sort()
    .filter(dep => !Object.hasOwn(pkg.optionalDependencies ?? {}, dep))
    .map(dep => [dep, declared[dep]]))
  const tree = await putTreeDag(cas, files, 'public')
  const stored = await putPackageDag(cas, {
    name, version, runtime: 'wasi-proc-v3', files: { 'package.json': files['package.json'] },
    tool: { libRoot: tree.ref, description: 'npm library ' + name + '@' + version },
  }, 'public')
  // Prefer explicit import/default exports. Preserve CJS-only packages as data.
  const root = pkg.exports?.['.'] ?? pkg.exports
  const target = (typeof root === 'string' ? root : root?.import?.default ?? root?.import ?? root?.default) ??
    pkg.module ?? pkg.main ?? (files['index.mjs'] ? 'index.mjs' : 'index.js')
  const entry = typeof target === 'string' ? target.replace(/^\.\//u, '') : null
  const esm = entry && Object.hasOwn(files, entry) &&
    (entry.endsWith('.mjs') || (entry.endsWith('.js') && (pkg.type === 'module' || pkg.module === target)))
  return { ...stored, dependencies, ...(esm ? { entry } : {}), libRoot: tree.ref, integrity, sha256: hash(archive), fileCount: count }
}

/** @param {string} name @param {unknown} range @returns {asserts range is string} */
function validateRequest(name, range) {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/u.test(name)) throw new Error('NPM_INVALID_NAME')
  if (typeof range !== 'string' || !range.trim() || !semver.validRange(range)) throw new Error('NPM_INVALID_RANGE:' + name)
}

/**
 * @param {ContentAddressedStore} cas
 * @param {string} name
 * @param {string} version
 * @param {NpmDist} dist
 * @param {typeof fetch} fetchFn
 * @returns {Promise<NpmRelease>}
 */
async function fetchRelease(cas, name, version, dist, fetchFn) {
  const { tarball, integrity } = dist
  const url = new URL(tarball)
  if (url.origin !== 'https://registry.npmjs.org' || url.username || url.password) throw new Error('NPM_INVALID_URL')
  const archive = await download(url.href, fetchFn)
  const { entry, ref, sha256, dependencies } = await importNpmTarballToCas(cas, { name, version, archive, integrity })
  return {
    version, ...(entry ? { entry } : {}), ref, sha256, integrity, url: url.href,
    ...(Object.keys(dependencies).length ? { dependencies } : {}),
  }
}

// QuickJS has one bare import map per environment. Resolve a single version per
// name, trying lower candidates when a later edge narrows a range. Never retry
// a failed download or integrity check as a different version.
/**
 * @param {ContentAddressedStore} cas
 * @param {readonly { name: string, range: string }[]} requests
 * @param {typeof fetch} fetchFn
 * @returns {Promise<Map<string, NpmRelease>>}
 */
export async function resolveNpmGraph(cas, requests, fetchFn) {
  /** @type {Map<string, Record<string, NpmDist>>} */
  const indexes = new Map()
  /** @type {Map<string, NpmRelease>} */
  const releases = new Map()
  /** @type {Map<string, string[]>} */
  const roots = new Map()
  for (const { name, range } of requests) {
    validateRequest(name, range)
    if (!roots.has(name)) roots.set(name, [])
    const ranges = /** @type {string[]} */ (roots.get(name))
    ranges.push(range)
  }

  let attempts = 0
  /** @type {string | undefined} */
  let conflict
  /**
   * @param {Map<string, NpmRelease>} selected
   * @param {Map<string, string[]>} constraints
   * @returns {Promise<Map<string, NpmRelease> | null>}
   */
  async function select(selected, constraints) {
    if (constraints.size > maxNpmPackages) throw new Error('NPM_GRAPH_LIMIT')
    const name = [...constraints.keys()].find(key => !selected.has(key))
    if (name === undefined) return selected
    if (!indexes.has(name)) {
      if (indexes.size >= maxNpmPackages) throw new Error('NPM_GRAPH_LIMIT')
      const url = 'https://registry.npmjs.org/' + encodeURIComponent(name)
      // Request npm's abbreviated install packument (typically 10-50x smaller than full metadata).
      const { versions } = JSON.parse((await download(url, fetchFn, 16 * 1024 * 1024, {
        headers: { Accept: 'application/vnd.npm.install-v1+json, application/json;q=0.9' },
      })).toString('utf8'))
      indexes.set(name, Object.fromEntries(Object.entries(/** @type {Record<string, { dist: NpmDist }>} */ (versions)).map(([v, data]) => [v, data.dist])))
    }
    const versions = /** @type {Record<string, NpmDist>} */ (indexes.get(name))
    const ranges = /** @type {string[]} */ (constraints.get(name))
    const candidates = Object.keys(versions)
      .filter(v => ranges.every(r => semver.satisfies(v, r)))
      .sort((a, b) => semver.rcompare(a, b) || (a < b ? -1 : a > b ? 1 : 0))
    if (!candidates.length) conflict = name
    for (const version of candidates) {
      if (++attempts > maxNpmAttempts) throw new Error('NPM_GRAPH_LIMIT')
      const key = name + '@' + version
      if (!releases.has(key)) releases.set(key, await fetchRelease(cas, name, version, versions[version], fetchFn))
      const item = /** @type {NpmRelease} */ (releases.get(key))
      const next = new Map(selected).set(name, item)
      const required = new Map(constraints)
      let compatible = true
      for (const [dep, range] of Object.entries(item.dependencies ?? {})) {
        validateRequest(dep, range)
        if (next.has(dep) && !semver.satisfies(/** @type {NpmRelease} */ (next.get(dep)).version, range)) {
          conflict = dep
          compatible = false
          break
        }
        required.set(dep, [...(required.get(dep) ?? []), range])
        if (required.size > maxNpmPackages) throw new Error('NPM_GRAPH_LIMIT')
      }
      if (!compatible) continue
      const solution = await select(next, required)
      if (solution) return solution
    }
    return null
  }
  const solution = await select(new Map(), roots)
  if (!solution) throw new Error('NPM_VERSION_MISSING:' + conflict)
  return solution
}

/** @param {string} name @param {string} version exact @param {typeof fetch} fetchFn */
export async function resolveWheel(name, version, fetchFn) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name) || !/^[0-9][A-Za-z0-9.+!-]*$/u.test(version)) throw new Error('PYPI_EXACT_VERSION_REQUIRED')
  const metadata = JSON.parse((await download('https://pypi.org/pypi/' + name + '/' + version + '/json', fetchFn, 4194304)).toString('utf8'))
  const wheel = metadata.urls.find((/** @type {{ yanked?: boolean, filename: string, url: string, digests?: { sha256: string } }} */ x) => !x.yanked && /-(?:py2\.)?py3-none-any\.whl$/u.test(x.filename))
  if (!wheel || !/^[a-f0-9]{64}$/u.test(wheel.digests?.sha256)) throw new Error('PYPI_PURE_WHEEL_MISSING:' + name)
  const url = new URL(wheel.url)
  if (url.origin !== 'https://files.pythonhosted.org' || url.username || url.password) throw new Error('PYPI_INVALID_URL')
  const wheelBytes = await download(url.href, fetchFn)
  return { name, version, expectedSha256: wheel.digests.sha256, wheelBytes, url: url.href }
}
