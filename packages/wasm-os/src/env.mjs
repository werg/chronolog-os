//! Declarative Agentic Sandbox Manifest (`chronolog.env.json` / `chronolog-env/v1`),
//! Deterministic Lockfiles (`chronolog.lock.json`), and Upstream Ecosystem Importers:
//! - PyPI pure-Python wheels (`py3-none-any.whl`) -> demand-paged CAS `chronolog-tree/v1` `libRoot`
//! - OCI 1.1 Wasm artifacts (`oci://ghcr.io/...`, `wkg`) -> `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`)
//! - Pure JS/TS / npm file trees -> `chronolog-pkg/v1` mounted read-only at `/pkg/<name>/lib`
//! - Signed `chronolog/registry` channels (inspired by GNU Guix Channels + Nix Flakes)

import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import { casRef, parseCasRef, putBlobDag, putPackageDag, putTreeDag } from '@chronolog/records'
import { installOsPackage } from './os.mjs'
import { readStarterPackageBytes, STARTER_PACKAGES } from './packages.mjs'
import { putWasiToolPackage } from './registry.mjs'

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
      python3: 'starter:python3',
      jq: 'starter:jq',
      ast: 'starter:tendril-build',
    },
    topics: ['vfs', 'db', 'source'],
  }),
  full: Object.freeze({
    format: ENV_MANIFEST_FORMAT,
    runtime: 'wasm-os',
    packages: {
      js: 'starter:js',
      python3: 'starter:python3',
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
  const files = {}
  let pos = cdOffset
  for (let i = 0; i < cdCount; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('ZIP_CD_SIGNATURE_INVALID')
    const method = buf.readUInt16LE(pos + 10)
    const compSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOff = buf.readUInt32LE(pos + 42)
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen
    if (name.endsWith('/')) continue
    if (name.startsWith('/') || name.includes('..') || name.includes('\0')) {
      throw new Error(`ZIP_UNSAFE_PATH:${name}`)
    }
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('ZIP_LOCAL_SIGNATURE_INVALID')
    const lNameLen = buf.readUInt16LE(localOff + 26)
    const lExtraLen = buf.readUInt16LE(localOff + 28)
    const dataStart = localOff + 30 + lNameLen + lExtraLen
    const raw = buf.subarray(dataStart, dataStart + compSize)
    if (method === 0) files[name] = new Uint8Array(raw)
    else if (method === 8) files[name] = new Uint8Array(inflateRawSync(raw))
    else throw new Error(`ZIP_UNSUPPORTED_METHOD:${method}`)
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

/**
 * Ingest an OCI 1.1 WebAssembly artifact (`oci://ghcr.io/org/tool:tag`) into CAS as a
 * `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`), verifying the layer's exact SHA-256 digest.
 */
export async function importOciWasmToCas(cas, {
  imageRef,
  name = null,
  version = null,
  fetchFn = globalThis.fetch,
} = {}) {
  const clean = imageRef.replace(/^oci:\/\//u, '')
  const [repoPart, tag = 'latest'] = clean.split(':')
  const firstSlash = repoPart.indexOf('/')
  if (firstSlash <= 0) throw new Error(`OCI_REF_INVALID:${imageRef}`)
  const registry = repoPart.slice(0, firstSlash)
  const repository = repoPart.slice(firstSlash + 1)
  const manifestUrl = `https://${registry}/v2/${repository}/manifests/${tag}`
  const mRes = await fetchFn(manifestUrl, {
    headers: {
      Accept: 'application/vnd.oci.image.manifest.v1+json, application/vnd.wasm.config.v0+json',
    },
  })
  if (!mRes.ok) throw new Error(`OCI_MANIFEST_HTTP_${mRes.status}:${manifestUrl}`)
  const manifest = await mRes.json()
  const layers = Array.isArray(manifest.layers) ? manifest.layers : []
  const wasmLayer = layers.find(l => typeof l.mediaType === 'string' && l.mediaType.includes('wasm')) ?? layers[0]
  if (!wasmLayer || typeof wasmLayer.digest !== 'string' || !wasmLayer.digest.startsWith('sha256:')) {
    throw new Error(`OCI_WASM_LAYER_MISSING:${imageRef}`)
  }
  const expectedSha = wasmLayer.digest.slice('sha256:'.length).toLowerCase()
  const blobUrl = `https://${registry}/v2/${repository}/blobs/${wasmLayer.digest}`
  const bRes = await fetchFn(blobUrl)
  if (!bRes.ok) throw new Error(`OCI_BLOB_HTTP_${bRes.status}:${blobUrl}`)
  const wasmBytes = new Uint8Array(await bRes.arrayBuffer())
  const actualSha = sha256Hex(wasmBytes)
  if (actualSha !== expectedSha) {
    throw new Error(`OCI_DIGEST_MISMATCH:expected=${expectedSha}:actual=${actualSha}`)
  }
  const pkgName = name ?? repository.split('/').pop()
  const pkgVer = version ?? tag
  const stored = await putWasiToolPackage(cas, {
    name: pkgName,
    version: pkgVer,
    wasmBytes,
    description: `OCI Wasm artifact ${imageRef} (sha256:${actualSha.slice(0, 12)})`,
  })
  return { ...stored, sha256: actualSha, digest: wasmLayer.digest }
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
} = {}) {
  if (!manifest || manifest.format !== ENV_MANIFEST_FORMAT) {
    throw new Error(`ENV_MANIFEST_INVALID:${manifest?.format}`)
  }
  const lockedPackages = {}
  for (const [mountName, spec] of Object.entries(manifest.packages ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof spec !== 'string') throw new Error(`ENV_PKG_SPEC_INVALID:${mountName}`)
    if (spec.startsWith('cas:sha256-')) {
      lockedPackages[mountName] = { ref: spec, source: 'cas' }
      continue
    }
    if (spec.startsWith('starter:')) {
      const starterName = spec.slice('starter:'.length)
      const info = STARTER_PACKAGES[starterName]
      if (!info) throw new Error(`ENV_UNKNOWN_STARTER:${starterName}`)
      const bytes = readStarterPackageBytes(starterName)
      if (bytes === null) throw new Error(`ENV_STARTER_NOT_BUILT:${starterName}`)
      const stored = await putWasiToolPackage(cas, {
        name: mountName,
        version: '0.1.0',
        wasmBytes: bytes,
        binName: mountName,
        description: info.description,
      })
      lockedPackages[mountName] = {
        ref: stored.ref,
        source: spec,
        version: '0.1.0',
        description: info.description,
      }
      continue
    }
    const colon = spec.indexOf(':')
    if (colon <= 0) throw new Error(`ENV_PKG_SPEC_INVALID:${mountName}:${spec}`)
    const channelName = spec.slice(0, colon)
    const rest = spec.slice(colon + 1)
    const at = rest.lastIndexOf('@')
    const pkgName = at > 0 ? rest.slice(0, at) : rest
    const version = at > 0 ? rest.slice(at + 1) : null
    const ch = channels[channelName]
    if (!ch) throw new Error(`ENV_CHANNEL_MISSING:${channelName}`)
    const regApp = ch.app ?? ch
    const regTopic = ch.topic ?? 'packages'
    if (typeof regApp.sync === 'function') await regApp.sync()
    const entry = await regApp.query(regTopic, {
      query: 'resolve',
      arguments: { name: pkgName, ...(version ? { version } : {}) },
    })
    if (!entry) throw new Error(`ENV_PACKAGE_NOT_FOUND:${spec}`)
    if (entry.revoked) throw new Error(`ENV_PACKAGE_REVOKED:${spec}`)
    const policy = verifyPublishers[channelName]
    if (typeof policy === 'string' && entry.publisher !== policy) {
      throw new Error(`ENV_PUBLISHER_UNTRUSTED:${channelName}:${entry.publisher}`)
    }
    if (typeof policy === 'function' && !policy(entry)) {
      throw new Error(`ENV_PUBLISHER_UNTRUSTED:${channelName}:${entry.publisher}`)
    }
    const rootHash = parseCasRef(entry.pkgRef)
    const subgraph = await regApp.cas.collectSubgraph([rootHash], { allowedPartition: 'public' })
    await cas.putManyVerified(subgraph)
    lockedPackages[mountName] = {
      ref: entry.pkgRef,
      source: spec,
      channel: channelName,
      version: entry.version,
      publisher: entry.publisher,
      description: entry.description ?? null,
    }
  }
  return {
    format: ENV_LOCK_FORMAT,
    runtime: manifest.runtime ?? 'wasm-os',
    packages: lockedPackages,
  }
}

/**
 * Converge `app`'s `os/<osName>` topic to match a locked `chronolog.lock.json`:
 * transfers any missing CAS subgraphs from `sourceCas` / `channels` and installs all missing or
 * changed `/pkg/<name>` tools cleanly.
 */
export async function applyEnv(app, {
  lock,
  osName = 'dev',
  domain = 'os',
  sourceCas = null,
} = {}) {
  if (!lock || lock.format !== ENV_LOCK_FORMAT) throw new Error(`ENV_LOCK_INVALID:${lock?.format}`)
  const installed = []
  const current = await app.query(`os/${osName}`, null).catch(() => null)
  const existingPkgs = current?.packages ?? {}
  for (const [pkgName, item] of Object.entries(lock.packages ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (existingPkgs[pkgName]?.ref === item.ref) continue
    if (sourceCas && sourceCas !== app.cas) {
      const rootHash = parseCasRef(item.ref)
      const subgraph = await sourceCas.collectSubgraph([rootHash], { allowedPartition: 'public' })
      await app.cas.putManyVerified(subgraph)
    }
    const res = await installOsPackage(app, {
      name: osName,
      pkgName,
      ref: item.ref,
      description: item.description ?? null,
      domain,
    })
    installed.push(res)
  }
  return { osName, installed, totalPackages: Object.keys(lock.packages ?? {}).length }
}
