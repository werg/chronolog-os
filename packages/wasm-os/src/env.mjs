//! Declarative Agentic Sandbox Manifest (`chronolog.env.json` / `chronolog-env/v1`),
//! Deterministic Lockfiles (`chronolog.lock.json`), and Upstream Ecosystem Importers:
//! - PyPI pure-Python wheels (`py3-none-any.whl`) -> demand-paged CAS `chronolog-tree/v1` `libRoot`
//! - OCI 1.1 Wasm artifacts (`oci://ghcr.io/...`, `wkg`) -> `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`)
//! - Pure JS/TS / npm file trees -> `chronolog-pkg/v1` mounted read-only at `/pkg/<name>/lib`
//! - Signed `chronolog/registry` channels (inspired by GNU Guix Channels + Nix Flakes)

import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import { casRef, parseCasRef, putBlobDag, putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { pythonPackages, putPythonLibrary } from './python-libs.mjs'
import { executionPolicy } from './posix/runtime-router.mjs'
export { inspectBinaryFormat, resolveExecutionBackend, createUnifiedLauncher } from './posix/runtime-router.mjs'
import { assertMount } from './converge.mjs'
export { diffEnv, applyEnv } from './converge.mjs'
import { readStarterPackageBytes, STARTER_PACKAGES } from './packages.mjs'
import { putWasiToolPackage } from './registry.mjs'

function validZipMember(name) {
  return name.length <= 512 && !/[\\\0]/u.test(name) &&
    name.split('/').every(part => part && part !== '.' && part !== '..' && part !== '__proto__')
}

export const ENV_MANIFEST_FORMAT = 'chronolog-env/v1'
export const ENV_LOCK_FORMAT = 'chronolog-env-lock/v1'

/** Curated starter presets for configuring an agentic Chronolog sandbox in one line. */
export const ENV_PRESETS = Object.freeze({
  minimal: Object.freeze({
    format: ENV_MANIFEST_FORMAT,
    runtime: 'wasm-os',
    packages: { jq: 'starter:jq' },
    topics: ['vfs', 'source'],
  }),
  web: Object.freeze({
    format: ENV_MANIFEST_FORMAT,
    runtime: 'wasm-os',
    packages: {
      js: 'starter:js',
      jq: 'starter:jq',
      rg: 'starter:rg',
      fd: 'starter:fd',
      'tendril-build': 'starter:tendril-build',
      oxc: 'starter:tendril-build',
      ast: 'starter:tendril-build',
    },
    topics: ['vfs', 'db', 'source'],
  }),
  python: Object.freeze({
    format: ENV_MANIFEST_FORMAT,
    runtime: 'wasm-os',
    packages: {
      python3: 'cpython:3.13.17',
      ...pythonPackages,
      'tree-sitter': 'starter:tree-sitter',
      jq: 'starter:jq',
      ast: 'starter:tendril-build',
    },
    topics: ['vfs', 'db', 'source'],
  }),
  data: Object.freeze({
    format: ENV_MANIFEST_FORMAT, runtime: 'wasm-os',
    packages: { python3: 'starter:python3', jq: 'starter:jq', js: 'starter:js', sqlite3: 'starter:sqlite3' },
    topics: ['vfs', 'db', 'source'],
    sql: ['CREATE TABLE IF NOT EXISTS records(id INTEGER PRIMARY KEY, payload TEXT NOT NULL)'],
  }),
  systems: Object.freeze({
    format: ENV_MANIFEST_FORMAT, runtime: 'wasm-os',
    packages: { 'wasm-tools': 'starter:wasm-tools', 'tree-sitter': 'starter:tree-sitter', jq: 'starter:jq', ast: 'starter:ast' },
    topics: ['vfs', 'source'],
  }),
  full: Object.freeze({
    format: ENV_MANIFEST_FORMAT,
    runtime: 'wasm-os',
    packages: {
      js: 'starter:js',
      sqlite3: 'starter:sqlite3',
      'wasm-tools': 'starter:wasm-tools',
      rg: 'starter:rg',
      fd: 'starter:fd',
      python3: 'starter:python3',
      'tree-sitter': 'starter:tree-sitter',
      jq: 'starter:jq',
      'tendril-build': 'starter:tendril-build',
      oxc: 'starter:tendril-build',
      ast: 'starter:tendril-build',
    },
    topics: ['vfs', 'db', 'source', 'procs'],
  }),
})

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Minimal deterministic ZIP reader (zero external dependencies) for unpacking pure-Python
 * PyPI `.whl` (`py3-none-any.whl`) archives into canonical CAS trees.
 */
export function extractZipEntries(zipBytes) {
  const buf = zipBytes instanceof Uint8Array ? Buffer.from(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength) : Buffer.from(zipBytes)
  // Locate End of Central Directory (EOCD, signature 0x06054b50)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('ZIP_EOCD_NOT_FOUND')
  const cdCount = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const files = Object.create(null)
  let budget = 64 * 1024 * 1024
  let pos = cdOffset
  for (let i = 0; i < cdCount; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('ZIP_CD_SIGNATURE_INVALID')
    const method = buf.readUInt16LE(pos + 10)
    const originalSize = buf.readUInt32LE(pos + 24)
    const encrypted = buf.readUInt16LE(pos + 8) & 1
    const compSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOff = buf.readUInt32LE(pos + 42)
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen
    if (name.endsWith('/')) continue
    if (!validZipMember(name) || Object.hasOwn(files, name) || encrypted) {
      throw new Error(`ZIP_UNSAFE_PATH:${name}`)
    }
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('ZIP_LOCAL_SIGNATURE_INVALID')
    const lNameLen = buf.readUInt16LE(localOff + 26)
    const lExtraLen = buf.readUInt16LE(localOff + 28)
    const dataStart = localOff + 30 + lNameLen + lExtraLen
    if (originalSize > budget || dataStart + compSize > cdOffset ||
        buf.subarray(localOff + 30, localOff + 30 + lNameLen).toString('utf8') !== name) throw new Error('ZIP_INVALID_ENTRY')
    budget -= originalSize
    const raw = buf.subarray(dataStart, dataStart + compSize)
    if (method === 0) files[name] = raw
    else if (method === 8) files[name] = inflateRawSync(raw, { maxOutputLength: Math.max(1, originalSize) })
    else throw new Error(`ZIP_UNSUPPORTED_METHOD:${method}`)
    if (files[name].length !== originalSize) throw new Error('ZIP_SIZE_MISMATCH')
  }
  return files
}

/**
 * Ingest a pure-Python PyPI wheel (`.whl` bytes, with optional expected `sha256`) into CAS as a
 * canonical `chronolog-tree/v1` + `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`, `tool.libRoot`),
 * mountable read-only at `/pkg/<name>/lib/` in ONE fact (zero `pip` runtime mutation!).
 */
export async function importPyPiWheelToCas(cas, {
  name,
  version = '0.0.0',
  wheelBytes,
  expectedSha256 = null,
} = {}) {
  const bytes = wheelBytes instanceof Uint8Array ? wheelBytes : new Uint8Array(wheelBytes)
  const actualSha = sha256Hex(bytes)
  if (expectedSha256 !== null && actualSha !== expectedSha256.toLowerCase()) {
    throw new Error(`PYPI_WHEEL_SHA256_MISMATCH:expected=${expectedSha256}:actual=${actualSha}`)
  }
  const files = extractZipEntries(bytes)
  for (const [path, data] of Object.entries(files)) {
    if (/\.(so|pyd|dll|dylib)$/iu.test(path)) throw new Error('PYPI_NATIVE_EXTENSION')
    if (path.endsWith('.dist-info/WHEEL') && !/^Root-Is-Purelib: true\s*$/imu.test(data.toString())) throw new Error('PYPI_NOT_PURE')
  }
  const tree = await putTreeDag(cas, files, 'public')
  const pkg = await putPackageDag(cas, {
    name,
    version,
    runtime: 'wasi-proc-v3',
    files: { 'manifest.json': JSON.stringify({ format: 'chronolog-pypi-wheel/v1', name, version, sha256: actualSha }) },
    tool: {
      libRoot: tree.ref,
      description: `Pure-Python PyPI wheel ${name}@${version} mounted at /pkg/${name}/lib`,
    },
  }, 'public')
  return { ...pkg, libRoot: tree.ref, sha256: actualSha, fileCount: Object.keys(files).length }
}

const ociImage = /^(?:oci:\/\/)?([a-zA-Z0-9.-]+(?::\d{1,5})?)\/([a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*)(?::([\w][\w.-]{0,127})|@(sha256:[a-f0-9]{64}))?$/u

// A host-supplied routing table is exhaustive. Keep mirror locations and
// transports outside the package, its provenance and the guest environment.
function ociSource(registry, repository, ociMirrors, fetchFn) {
  if (ociMirrors === undefined) return { base: 'https://' + registry + '/v2/' + repository, fetchFn }
  const source = registry + '/' + repository
  const mirror = ociMirrors instanceof Map && ociMirrors.get(source)
  if (!mirror) throw new Error('OCI_MIRROR_MISSING:' + source)
  const target = typeof mirror.repository === 'string' && ociImage.exec(mirror.repository)
  if (!target || target[3] || target[4] || (mirror.fetchFn !== undefined && typeof mirror.fetchFn !== 'function')) {
    throw new Error('OCI_MIRROR_INVALID:' + source)
  }
  return { base: 'https://' + target[1] + '/v2/' + target[2], fetchFn: mirror.fetchFn ?? fetchFn }
}

/**
 * Ingest an OCI 1.1 WebAssembly artifact (`oci://ghcr.io/org/tool:tag`) into CAS as a
 * `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`), verifying the layer's exact SHA-256 digest.
 */
export async function importOciWasmToCas(cas, {
  imageRef,
  name = null,
  version = null,
  ociMirrors,
  fetchFn = globalThis.fetch,
} = {}) {
  const match = ociImage.exec(imageRef)
  if (!match) throw new Error('OCI_REF_INVALID:' + imageRef)
  const [, registry, repository, tag, pinned] = match
  const { base, fetchFn: request } = ociSource(registry, repository, ociMirrors, fetchFn)
  const { download } = await import('./imports.mjs')
  const bytes = await download(base + '/manifests/' + (pinned ?? tag ?? 'latest'), (url, init) =>
    request(url, { ...init, headers: { Accept: 'application/vnd.oci.image.manifest.v1+json' } }), 4 * 1024 * 1024)
  const manifestDigest = 'sha256:' + sha256Hex(bytes)
  if (pinned && manifestDigest !== pinned) throw new Error('OCI_MANIFEST_DIGEST_MISMATCH')
  const manifest = JSON.parse(bytes)
  const layers = Array.isArray(manifest.layers) ? manifest.layers.filter(l =>
    ['application/vnd.wasm.content.layer.v1+wasm', 'application/wasm', 'application/vnd.module.wasm.content.layer.v1+wasm'].includes(l.mediaType)) : []
  const [layer] = layers
  if (manifest.schemaVersion !== 2 || layers.length !== 1 || !/^sha256:[a-f0-9]{64}$/u.test(layer.digest) ||
      !Number.isSafeInteger(layer.size) || layer.size <= 0 || layer.size > 96 * 1024 * 1024) throw new Error('OCI_WASM_LAYER_INVALID')
  const expectedSha = layer.digest.slice('sha256:'.length)
  const wasmBytes = await download(base + '/blobs/' + layer.digest, request, layer.size)
  const actualSha = sha256Hex(wasmBytes)
  if (actualSha !== expectedSha) {
    throw new Error(`OCI_DIGEST_MISMATCH:expected=${expectedSha}:actual=${actualSha}`)
  }
  if (wasmBytes.length !== layer.size || !WebAssembly.validate(wasmBytes)) throw new Error('OCI_INVALID_WASM')
  // The compiler's verified SDK is a second OCI layer. Both descriptors
  // belong to the same manifest and both digests must match before install.
  const stdlib = 'application/vnd.chronolog.cpython.stdlib.v1+zip'
  const libs = manifest.layers.filter(l => l.mediaType === 'application/vnd.chronolog.library.v1+zip' || l.mediaType === stdlib)
  let libFiles = null
  if (libs.length) {
    const [lib] = libs
    if (libs.length !== 1 || !/^sha256:[a-f0-9]{64}$/u.test(lib.digest) ||
        !Number.isSafeInteger(lib.size) || lib.size < 1 || lib.size > 64 * 1024 * 1024) throw new Error('OCI_LIBRARY_INVALID')
    const zip = await download(base + '/blobs/' + lib.digest, request, lib.size)
    if (zip.length !== lib.size || 'sha256:' + sha256Hex(zip) !== lib.digest) throw new Error('OCI_LIBRARY_DIGEST_MISMATCH')
    libFiles = extractZipEntries(zip)
  }
  const pkgName = name ?? repository.split('/').pop()
  let env = null
  if (libs[0]?.mediaType === stdlib) {
    assertMount(pkgName)
    if (!libFiles['python3.13/encodings/__init__.py'] || !libFiles.LICENSE) throw new Error('OCI_STDLIB_INVALID')
    // Only fixed runtime settings are inferred. No environment variables
    // or commands are accepted from the remote registry configuration.
    env = {
      PYTHONHOME: '/pkg/' + pkgName, PYTHONPATH: '/pkg/' + pkgName + '/lib/python3.13',
      PYTHONDONTWRITEBYTECODE: '1', PYTHONHASHSEED: '0', PYTHONUTF8: '1', PYTHONNOUSERSITE: '1',
    }
  }
  const pkgVer = version ?? tag ?? (pinned ? pinned.slice(7) : 'latest')
  const stored = await putWasiToolPackage(cas, {
    name: pkgName,
    version: pkgVer,
    wasmBytes, libFiles, env,
    description: `OCI Wasm artifact ${imageRef} (sha256:${actualSha.slice(0, 12)})`,
  })
  return { ...stored, sha256: actualSha, digest: layer.digest, manifestDigest }
}

/**
 * Package pure-JS/TS library files (e.g. from npm/JSR or `@tendriller/runtime-bundle`) into CAS as
 * a read-only `chronolog-pkg/v1` mounted at `/pkg/<name>/lib/`.
 */
export async function importLibraryTreeToCas(cas, {
  name,
  version = '1.0.0',
  files,
  description = null,
} = {}) {
  const tree = await putTreeDag(cas, files, 'public')
  const pkg = await putPackageDag(cas, {
    name,
    version,
    runtime: 'wasi-proc-v3',
    files: { 'manifest.json': JSON.stringify({ format: 'chronolog-lib-tree/v1', name, version }) },
    tool: {
      libRoot: tree.ref,
      ...(description ? { description } : {}),
    },
  }, 'public')
  return { ...pkg, libRoot: tree.ref, fileCount: Object.keys(files).length }
}

/**
 * Resolve a declarative `chronolog.env.json` manifest into a deterministic `chronolog.lock.json`.
 * Supports specs:
 * - `starter:<name>` -> built-in `@chronolog/wasm-os` core package
 * - `<channel>:<pkgName>[@<version>]` -> signed `chronolog/registry` channel log in `channels`
 * - `cas:sha256-...` -> pinned CAS package ref directly
 */
export async function lockEnv(manifest, {
  cas,
  channels = {},
  verifyPublishers = {},
  cpython = null,
  ociMirrors,
  fetchFn = globalThis.fetch,
} = {}) {
  if (!manifest || manifest.format !== ENV_MANIFEST_FORMAT) {
    throw new Error(`ENV_MANIFEST_INVALID:${manifest?.format}`)
  }
  if ((manifest.runtime ?? 'wasm-os') !== 'wasm-os') throw new Error('ENV_UNSUPPORTED_RUNTIME')
  const execution = executionPolicy(manifest.executionBackend ?? manifest.policy?.env?.CHRONOLOG_EXECUTION_BACKEND)
  let resolveChannel = null
  const getResolveChannel = async () => {
    if (resolveChannel === null) {
      const { channelResolver } = await import('./channels.mjs')
      resolveChannel = channelResolver({ cas, declarations: manifest.channels, channels, verifyPublishers })
    }
    return resolveChannel
  }
  const packages = {}
  for (const key of manifest.presets ?? []) {
    if (!Object.hasOwn(ENV_PRESETS, key)) throw new Error('ENV_PRESET_INVALID:' + key)
    Object.assign(packages, ENV_PRESETS[key].packages)
  }
  const specs = { ...packages, ...manifest.packages }
  function libraryMount(name) {
    const mount = name.replace(/^@/u, '').replace('/', '-')
    assertMount(mount)
    if (Object.hasOwn(specs, mount)) throw new Error('ENV_DUPLICATE_MOUNT:' + mount)
    return mount
  }
  for (const [kind, libraries] of Object.entries(manifest.libraries ?? {})) {
    if (!['npm', 'pypi'].includes(kind)) throw new Error('ENV_LIBRARY_KIND:' + kind)
    for (const [name, version] of Object.entries(libraries)) {
      specs[libraryMount(name)] = kind === 'pypi' ? 'pypi:' + name + '==' + String(version).replace(/^==/u, '') : 'npm:' + name + '@' + version
    }
  }
  const npm = []
  for (const mount of Object.keys(specs).sort()) {
    assertMount(mount)
    const spec = specs[mount]
    if (typeof spec !== 'string') throw new Error('ENV_PKG_SPEC_INVALID:' + mount)
    if (!spec.startsWith('npm:')) continue
    const at = spec.lastIndexOf('@')
    if (at <= 4) throw new Error('NPM_VERSION_REQUIRED')
    npm.push({ name: spec.slice(4, at), range: spec.slice(at + 1) })
  }
  const graph = npm.length > 0
    ? await (await import('./imports.mjs')).resolveNpmGraph(cas, npm, fetchFn)
    : new Map()
  const explicit = new Set(npm.map(item => item.name))
  for (const [name, item] of graph) {
    if (explicit.has(name)) continue
    specs[libraryMount(name)] = 'npm:' + name + '@' + item.version
  }
  const python = []
  const modules = Object.create(null)
  const lockedPackages = {}
  const starters = new Map()
  for (const [mountName, spec] of Object.entries(specs).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (spec.startsWith('python-lib:')) {
      lockedPackages[mountName] = await putPythonLibrary(cas, mountName, spec, fetchFn, cpython?.precompile)
      python.push('/pkg/' + mountName + '/lib')
      continue
    }
    if (spec.startsWith('cpython:')) {
      const { CPYTHON_WASI, putCPythonWasiPackage } = await import('./cpython.mjs')
      if (mountName !== 'python3' || spec !== 'cpython:' + CPYTHON_WASI.version) throw new Error('ENV_CPYTHON_SPEC_INVALID')
      const { download } = await import('./imports.mjs')
      const archive = cpython?.archive ?? await download(CPYTHON_WASI.url, (url, options) =>
        fetchFn(url, { ...options, redirect: 'follow' }))
      const pkg = await putCPythonWasiPackage(cas, {
        ...cpython, archive, libraries: Object.keys(specs).filter(key => /^(?:pypi|python-lib):/u.test(specs[key])).sort(),
      })
      lockedPackages[mountName] = {
        ref: pkg.ref, source: spec, version: CPYTHON_WASI.version, sha256: CPYTHON_WASI.sha256,
        url: CPYTHON_WASI.url, compiler: pkg.compiler,
      }
      continue
    }
    if (spec.startsWith('cas:sha256-')) {
      parseCasRef(spec)
      lockedPackages[mountName] = { ref: spec, source: 'cas' }
      continue
    }
    if (spec.startsWith('starter:')) {
      const starterName = spec.slice('starter:'.length)
      const info = STARTER_PACKAGES[starterName]
      if (!info) throw new Error(`ENV_UNKNOWN_STARTER:${starterName}`)
      let wasmRef = starters.get(info.wasmPath)
      if (!wasmRef) {
        const bytes = readStarterPackageBytes(starterName)
        if (bytes === null) throw new Error('ENV_STARTER_NOT_BUILT:' + starterName)
        wasmRef = casRef((await putBlobDag(cas, bytes, 'public')).hash)
        starters.set(info.wasmPath, wasmRef)
      }
      const stored = await putWasiToolPackage(cas, {
        name: mountName,
        version: info.version ?? '0.1.0',
        wasmRef,
        binName: mountName,
        description: info.description,
      })
      lockedPackages[mountName] = {
        ref: stored.ref,
        source: spec,
        version: info.version ?? '0.1.0',
        description: info.description,
      }
      continue
    }
    if (spec.startsWith('oci://')) {
      const pkg = await importOciWasmToCas(cas, { imageRef: spec, name: mountName, ociMirrors, fetchFn })
      lockedPackages[mountName] = { ref: pkg.ref, source: spec, digest: pkg.digest, manifestDigest: pkg.manifestDigest, version: pkg.manifest.version }
    } else if (spec.startsWith('pypi:')) {
      const match = /^pypi:([^=]+)==([^=]+)$/u.exec(spec)
      if (!match) throw new Error('PYPI_EXACT_VERSION_REQUIRED')
      const { resolveWheel } = await import('./imports.mjs')
      const wheel = await resolveWheel(match[1], match[2], fetchFn)
      const pkg = await importPyPiWheelToCas(cas, wheel)
      lockedPackages[mountName] = { ref: pkg.ref, source: spec, url: wheel.url, sha256: pkg.sha256, version: wheel.version }
      python.push('/pkg/' + mountName + '/lib')
    } else if (spec.startsWith('npm:')) {
      const name = spec.slice(4, spec.lastIndexOf('@'))
      const item = graph.get(name)
      if (item.entry) modules[name] ??= '/pkg/' + mountName + '/lib/' + item.entry
      lockedPackages[mountName] = { source: spec, ...item }
    } else {
      lockedPackages[mountName] = await (await getResolveChannel())(spec)
    }
  }
  const policy = { ...manifest.policy, ...(manifest.egress !== undefined ? { egress: manifest.egress } : {}) }
  if (manifest.executionBackend !== undefined) policy.env = { ...policy.env, CHRONOLOG_EXECUTION_BACKEND: execution }
  if (Object.keys(modules).length) policy.env = { ...policy.env, CHRONOLOG_JS_MODULES: JSON.stringify(modules) }
  if (python.length) policy.env = { ...policy.env, PYTHONPATH: [...python, policy.env?.PYTHONPATH].filter(Boolean).join(':') }
  return {
    format: ENV_LOCK_FORMAT,
    runtime: manifest.runtime ?? 'wasm-os',
    packages: lockedPackages,
    ...(Array.isArray(manifest.topics) && manifest.topics.length ? { topics: [...manifest.topics] } : {}),
    ...(manifest.seeds !== undefined ? { seeds: manifest.seeds } : {}),
    ...(manifest.sql !== undefined ? { sql: manifest.sql } : {}),
    ...(manifest.daemons !== undefined ? { daemons: manifest.daemons } : {}),
    ...(manifest.policy !== undefined || Object.keys(policy).length ? { policy } : {}),
    // Library paths and egress alone must never clear an existing write or fuel ceiling.
    ...(manifest.policy === undefined && Object.keys(policy).length ? { mergePolicy: true } : {}),
  }
}
