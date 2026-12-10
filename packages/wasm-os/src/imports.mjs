// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { extract } from 'tar-stream'
import semver from 'semver'
import { putPackageDag, putTreeDag } from '@chronolog/records'

const maxSize = 64 * 1024 * 1024
const hash = (bytes, algo = 'sha256', format = 'hex') => createHash(algo).update(bytes).digest(format)

export async function download(url, fetchFn, limit = maxSize) {
  const response = await fetchFn(url, { redirect: 'error' })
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

export function validMember(name) {
  return name.length <= 512 && !/[\\\0]/u.test(name) &&
    name.split('/').every(part => part && part !== '.' && part !== '..' && part !== '__proto__')
}

export async function importNpmTarballToCas(cas, { name, version, archive, integrity }) {
  const match = /^(sha512|sha256)-([a-zA-Z0-9+/]+=*)$/u.exec(integrity)
  if (!match || hash(archive, match[1], 'base64') !== match[2]) throw new Error('NPM_INTEGRITY_MISMATCH')
  const tar = extract()
  tar.end(gunzipSync(archive, { maxOutputLength: maxSize }))
  const files = Object.create(null)
  let count = 0
  for await (const entry of tar) {
    const { name: path, type } = entry.header
    if (type === 'directory') { entry.resume(); continue }
    const key = path.slice('package/'.length)
    if (++count > 16384 || type !== 'file' || !path.startsWith('package/') ||
        !validMember(key) || Object.hasOwn(files, key) || key.endsWith('.node')) throw new Error('NPM_INVALID_FILE:' + key)
    const chunks = []
    for await (const chunk of entry) chunks.push(chunk)
    files[key] = Buffer.concat(chunks)
  }
  const pkg = JSON.parse(files['package.json']?.toString() ?? 'null')
  if (pkg?.name !== name || pkg.version !== version) throw new Error('NPM_PACKAGE_MISMATCH')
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
  return { ...stored, ...(esm ? { entry } : {}), libRoot: tree.ref, integrity, sha256: hash(archive), fileCount: count }
}

export async function resolveNpm(cas, name, range, fetchFn) {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/u.test(name)) throw new Error('NPM_INVALID_NAME')
  const index = JSON.parse(await download('https://registry.npmjs.org/' + encodeURIComponent(name), fetchFn, 16 * 1024 * 1024))
  const version = semver.maxSatisfying(Object.keys(index.versions), range)
  if (!version) throw new Error('NPM_VERSION_MISSING:' + name)
  const { tarball, integrity } = index.versions[version].dist
  const url = new URL(tarball)
  if (url.origin !== 'https://registry.npmjs.org' || url.username || url.password) throw new Error('NPM_INVALID_URL')
  const archive = await download(url.href, fetchFn)
  const stored = await importNpmTarballToCas(cas, { name, version, archive, integrity })
  return { version, ...(stored.entry ? { entry: stored.entry } : {}), ref: stored.ref, sha256: stored.sha256, integrity, url: url.href }
}

export async function resolveWheel(name, version, fetchFn) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name) || !/^[0-9][A-Za-z0-9.+!-]*$/u.test(version)) throw new Error('PYPI_EXACT_VERSION_REQUIRED')
  const metadata = JSON.parse(await download('https://pypi.org/pypi/' + name + '/' + version + '/json', fetchFn, 4194304))
  const wheel = metadata.urls.find(x => !x.yanked && /-(?:py2\.)?py3-none-any\.whl$/u.test(x.filename))
  if (!wheel || !/^[a-f0-9]{64}$/u.test(wheel.digests?.sha256)) throw new Error('PYPI_PURE_WHEEL_MISSING:' + name)
  const url = new URL(wheel.url)
  if (url.origin !== 'https://files.pythonhosted.org' || url.username || url.password) throw new Error('PYPI_INVALID_URL')
  const wheelBytes = await download(url.href, fetchFn)
  return { name, version, expectedSha256: wheel.digests.sha256, wheelBytes, url: url.href }
}
