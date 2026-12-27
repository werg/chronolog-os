// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { extract } from 'tar-stream'
import semver from 'semver'
import { putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'

const maxSize = 64 * 1024 * 1024
const maxNpmPackages = 64
const maxNpmAttempts = 128
const hash = (bytes: string | Uint8Array, algo: string = 'sha256', format: 'hex' | 'base64' | 'base64url' = 'hex') => createHash(algo).update(bytes).digest(format)

export async function download(url: string, fetchFn: typeof fetch, limit: number = maxSize, init?: RequestInit) {
  return readBody(await fetchFn(url, { ...init, redirect: 'error' }), limit)
}

/** The body of a successful response, at most `limit` bytes of it. */
export async function readBody(response: Response, limit: number) {
  if (!response.ok) throw new Error('IMPORT_HTTP_' + response.status)
  if (!response.body || Number(response.headers.get('content-length')) > limit) throw new Error('IMPORT_SIZE')
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) throw new Error('IMPORT_SIZE')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

export function validMember(name: string) {
  return name.length <= 512 && !/[\\\0]/u.test(name) &&
    name.split('/').every(part => part && part !== '.' && part !== '..' && part !== '__proto__')
}

import type { ContentAddressedStore } from '@chronolog/peer-session/kernel'
/** One npm release as an environment locks it. */
export interface NpmRelease {
  version: string
  entry?: string // The ESM entry, when the package has one.
  ref: string
  sha256: string
  integrity: string
  url: string
  dependencies?: Record<string, string> // name -> semver range
}
/** What the registry index says of one version's archive. */
export type NpmDist = { tarball: string, integrity: string }

export async function importNpmTarballToCas(cas: ContentAddressedStore, { name, version, archive, integrity }: { name: string, version: string, archive: Uint8Array, integrity: string }) {
  const match = /^(sha512|sha256)-([a-zA-Z0-9+/]+=*)$/u.exec(integrity)
  if (!match || hash(archive, match[1], 'base64') !== match[2]) throw new Error('NPM_INTEGRITY_MISMATCH')
  const tar = extract()
  tar.end(gunzipSync(archive, { maxOutputLength: maxSize }))
  const files: Record<string, Buffer> = Object.create(null)
  let count = 0
  for await (const entry of tar) {
    const { name: path, type } = entry.header
    if (type === 'directory') { entry.resume(); continue }
    const key = path.slice('package/'.length)
    if (++count > 16384 || type !== 'file' || !path.startsWith('package/') ||
        !validMember(key) || Object.hasOwn(files, key) || key.endsWith('.node')) throw new Error('NPM_INVALID_FILE:' + key)
    const chunks: Buffer[] = []
    for await (const chunk of entry) chunks.push((chunk as Buffer))
    files[key] = Buffer.concat(chunks)
  }
  const pkgJson = files['package.json']
  const pkg = JSON.parse(pkgJson?.toString() ?? 'null')
  if (!pkgJson || pkg?.name !== name || pkg.version !== version) throw new Error('NPM_PACKAGE_MISMATCH')
  // Trust dependency declarations only from the integrity-checked package.json.
  // An optional dependency overrides a regular declaration of the same name.
  const declared = pkg.dependencies ?? {}
  if (typeof declared !== 'object' || Array.isArray(declared)) throw new Error('NPM_INVALID_DEPENDENCIES:' + name)
  const dependencies = Object.fromEntries(Object.keys(declared).sort()
    .filter(dep => !Object.hasOwn(pkg.optionalDependencies ?? {}, dep))
    .map(dep => [dep, declared[dep]]))
  const tree = await putTreeDag(cas, files, 'public')
  const stored = await putPackageDag(cas, {
    name, version, runtime: 'wasi-proc-v3', files: { 'package.json': pkgJson },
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

function validateRequest(name: string, range: unknown): asserts range is string {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/u.test(name)) throw new Error('NPM_INVALID_NAME')
  if (typeof range !== 'string' || !range.trim() || !semver.validRange(range)) throw new Error('NPM_INVALID_RANGE:' + name)
}

async function fetchRelease(cas: ContentAddressedStore, name: string, version: string, dist: NpmDist, fetchFn: typeof fetch): Promise<NpmRelease> {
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
export async function resolveNpmGraph(cas: ContentAddressedStore, requests: readonly { name: string, range: string }[], fetchFn: typeof fetch): Promise<Map<string, NpmRelease>> {
  const indexes: Map<string, Record<string, NpmDist>> = new Map()
  const releases: Map<string, NpmRelease> = new Map()
  const roots: Map<string, string[]> = new Map()
  for (const { name, range } of requests) {
    validateRequest(name, range)
    if (!roots.has(name)) roots.set(name, [])
    const ranges = (roots.get(name) as string[])
    ranges.push(range)
  }

  let attempts = 0
  let conflict: string | undefined
  async function select(selected: Map<string, NpmRelease>, constraints: Map<string, string[]>): Promise<Map<string, NpmRelease> | null> {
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
      indexes.set(name, Object.fromEntries(Object.entries((versions as Record<string, { dist: NpmDist }>)).map(([v, data]) => [v, data.dist])))
    }
    const versions = (indexes.get(name) as Record<string, NpmDist>)
    const ranges = (constraints.get(name) as string[])
    const candidates = Object.keys(versions)
      .filter(v => ranges.every(r => semver.satisfies(v, r)))
      .sort((a, b) => semver.rcompare(a, b) || (a < b ? -1 : a > b ? 1 : 0))
    if (!candidates.length) conflict = name
    for (const version of candidates) {
      if (++attempts > maxNpmAttempts) throw new Error('NPM_GRAPH_LIMIT')
      const dist = versions[version]
      if (!dist) continue
      const key = name + '@' + version
      if (!releases.has(key)) releases.set(key, await fetchRelease(cas, name, version, dist, fetchFn))
      const item = (releases.get(key) as NpmRelease)
      const next = new Map(selected).set(name, item)
      const required = new Map(constraints)
      let compatible = true
      for (const [dep, range] of Object.entries(item.dependencies ?? {})) {
        validateRequest(dep, range)
        if (next.has(dep) && !semver.satisfies((next.get(dep) as NpmRelease).version, range)) {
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

export async function resolveWheel(name: string, version: string, fetchFn: typeof fetch) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name) || !/^[0-9][A-Za-z0-9.+!-]*$/u.test(version)) throw new Error('PYPI_EXACT_VERSION_REQUIRED')
  const metadata = JSON.parse((await download('https://pypi.org/pypi/' + name + '/' + version + '/json', fetchFn, 4194304)).toString('utf8'))
  const wheel = metadata.urls.find((x: { yanked?: boolean, filename: string, url: string, digests?: { sha256: string } }) => !x.yanked && /-(?:py2\.)?py3-none-any\.whl$/u.test(x.filename))
  if (!wheel || !/^[a-f0-9]{64}$/u.test(wheel.digests?.sha256)) throw new Error('PYPI_PURE_WHEEL_MISSING:' + name)
  const url = new URL(wheel.url)
  if (url.origin !== 'https://files.pythonhosted.org' || url.username || url.password) throw new Error('PYPI_INVALID_URL')
  const wheelBytes = await download(url.href, fetchFn)
  return { name, version, expectedSha256: wheel.digests.sha256, wheelBytes, url: url.href }
}
