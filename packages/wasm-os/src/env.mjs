//! Declarative Agentic Sandbox Manifest (`chronolog.env.json` / `chronolog-env/v1`),
//! Deterministic Lockfiles (`chronolog.lock.json`), and Upstream Ecosystem Importers:
//! - Python wheels (pure Python or Wasm side modules) -> demand-paged CAS `chronolog-tree/v1` `libRoot`
//! - OCI 1.1 Wasm artifacts (`oci://ghcr.io/...`, `wkg`) -> `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`)
//! - Pure JS/TS / npm file trees -> `chronolog-pkg/v1` mounted read-only at `/pkg/<name>/lib`
//! - Signed `chronolog/registry` channels (inspired by GNU Guix Channels + Nix Flakes)

import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import { casRef, decodePackageNode, parseCasRef, putBlobDag, putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { pythonPackages, putPythonLibraries, putWheelFiles } from './python-libs.mjs'
import { assertMount } from './converge.mjs'
import { applyEnv as applyLock } from './converge.mjs'
import { ASKED, joinRequiredBy } from './package-needs.mjs'
import { nixSpecAttr } from './nix-catalogue.mjs'
export { diffEnv, mergeLocks } from './converge.mjs'
import { readStarterPackageBytes, STARTER_PACKAGES } from './packages.mjs'
import { putWasiToolPackage } from './registry.mjs'

/** @import { ContentAddressedStore } from '@chronolog/peer-session/kernel' */
/** @typedef {import('./shapes.mjs').Session} Session */

/**
 * The policy of an environment: the OS's ceilings (os-topic) and the environment variables of its runs.
 * @typedef {Record<string, unknown> & { env?: Record<string, string>, egress?: unknown }} EnvPolicy
 */
/**
 * A `chronolog.env.json` manifest. Read from outside: `lockEnv` checks it.
 * @typedef {object} EnvManifest
 * @property {string} format `chronolog-env/v1`
 * @property {string} [runtime] `wasm-os`
 * @property {Readonly<Record<string, string>>} [packages] mount -> spec (see `lockEnv`)
 * @property {Readonly<Record<string, readonly string[]>>} [requiredBy] why a package is listed, where not only because somebody asked for it: `env add` writes it, so that `env remove` takes along what came only with a package (package-needs.mjs)
 * @property {readonly string[]} [presets] keys of `ENV_PRESETS`
 * @property {{ npm?: Record<string, string>, pypi?: Record<string, string> }} [libraries] name -> version
 * @property {Parameters<typeof import('./channels.mjs').channelResolver>[0]['declarations']} [channels]
 * @property {readonly string[]} [topics]
 * @property {Record<string, string>} [seeds] drive path -> contents
 * @property {readonly string[]} [sql]
 * @property {Record<string, import('./converge.mjs').EnvDaemon>} [daemons]
 * @property {EnvPolicy} [policy]
 * @property {string} [executionBackend]
 * @property {unknown} [egress] Removed; a manifest that has it is refused.
 */
/**
 * One package of a lock.
 * @typedef {object} LockedPackage
 * @property {string} ref
 * @property {string} [source]
 * @property {string} [version]
 * @property {string | null} [description]
 * @property {unknown} [schema]
 * @property {string} [url]
 * @property {string} [sha256]
 * @property {string} [digest]
 * @property {string} [manifestDigest]
 * @property {string | null} [drvRef]
 * @property {string[]} [auditors]
 * @property {string} [integrity]
 * @property {string} [entry]
 * @property {Record<string, string>} [dependencies]
 * @property {string | null} [compiler]
 * @property {{ path: string, ref: string, sha256: string }[]} [wasmExtensions]
 * @property {{ nixpkgsRev: string, target: string, overlaySha256?: string, narHash?: string }} [nix] how a nixpkgs package was converted
 * @property {string} [exceptions] the exceptions profile the OS must be created with to run it
 * @property {string[]} [imports] what its program needs of the runtime beyond WASI Preview 1, as `module.name` (wasi-ext.mjs)
 * @property {string} [catalogue] the catalogue root that holds it (nix-catalogue.mjs)
 * @property {readonly string[]} [requiredBy] the packages that need it, `*` for whoever asked for it; absent: asked for (package-needs.mjs)
 */
/**
 * A `chronolog.lock.json`, as `lockEnv` writes it.
 * @typedef {object} EnvLock
 * @property {string} format `chronolog-env-lock/v1`
 * @property {string} [runtime]
 * @property {Record<string, LockedPackage>} packages
 * @property {string[]} [topics]
 * @property {Record<string, string>} [seeds]
 * @property {readonly string[]} [sql]
 * @property {Record<string, import('./converge.mjs').EnvDaemon>} [daemons]
 * @property {EnvPolicy} [policy]
 * @property {boolean} [mergePolicy]
 * @property {string} [manifestDigest] the manifest it was made from (`envDigest`), for the CLI to tell a stale lock
 */

function validZipMember(/** @type {string} */ name) {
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
      python3: 'image:python3',
      ...pythonPackages,
      'tree-sitter': 'starter:tree-sitter',
      jq: 'starter:jq',
      ast: 'starter:tendril-build',
    },
    topics: ['vfs', 'db', 'source'],
  }),
  data: Object.freeze({
    format: ENV_MANIFEST_FORMAT, runtime: 'wasm-os',
    packages: { jq: 'starter:jq', js: 'starter:js', sqlite3: 'starter:sqlite3' },
    topics: ['vfs', 'db', 'source'],
    sql: ['CREATE TABLE IF NOT EXISTS records(id INTEGER PRIMARY KEY, payload TEXT NOT NULL)'],
  }),
  systems: Object.freeze({
    format: ENV_MANIFEST_FORMAT, runtime: 'wasm-os',
    packages: { 'wasm-tools': 'starter:wasm-tools', 'tree-sitter': 'starter:tree-sitter', jq: 'starter:jq', ast: 'starter:ast' },
    topics: ['vfs', 'source'],
  }),
  coding: Object.freeze({
    format: ENV_MANIFEST_FORMAT,
    runtime: 'wasm-os',
    packages: {
      python3: 'image:python3',
      ...pythonPackages,
      js: 'starter:js',
      node: 'starter:node',
      rg: 'starter:rg',
      fd: 'starter:fd',
      jq: 'starter:jq',
      sqlite3: 'starter:sqlite3',
      'tree-sitter': 'starter:tree-sitter',
      'tendril-build': 'starter:tendril-build',
      oxc: 'starter:tendril-build',
      ast: 'starter:tendril-build',
      'wasm-tools': 'starter:wasm-tools',
    },
    topics: ['vfs', 'db', 'source', 'procs'],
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
      'tree-sitter': 'starter:tree-sitter',
      jq: 'starter:jq',
      'tendril-build': 'starter:tendril-build',
      oxc: 'starter:tendril-build',
      ast: 'starter:tendril-build',
    },
    topics: ['vfs', 'db', 'source', 'procs'],
  }),
})

function sha256Hex(/** @type {Uint8Array} */ bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Minimal deterministic ZIP reader (zero external dependencies) for unpacking
 * Python wheels and other archives into canonical CAS trees.
 */
/** The locked `executionBackend` policy: where the environment's commands may execute. */
export function executionPolicy(value = 'auto') {
  if (!['auto', 'wasm-only', 'linux-rv64', 'linux-arm64'].includes(value)) {
    throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' })
  }
  return value
}

/** `extractZipEntries`' default ceiling on what it inflates. */
export const ZIP_MAX_BYTES = 256 * 1024 * 1024

/**
 * The files of a zip archive, by path. `select(path)`: inflate only the entries it accepts.
 * `maxBytes`: the most the selected entries may hold uncompressed, together (default 256 MiB: a
 * scientific wheel such as SciPy's holds over 80 MiB); more is `ZIP_TOO_LARGE`. An entry whose
 * local header disagrees with the central directory is `ZIP_INVALID_ENTRY`.
 * @param {Uint8Array | ArrayBuffer} zipBytes
 * @param {{ select?: (path: string) => boolean, maxBytes?: number }} [options]
 * @returns {Record<string, Buffer>}
 */
export function extractZipEntries(zipBytes, { select = () => true, maxBytes = ZIP_MAX_BYTES } = {}) {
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
  /** @type {Record<string, Buffer>} */
  const files = Object.create(null)
  let budget = maxBytes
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
    if (dataStart + compSize > cdOffset || buf.subarray(localOff + 30, localOff + 30 + lNameLen).toString('utf8') !== name) throw new Error('ZIP_INVALID_ENTRY')
    if (!select(name)) continue
    if (originalSize > budget) throw new Error(`ZIP_TOO_LARGE:${name}`)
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
 * Ingest a Python wheel (`.whl` bytes, with optional expected `sha256`) into CAS as a
 * canonical `chronolog-tree/v1` + `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`, `tool.libRoot`),
 * mountable read-only at `/pkg/<name>/lib/` in ONE fact (zero `pip` runtime mutation!).
 * @param {ContentAddressedStore} cas
 * @param {{ name: string, version?: string, wheelBytes: Uint8Array | ArrayBuffer, expectedSha256?: string | null }} wheel
 */
export async function importPyPiWheelToCas(cas, {
  name,
  version = '0.0.0',
  wheelBytes,
  expectedSha256 = null,
} = /** @type {{ name: string, wheelBytes: Uint8Array }} */ ({})) {
  const bytes = wheelBytes instanceof Uint8Array ? wheelBytes : new Uint8Array(wheelBytes)
  const actualSha = sha256Hex(bytes)
  if (expectedSha256 !== null && actualSha !== expectedSha256.toLowerCase()) {
    throw new Error(`PYPI_WHEEL_SHA256_MISMATCH:expected=${expectedSha256}:actual=${actualSha}`)
  }
  return putWheelFiles(cas, { name, version, files: extractZipEntries(bytes), sha256: actualSha })
}

const ociImage = /^(?:oci:\/\/)?([a-zA-Z0-9.-]+(?::\d{1,5})?)\/([a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*)(?::([\w][\w.-]{0,127})|@(sha256:[a-f0-9]{64}))?$/u

// A host-supplied routing table is exhaustive. Keep mirror locations and
// transports outside the package, its provenance and the guest environment.
/**
 * @typedef {Map<string, { repository: string, fetchFn?: typeof fetch }>} OciMirrors `registry/repository` -> where to fetch it.
 * @param {string} registry
 * @param {string} repository
 * @param {OciMirrors | undefined} ociMirrors
 * @param {typeof fetch} fetchFn
 */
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

/** @typedef {{ mediaType: string, digest: string, size: number }} OciLayer */
/**
 * @typedef {object} ImportOciWasmToCasOptions
 * @property {string} imageRef
 * @property {string | null} [name]
 * @property {string | null} [version]
 * @property {OciMirrors} [ociMirrors]
 * @property {typeof fetch} [fetchFn]
 */
/**
 * Ingest an OCI 1.1 WebAssembly artifact (`oci://ghcr.io/org/tool:tag`) into CAS as a
 * `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`), verifying the layer's exact SHA-256 digest.
 */
export async function importOciWasmToCas(/** @type {ContentAddressedStore} */ cas, /** @type {ImportOciWasmToCasOptions} */ {
  imageRef,
  name = null,
  version = null,
  ociMirrors,
  fetchFn = globalThis.fetch,
} = /** @type {ImportOciWasmToCasOptions} */ ({})) {
  const match = ociImage.exec(imageRef)
  if (!match) throw new Error('OCI_REF_INVALID:' + imageRef)
  const [, registry, repository, tag, pinned] = match
  const { base, fetchFn: request } = ociSource(registry, repository, ociMirrors, fetchFn)
  const { download } = await import('./imports.mjs')
  const bytes = await download(base + '/manifests/' + (pinned ?? tag ?? 'latest'), (url, init) =>
    request(url, { ...init, headers: { Accept: 'application/vnd.oci.image.manifest.v1+json' } }), 4 * 1024 * 1024)
  const manifestDigest = 'sha256:' + sha256Hex(bytes)
  if (pinned && manifestDigest !== pinned) throw new Error('OCI_MANIFEST_DIGEST_MISMATCH')
  const manifest = JSON.parse(bytes.toString('utf8'))
  const allLayers = /** @type {OciLayer[]} */ (Array.isArray(manifest.layers) ? manifest.layers : [])
  const layers = Array.isArray(manifest.layers) ? allLayers.filter(l =>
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
  const libs = allLayers.filter(l => l.mediaType === 'application/vnd.chronolog.library.v1+zip' || l.mediaType === stdlib)
  let libFiles = null
  if (libs.length) {
    const [lib] = libs
    if (libs.length !== 1 || !/^sha256:[a-f0-9]{64}$/u.test(lib.digest) ||
        !Number.isSafeInteger(lib.size) || lib.size < 1 || lib.size > 64 * 1024 * 1024) throw new Error('OCI_LIBRARY_INVALID')
    const zip = await download(base + '/blobs/' + lib.digest, request, lib.size)
    if (zip.length !== lib.size || 'sha256:' + sha256Hex(zip) !== lib.digest) throw new Error('OCI_LIBRARY_DIGEST_MISMATCH')
    libFiles = extractZipEntries(zip)
  }
  const pkgName = name ?? /** @type {string} */ (repository.split('/').pop())
  let env = null
  if (libs[0]?.mediaType === stdlib) {
    assertMount(pkgName)
    if (!libFiles?.['python3.13/encodings/__init__.py'] || !libFiles.LICENSE) throw new Error('OCI_STDLIB_INVALID')
    // Only fixed runtime settings are inferred: the image's Python environment (the layers are the
    // image's interpreter and library, packages/core/python.mjs) at this mount. No environment
    // variables or commands are accepted from the remote registry configuration.
    const { pythonEnv } = await import('./jobs.mjs')
    env = { ...pythonEnv(), PYTHONHOME: '/pkg/' + pkgName, PYTHONPATH: '/pkg/' + pkgName + '/lib/python3.13' }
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
 * @param {ContentAddressedStore} cas
 * @param {{ name: string, version?: string, files: Record<string, string | Uint8Array>, description?: string | null }} library
 */
export async function importLibraryTreeToCas(cas, {
  name,
  version = '1.0.0',
  files,
  description = null,
} = /** @type {{ name: string, files: Record<string, Uint8Array> }} */ ({})) {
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
 * The value of `CHRONOLOG_PYTHON_LIBDIRS` for a package map (`{ <mount>: { ref } }` or
 * `{ <mount>: ref }`): the `/pkg/<mount>/lib` of each library package (a library tree and no
 * commands: a python-lib, a PyPI wheel, a Core library), in mount order, joined with `:`; '' when
 * there is none. The image's Python appends exactly these to its path (sitecustomize), so it never
 * looks through /pkg. Each package's node must be in `cas` (ENV_PACKAGE_UNAVAILABLE).
 * @param {ContentAddressedStore} cas
 * @param {Readonly<Record<string, string | { ref?: string }>> | null} [packages]
 */
export async function pythonLibraryDirs(cas, packages) {
  const dirs = []
  for (const [mount, item] of Object.entries(packages ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const ref = typeof item === 'string' ? item : item?.ref
    if (typeof ref !== 'string') continue
    const node = await cas.get(parseCasRef(ref), 'public')
    if (!node) throw new Error('ENV_PACKAGE_UNAVAILABLE:' + mount)
    const tool = decodePackageNode(node.bytes).tool
    if (tool?.libRoot && !(tool.bin && Object.keys(tool.bin).length)) dirs.push('/pkg/' + mount + '/lib')
  }
  return dirs.join(':')
}

/** @typedef {Parameters<typeof import('./channels.mjs').channelResolver>[0]} ResolverOptions */
/**
 * @typedef {object} LockEnvOptions
 * @property {ContentAddressedStore} cas
 * @property {ResolverOptions['channels']} [channels]
 * @property {ResolverOptions['verifyPublishers']} [verifyPublishers]
 * @property {boolean} [precompile]
 * @property {OciMirrors} [ociMirrors]
 * @property {typeof fetch} [fetchFn]
 * @property {((progress: LockProgress) => void) | null} [onProgress]
 * @property {readonly string[]} [hostRoots] catalogue roots the target page's host holds: their packages are locked by ref, not fetched
 * @property {import('./nix-catalogue-node.mjs').NixCatalogueSource} [nixCatalogue] default: `loadNixCatalogue()`
 * @property {EnvLock | null} [previous] the lock this one replaces: a PyPI release it names, still in `cas`, is not downloaded again
 * @property {boolean} [convertNix] whether a nixpkgs package nowhere prebuilt may be converted here with Nix (default true)
 */
/** @typedef {{ phase: 'lock', name: string, spec: string, index: number, total: number, message?: string }} LockProgress */
/**
 * Resolve a declarative `chronolog.env.json` manifest into a deterministic `chronolog.lock.json`.
 * Supports specs:
 * - `nixpkgs:<attr>` (or `nixpkgs#<attr>`) -> every command of that nixpkgs package, each mounted under
 *   its own name: from the OS image on this machine, the catalogue of converted packages, or a
 *   conversion here with Nix (nix/resolve.mjs). Its key in `packages` is a label only
 * - `starter:<name>` -> built-in `@chronolog/wasm-os` core package
 * - `<channel>:<pkgName>[@<version>]` -> signed `chronolog/registry` channel log in `channels`
 * - `cas:sha256-...` -> pinned CAS package ref directly
 * - `image:python3` -> the image's Python (python.json), the same /pkg/python3 an OS runs
 * - `python-lib:<version>` / `pypi:<name>==<version>` -> a Python library at /pkg/<mount>/lib, which
 *   the lock names in `policy.env.CHRONOLOG_PYTHON_LIBDIRS` (as it does any library package, a Core
 *   one too) for the image's Python to put on its path; `precompile` adds its bytecode,
 *   compiled by the image's Python
 * @param {EnvManifest} manifest
 * @param {LockEnvOptions} options
 * @returns {Promise<EnvLock>}
 */
export async function lockEnv(manifest, {
  cas,
  channels = {},
  verifyPublishers = {},
  precompile = false,
  ociMirrors,
  fetchFn = globalThis.fetch,
  onProgress = null,
  hostRoots = [],
  nixCatalogue,
  convertNix = true,
  previous = null,
} = /** @type {LockEnvOptions} */ ({})) {
  if (!manifest || manifest.format !== ENV_MANIFEST_FORMAT) {
    throw new Error(`ENV_MANIFEST_INVALID:${manifest?.format}`)
  }
  if ((manifest.runtime ?? 'wasm-os') !== 'wasm-os') throw new Error('ENV_UNSUPPORTED_RUNTIME')
  const execution = executionPolicy(manifest.executionBackend ?? manifest.policy?.env?.CHRONOLOG_EXECUTION_BACKEND)
  /** @type {ReturnType<typeof import('./channels.mjs').channelResolver> | null} */
  let resolveChannel = null
  const getResolveChannel = async () => {
    if (resolveChannel === null) {
      const { channelResolver } = await import('./channels.mjs')
      resolveChannel = channelResolver({ cas, declarations: manifest.channels, channels, verifyPublishers })
    }
    return resolveChannel
  }
  /** @type {Record<string, string>} */
  const packages = {}
  for (const key of manifest.presets ?? []) {
    if (!Object.hasOwn(ENV_PRESETS, key)) throw new Error('ENV_PRESET_INVALID:' + key)
    Object.assign(packages, /** @type {Record<string, EnvManifest>} */ (ENV_PRESETS)[key].packages)
  }
  const specs = { ...packages, ...manifest.packages }
  function libraryMount(/** @type {string} */ name) {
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
  /** The mounts of each npm package. @type {Map<string, string[]>} */
  const npmMounts = new Map()
  for (const [mount, spec] of Object.entries(specs)) {
    if (!spec.startsWith('npm:')) continue
    const name = spec.slice(4, spec.lastIndexOf('@'))
    npmMounts.set(name, [...npmMounts.get(name) ?? [], mount])
  }
  /** Why each package is there, by mount. @type {Map<string, Set<string>>} */
  const why = new Map(Object.entries(manifest.requiredBy ?? {}).map(([mount, by]) => [mount, new Set(by)]))
  for (const [name, item] of graph) {
    if (npmMounts.has(name)) continue
    const mount = libraryMount(name)
    specs[mount] = 'npm:' + name + '@' + item.version
    npmMounts.set(name, [mount])
    why.set(mount, new Set())
  }
  for (const [name, item] of graph) {
    for (const need of Object.keys(item.dependencies ?? {})) for (const mount of npmMounts.get(need) ?? []) {
      const by = why.get(mount) ?? new Set([ASKED])
      for (const user of npmMounts.get(name) ?? []) if (user !== mount) by.add(user)
      why.set(mount, by)
    }
  }
  /** @type {Record<string, string>} */
  const modules = Object.create(null)
  /** @type {Record<string, LockedPackage>} */
  const lockedPackages = {}
  /** @type {Map<string, string>} */
  const starters = new Map()
  const sortedSpecs = Object.entries(specs).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  // Together, so that one run of the image's Python compiles all of them
  const pythonLibraries = await putPythonLibraries(cas, sortedSpecs.filter(([, spec]) => typeof spec === 'string' && spec.startsWith('python-lib:')),
    fetchFn, precompile)
  let specIndex = 0
  /** @type {{ key: string, spec: string, resolved: import('./nix/resolve.mjs').ResolvedNixPackage }[]} */
  const nixPackages = []
  for (const [mountName, spec] of sortedSpecs) {
    specIndex++
    const progress = { phase: /** @type {const} */ ('lock'), name: mountName, spec, index: specIndex, total: sortedSpecs.length }
    onProgress?.(progress)
    if (nixSpecAttr(spec) !== null) {
      const { resolveNixPackage } = await import('./nix/resolve.mjs')
      nixPackages.push({ key: mountName, spec, resolved: await resolveNixPackage(cas, spec, { catalogue: nixCatalogue, hostRoots, convert: convertNix, fetchFn,
        log: message => onProgress?.({ ...progress, message }) }) })
      continue
    }
    // A Python library at /pkg/<mount>/lib: the lock names it in CHRONOLOG_PYTHON_LIBDIRS, which
    // the image's Python appends to its path (sitecustomize); no PYTHONPATH.
    if (spec.startsWith('python-lib:')) {
      lockedPackages[mountName] = pythonLibraries[mountName]
      continue
    }
    // The image's Python (python.json), the one the OS runs: the same /pkg/python3 package.
    if (spec.startsWith('image:')) {
      if (spec !== 'image:python3' || !['python3', 'python', 'py'].includes(mountName)) throw new Error('ENV_IMAGE_SPEC_INVALID:' + spec)
      const { preinstalledPython } = await import('./os.mjs')
      const { index, packages: image } = await preinstalledPython(cas)
      lockedPackages[mountName] = { ref: image.python3, source: spec, version: index.python.version }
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
      const kept = previous?.packages?.[mountName]
      if (kept?.source === spec && !precompile && await cas.get(parseCasRef(kept.ref), 'public') !== null) {
        lockedPackages[mountName] = kept
        continue
      }
      const { resolveWheel } = await import('./imports.mjs')
      const wheel = await resolveWheel(match[1], match[2], fetchFn)
      const pkg = await importPyPiWheelToCas(cas, wheel)
      lockedPackages[mountName] = { ref: pkg.ref, source: spec, url: wheel.url, sha256: pkg.sha256, version: wheel.version,
        ...(pkg.wasmExtensions && { wasmExtensions: pkg.wasmExtensions }) }
    } else if (spec.startsWith('npm:')) {
      const name = spec.slice(4, spec.lastIndexOf('@'))
      const item = /** @type {import('./imports.mjs').NpmRelease} */ (graph.get(name)) // every npm spec is in the graph
      if (item.entry) modules[name] ??= '/pkg/' + mountName + '/lib/' + item.entry
      lockedPackages[mountName] = { source: spec, ...item }
    } else {
      lockedPackages[mountName] = await (await getResolveChannel())(spec)
    }
  }
  // A nixpkgs package mounts all its commands. What the manifest asks for itself replaces a preset's
  // package of the same name; two packages it asks for itself may not both provide a command.
  const asked = new Set(Object.keys(manifest.packages ?? {}))
  /** @type {Map<string, string>} */
  const provider = new Map(Object.keys(lockedPackages).filter(mount => asked.has(mount) || !Object.hasOwn(packages, mount)).map(mount => [mount, mount]))
  for (const { key, spec, resolved } of nixPackages.sort((a, b) => Number(asked.has(a.key)) - Number(asked.has(b.key)))) {
    for (const [mount, item] of Object.entries(resolved.packages)) {
      assertMount(mount)
      const other = provider.get(mount)
      if (other !== undefined) {
        if (!asked.has(key)) continue
        throw new Error(`ENV_DUPLICATE_MOUNT:${mount}: both "${other}" and "${key}" (${spec}) provide it; remove one from packages`)
      }
      lockedPackages[mount] = item
      if (asked.has(key)) provider.set(mount, key)
    }
  }
  for (const [mount, by] of why) {
    const requiredBy = joinRequiredBy([...by], [...by])
    if (requiredBy?.length && Object.hasOwn(lockedPackages, mount)) lockedPackages[mount] = { ...lockedPackages[mount], requiredBy }
  }
  // Egress is the requesting owner's per-origin decision (`http.mjs`), not an environment allowlist.
  if (manifest.egress !== undefined || manifest.policy?.egress !== undefined) throw new Error('ENV_EGRESS_REMOVED')
  const policy = { ...manifest.policy }
  if (manifest.executionBackend !== undefined) policy.env = { ...policy.env, CHRONOLOG_EXECUTION_BACKEND: execution }
  if (Object.keys(modules).length) policy.env = { ...policy.env, CHRONOLOG_JS_MODULES: JSON.stringify(modules) }
  // Every run and job of the OS gets the lock's env (os-topic commandEnv): the libraries it mounts
  // (nixpkgs packages are commands, and may not be in `cas`)
  const libdirs = await pythonLibraryDirs(cas, Object.fromEntries(Object.entries(lockedPackages).filter(([, item]) => !item.nix)))
  if (libdirs) policy.env = { ...policy.env, CHRONOLOG_PYTHON_LIBDIRS: libdirs }
  return {
    format: ENV_LOCK_FORMAT,
    runtime: manifest.runtime ?? 'wasm-os',
    packages: Object.fromEntries(Object.entries(lockedPackages).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
    ...(Array.isArray(manifest.topics) && manifest.topics.length ? { topics: [...manifest.topics] } : {}),
    ...(manifest.seeds !== undefined ? { seeds: manifest.seeds } : {}),
    ...(manifest.sql !== undefined ? { sql: manifest.sql } : {}),
    ...(manifest.daemons !== undefined ? { daemons: manifest.daemons } : {}),
    ...(manifest.policy !== undefined || Object.keys(policy).length ? { policy } : {}),
    // Library paths alone must never clear an existing write or fuel ceiling.
    ...(manifest.policy === undefined && Object.keys(policy).length ? { mergePolicy: true } : {}),
  }
}

/**
 * Bring an OS to an environment, in one write: a `manifest`, locked here first, or a `lock`. The
 * locked packages go to `app.cas` (or `sourceCas`, when given) and from there to the log.
 * @param {import('./converge.mjs').EnvApp} app
 * @param {Omit<import('./converge.mjs').ApplyEnvOptions, 'lock' | 'onProgress'> & Omit<LockEnvOptions, 'cas' | 'onProgress'> &
 *   { lock?: EnvLock, manifest?: EnvManifest, onProgress?: ((progress: LockProgress | import('./converge.mjs').EnvProgress) => void) | null }} options
 */
export async function applyEnv(app, { lock, manifest, channels, verifyPublishers, precompile, ociMirrors, fetchFn, nixCatalogue, convertNix, ...options }) {
  if ((lock === undefined) === (manifest === undefined)) throw new Error('ENV_LOCK_OR_MANIFEST_REQUIRED: pass one of lock and manifest')
  const locked = lock ?? await lockEnv(/** @type {EnvManifest} */ (manifest), { cas: app.cas, channels, verifyPublishers, precompile, ociMirrors, fetchFn,
    nixCatalogue, convertNix, hostRoots: options.hostRoots, onProgress: options.onProgress })
  // What the lock names from the catalogue and neither the log nor the source has (a lock made on another machine)
  const { sourceCas } = options
  const refs = Object.values(locked.packages).filter(item => item.catalogue !== undefined).map(item => item.ref)
  if (!refs.length) return applyLock(app, { ...options, lock: locked })
  const { loadNixCatalogue, nixCatalogueObjects } = await import('./nix-catalogue-node.mjs')
  const objects = nixCatalogueObjects(nixCatalogue ?? await loadNixCatalogue({ fetchFn }), refs, { fetchFn })
  return applyLock(app, { ...options, lock: locked, sourceCas: {
    getRaw: async (hash, partition) => await sourceCas?.getRaw(hash, partition) ?? objects.getRaw(hash, partition) } })
}
