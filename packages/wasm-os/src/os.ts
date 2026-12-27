//! Node host API for the Chronolog-native Wasm OS (`os/<name>`).
//!
//!   const os = await createOs(app, { name: 'dev' })
//!   const r = await runOnOs(app, { name: 'dev', cmd: 'echo hello > /mnt/hi.txt && cat /mnt/hi.txt' })
//!
//! The OS is a reducer that runs WASI commands against the shared drive: no Linux boot and no RAM
//! checkpoints. People, browsers and scripts use the same `chronolog-tool/v1` contract.
//!
//! Pure browser/runtime helpers (`osTopic`, `osTopicState`, `osTopicConfig`, `isOsRunModifying`,
//! `runOnOs`, `installOsHostFromBytes`) live in `./os-browser.ts` so Node and browser builds
//! share a single implementation.

import { observeOperation, submitOperation } from './operation.ts'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { casRef, decodePackageNode, putBlobDag, putTreeDag, putWasiImage, putWasmContinuationProgram, readWasiImage, seedStandardModules } from '@chronolog/peer-session/kernel'
import { commandLimits, imagePackages, PYTHON_IMAGE_FORMAT, pythonImagePackages, pythonInterpreterPackage } from './preinstalled.ts'
import { clangImagePackages } from './clang-image.ts'
import { rustImagePackages } from './rust-image.ts'
import { NODE_LIMITS, NODE_PROGRAM, nodeImageIndex, nodeImagePackages } from './node-image.ts'
import { PROCESS_TREE_PREFIX, processTreeTopic, imageJobs, putJobProgram, PYTHON_EXECUTABLE, PYTHON_FUEL, PYTHON_LIMITS, pythonEnv } from './jobs.ts'
import { STARTER_PACKAGES } from './starter-packages.ts'
import { pinnedWasiToolBuilds, putWasiToolPackage, toolBuildsIndex, toolLimits } from './wasi-package.ts'
import { canonicalJson, resolveTopicDomain } from './internal/util.ts'
export { prebuildWasiToolBuilds, putWasiToolPackage } from './wasi-package.ts'
import {
  base64ToBytes,
  base64ToUtf8,
  bindOsServicesFromBytes,
  bindOsVfs,
  claimOsAccount,
  createOsFromBytes,
  createOsFromImage,
  fetchNodeAlone,
  installOsHostFromBytes,
  installOsHostFromImage,
  isOsRunModifying,
  likelyReadOnlyShellCommand,
  osWriteCapability,
  READ_ONLY_COMMANDS,
  OS_IMAGE_ROOT_FORMAT,
  putOsImageRoot,
  putShellPackage,
  readOsImageRoot,
  SHELL_COMMANDS,
  SHELL_LIMITS,
  osTopic,
  osTopicConfig,
  osTopicState,
  osVfsPolicy,
  prepareOsServiceBindingsFromBytes,
  readRunOutput,
  runOnOs,
  stoppedCommands,
  takeBackCommand,
  whenFolded,
  setSudoRules,
  upgradeOsServicesFromBytes,
  bindInstalledOs,
  OWNER_SETTLEMENT,
  osSettlement,
} from './os-browser.ts'

export {
  SHELL_COMMANDS,
  createOsFromImage,
  installOsHostFromImage,
  OS_IMAGE_ROOT_FORMAT,
  putOsImageRoot,
  readOsImageRoot,
  OWNER_SETTLEMENT,
  osSettlement,
  base64ToBytes,
  base64ToUtf8,
  bindOsServicesFromBytes,
  bindOsVfs,
  claimOsAccount,
  createOsFromBytes,
  installOsHostFromBytes,
  isOsRunModifying,
  likelyReadOnlyShellCommand,
  osWriteCapability,
  READ_ONLY_COMMANDS,
  osTopic,
  osTopicConfig,
  osTopicState,
  osVfsPolicy,
  prepareOsServiceBindingsFromBytes,
  readRunOutput,
  runOnOs,
  stoppedCommands,
  takeBackCommand,
  whenFolded,
  setSudoRules,
  upgradeOsServicesFromBytes,
}

export { createDefaultJetRegistry, ensureDefaultJets, jetStatus } from './jets.ts'
export { imagePackages, PREINSTALLED_FORMAT, PYTHON_IMAGE_FORMAT, pythonImagePackages } from './preinstalled.ts'
export {
  execOnOs,
  foregroundArgv,
  formatProcessAddress,
  imageJobs,
  isProcessTreeTopic,
  JOBS_FORMAT,
  parseProcessAddress,
  PROCESS_TREE_PREFIX,
  processGroupRoot,
  processTopicForPid,
  processTreeRoot,
  processTreeTopic,
  putJobProgram,
} from './jobs.ts'
export {
  classifyEffectCommand,
  describeJobEffects,
  effectsForJob,
  EXTERNAL_EFFECT_TOOL_JOBS,
  JOB_EFFECTS,
} from './effect-jobs.ts'
import { TOOL_JOBS } from './effect-jobs.ts'
import { readContinuationFile } from './continuation-file.ts'
import { toolJobFiles } from './optional-artifacts.ts'
export { openSandbox, normalizeDrivePath, toGuestPath } from './sandbox.ts'
export * from './proc-templates.ts'
import { openSandbox } from './sandbox.ts'
import { REDUCERS } from './reducers.generated.ts'
import { applyEnv, ENV_PRESETS } from './env.ts'
import { checkNixCatalogue, NIX_CATALOGUE_MOUNT, putNixCatalogueMount } from './nix-catalogue.ts'
import { computeImageCacheKey, defaultImageCacheDir, loadImageCasPack, saveImageCasPack } from './image-cache.ts'
export { computeImageCacheKey, defaultImageCacheDir, loadImageCasPack, saveImageCasPack } from './image-cache.ts'

import type { Cas, CasRef, JobMap, JobSpec, JsonObject, KeptRun, OsApp, OsConfig, OsDescription, PackageRefs, Session } from './shapes.ts'
import type { OsBindApp } from './os-browser.ts'
import type { ClangImageIndex } from './clang-image.ts'
import type { RustImageIndex } from './rust-image.ts'
import type { NodeImageIndex } from './node-image.ts'
import type { PythonImageIndex } from './preinstalled.ts'
import type { ToolBuildsIndex } from './wasi-package.ts'
export type TopicBinding = NonNullable<ReturnType<NonNullable<OsBindApp['session']['authority']>['latest']>['registers']['bindings'] extends ReadonlyMap<string, infer B> ? B : never>
/** the image's directory (PREINSTALLED_DIR) */
export type ImageDir = { dir?: string }
export type StoredImageRoot = Omit<import('./os-browser.ts').OsImageRoot, 'format'> & { ref: CasRef, builds: string[] }

const SELF_EXT = import.meta.url.endsWith('.ts') ? '.ts' : '.js'
export const SHELL_WASM_PATH = resolve(import.meta.dirname, '..', 'artifacts', 'chronolog-shell.wasm')
const OS_TOPIC_PATH = resolve(import.meta.dirname, `os-topic${SELF_EXT}`)
const ACCOUNTS_PATH = resolve(import.meta.dirname, `accounts${SELF_EXT}`)

const installed: WeakMap<Cas, Promise<OsHost>> = new WeakMap()

// In a checkout, use the image built beside this source. An ancestor
// node_modules can otherwise silently substitute a different OS release.
function imageDir() {
  const local = resolve(import.meta.dirname, '../../nix-autoport')
  if (existsSync(resolve(local, 'package.json'))) return local
  try {
    return dirname(fileURLToPath(import.meta.resolve('@chronolog/wasm-os-nixpkgs/preinstalled.json')))
  } catch (error) {
    if ((error as { code?: string }).code !== 'ERR_MODULE_NOT_FOUND') throw error
    return local
  }
}
export const PREINSTALLED_DIR = imageDir()

// In a checkout the image's files are fetched, not committed: image-files.json indexes them and
// scripts/fetch-os-image.ts puts them in place (the npm package carries the files, not the index).
// Refuse to read an image whose files are not all there, rather than read part of one.
const fetchedImageDirs = new Set<string>()
export function requireImageFiles(dir = PREINSTALLED_DIR) {
  if (fetchedImageDirs.has(dir)) return
  const indexPath = resolve(dir, 'image-files.json')
  if (existsSync(indexPath)) {
    let files
    try { files = JSON.parse(readFileSync(indexPath, 'utf8')).files } catch { files = null }
    if (!files || typeof files !== 'object') throw new Error(`OS_IMAGE_INDEX_INVALID:${indexPath}`)
    const missing = Object.keys(files).find(path => !existsSync(resolve(dir, path)))
    if (missing !== undefined) throw new Error(`OS_IMAGE_NOT_FETCHED:${missing}: run node scripts/fetch-os-image.ts, or node scripts/pack-os-image.ts after building the image here`)
  }
  fetchedImageDirs.add(dir)
}
const imageCache: WeakMap<Cas, Map<string, Promise<unknown>>> = new WeakMap()
const cached = <T>(cas: Cas, key: string, load: () => Promise<T>): Promise<T> => {
  let perCas = imageCache.get(cas)
  if (!perCas) imageCache.set(cas, perCas = new Map())
  if (!perCas.has(key)) perCas.set(key, load())
  return (perCas.get(key) as Promise<T>)
}
/**
 * The image's C/C++ toolchain index (clang.json) when the toolchain is installed beside it, else
 * null. clang.json is committed, its files are not (scripts/fetch-clang-image.ts puts them in
 * artifacts/<dir>/): without them the image has no compilers, and its digest says so. A toolchain
 * directory that is there but incomplete is an error (clangImagePackages).
 */
function installedClangIndex(dir: string): ClangImageIndex | null {
  const path = resolve(dir, 'clang.json')
  if (!existsSync(path)) return null
  const index = JSON.parse(readFileSync(path, 'utf8'))
  return typeof index?.dir === 'string' && existsSync(resolve(dir, 'artifacts', index.dir)) ? index : null
}

/** The image's Rust 1.90.0 toolchain index (rust.json) when installed beside it, else null. */
function installedRustIndex(dir: string): RustImageIndex | null {
  const path = resolve(dir, 'rust.json')
  if (!existsSync(path)) return null
  const index = JSON.parse(readFileSync(path, 'utf8'))
  return typeof index?.dir === 'string' && existsSync(resolve(dir, 'artifacts', index.dir)) ? index : null
}

/** The image's Node.js index (node.json) when installed beside it, else null: `node` is chronolog-js then. */
function installedNodeIndex(dir: string): NodeImageIndex | null {
  const path = resolve(dir, 'node.json')
  if (!existsSync(path)) return null
  const index = nodeImageIndex(JSON.parse(readFileSync(path, 'utf8')))
  return existsSync(resolve(dir, 'artifacts', index.dir)) ? index : null
}

/**
 * The preinstalled nixpkgs commands (preinstalled.json of `@chronolog/wasm-os-nixpkgs`), the
 * image's Python (python.json) and its C/C++ toolchain (clang.json), stored in `cas`, as
 * `{ command: pkgRef }`. An OS without its image is an error: install the companion package, pass
 * `packages`, or create it from an image root (`createOs({ image })`). `dir` is the image's
 * directory (PREINSTALLED_DIR).
 */
const inflateWheelMember = (raw: Uint8Array, size: number) => inflateRawSync(raw, { maxOutputLength: Math.max(1, size) })

const DEFAULT_CODING_STARTERS = Object.freeze([
  'js', 'node', 'oxc', 'tendril-build', 'ast', 'fd', 'rg', 'tree-sitter', 'wasm-tools', 'wcc', 'rustc', 'cargo', 'zk', 'chronolog-tools', 'pkg-build',
])

function extractZipEntries(zipBytes: Uint8Array) {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength)
  let eocd = -1
  for (let i = zipBytes.byteLength - 22; i >= Math.max(0, zipBytes.byteLength - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) return {}
  const entriesCount = view.getUint16(eocd + 10, true)
  let pos = view.getUint32(eocd + 16, true)
  const files: Record<string, Uint8Array> = {}
  const dec = new TextDecoder()
  for (let i = 0; i < entriesCount && pos + 46 <= zipBytes.byteLength; i++) {
    if (view.getUint32(pos, true) !== 0x02014b50) break
    const method = view.getUint16(pos + 10, true)
    const compSize = view.getUint32(pos + 20, true)
    const uncompSize = view.getUint32(pos + 24, true)
    const nameLen = view.getUint16(pos + 28, true)
    const extraLen = view.getUint16(pos + 30, true)
    const commentLen = view.getUint16(pos + 32, true)
    const localOff = view.getUint32(pos + 42, true)
    const name = dec.decode(zipBytes.subarray(pos + 46, pos + 46 + nameLen))
    pos += 46 + nameLen + extraLen + commentLen
    if (!name || name.endsWith('/') || name.includes('..') || name.startsWith('/')) continue
    const lNameLen = view.getUint16(localOff + 26, true)
    const lExtraLen = view.getUint16(localOff + 28, true)
    const dataStart = localOff + 30 + lNameLen + lExtraLen
    const raw = zipBytes.subarray(dataStart, dataStart + compSize)
    if (method === 0) files[name] = new Uint8Array(raw)
    else if (method === 8) files[name] = new Uint8Array(inflateRawSync(raw, { maxOutputLength: Math.max(1, uncompSize) }))
  }
  return files
}

// The one-shot builds (lowered and metered, `wasiProcV3Build`) of the shell and the image's large coding tools
// are made once, when the image is packed (scripts/build-tool-builds.ts), never at image
// preparation. tool-builds.json (committed) names each by its build key with its root; its
// files (artifacts/tool-builds/<root>.wasm) travel with the image's other files. Preparation only pins them
// (`tool.builds`), so it neither lowers nor stores a build, but for the shell's, which every OS runs. A host stores them
// (`storeOsImageBuilds`) and serves them as roots of their own (`osImageRoot` `builds`), and a
// device's first run of a tool fetches the build it takes instead of making it; it builds one
// itself only when no one serves it (or the index lacks its key). Clang has none: its build is
// 24 MB to fetch compressed, and a device makes it in about that time.
export const TOOL_BUILD_MIN_BYTES = 512 * 1024
export const TOOL_BUILDS_DIR = 'tool-builds'

/** The image's tool-builds index (tool-builds.json), checked, or null when it has none. */
function installedToolBuilds(dir: string) {
  const path = resolve(dir, 'tool-builds.json')
  if (!existsSync(path)) return null
  let index
  try { index = JSON.parse(readFileSync(path, 'utf8')) } catch { throw new Error('TOOL_BUILDS_INDEX_INVALID') }
  return toolBuildsIndex(index)
}

export const PREBUILT_NIX_TOOLS = Object.freeze(['nano', 'sqlite3', 'bc', 'jq', 'lua'])

/**
 * The programs whose builds the image pins, as the pack step builds them: `{ name, bytes,
 * maxMemoryBytes }` for the shell, every coding tool of TOOL_BUILD_MIN_BYTES or more, and the top
 * interactive nixpkgs tools present in `preinstalled.json`.
 */
export function imageToolBuildSources({ dir = PREINSTALLED_DIR }: ImageDir = {}) {
  const out: { name: string, bytes: Uint8Array, maxMemoryBytes: number | undefined }[] = []
  const seen = new Set<string>()
  out.push({ name: 'sh', bytes: new Uint8Array(readFileSync(SHELL_WASM_PATH)), maxMemoryBytes: SHELL_LIMITS.maxMemoryBytes })
  for (const name of DEFAULT_CODING_STARTERS) {
    const spec = STARTER_PACKAGES[name], path = spec?.wasmPath
    if (!path || !existsSync(path) || seen.has(path)) continue
    seen.add(path)
    const bytes = new Uint8Array(readFileSync(path))
    if (bytes.byteLength < TOOL_BUILD_MIN_BYTES) continue
    out.push({ name, bytes, maxMemoryBytes: { ...commandLimits(bytes), ...spec.limits }.maxMemoryBytes })
  }
  const node = installedNodeIndex(dir)
  if (node) out.push({ name: 'node', bytes: new Uint8Array(readFileSync(resolve(dir, 'artifacts', node.dir, NODE_PROGRAM))), maxMemoryBytes: node.limits.maxMemoryBytes })
  const indexPath = resolve(dir, 'preinstalled.json')
  if (existsSync(indexPath)) {
    const index = JSON.parse(readFileSync(indexPath, 'utf8'))
    const wanted = new Set(PREBUILT_NIX_TOOLS)
    const claimed = new Set<string>()
    for (const pkg of index?.packages ?? []) {
      for (const command of pkg.commands ?? []) {
        if (!wanted.has(command.name) || claimed.has(command.name)) continue
        claimed.add(command.name)
        const file = command.aliasOf ?? command.name
        const binPath = resolve(dir, 'artifacts', pkg.attr, 'bin', file)
        if (!existsSync(binPath) || seen.has(binPath)) continue
        seen.add(binPath)
        const bytes = new Uint8Array(readFileSync(binPath))
        if (bytes.byteLength < TOOL_BUILD_MIN_BYTES) continue
        const limits = command.limits !== undefined ? toolLimits(command.limits) : commandLimits(bytes)
        out.push({ name: command.name, bytes, maxMemoryBytes: limits.maxMemoryBytes })
      }
    }
  }
  return out
}

/** The shell's pin, as the coding tools have theirs: a page's first command takes the build instead of making it. */
const pinnedShellBuilds = (toolBuilds: ToolBuildsIndex | null, shellBytes: Uint8Array) => pinnedWasiToolBuilds(toolBuilds, shellBytes, { maxMemoryBytes: SHELL_LIMITS.maxMemoryBytes })

/**
 * Store the shell's finished build where its file is at hand. Every OS runs its shell, and a first command that
 * makes the build takes a second longer than one that finds it. The other builds are only pinned (`storeOsImageBuilds`).
 */
async function storeShellBuild(cas: Cas, shellBuilds: Record<string, string> | null, dir: string) {
  const files = installedToolBuilds(dir)?.dir
  const roots = Object.values(shellBuilds ?? {}).map(ref => ref.slice('cas:sha256-'.length))
  if (files !== undefined) await storeImageBuilds(cas, roots.filter(root => existsSync(resolve(dir, 'artifacts', files, `${root}.wasm`))), { dir })
}

/** The stored program of a starter package that stops where it waits (`job` in starter-packages.ts), or null. */
export async function starterContinuation(cas: Cas, { job }: import('./starter-packages.ts').StarterPackage) {
  const files = job === undefined ? null : toolJobFiles(job)
  if (job === undefined || files === null) return null
  return cached(cas, `continuation:${job}`, async () =>
    putWasmContinuationProgram(cas, readContinuationFile(JSON.parse(readFileSync(files.json, 'utf8')), new Uint8Array(readFileSync(files.wasm)), job), 'public'))
}

/**
 * Package the directly-compiled core coding WASI tools (`@chronolog/wasm-os-tools`: js, node, oxc,
 * fd, rg, tree-sitter, wasm-tools, wcc, zk, chronolog-tools) directly into the default OS image,
 * each of TOOL_BUILD_MIN_BYTES or more pinning its prebuilt build
 * (`toolBuilds`, the image's tool-builds index): pins only, nothing is built or stored here.
 */
async function defaultCodingPackages(cas: Cas, { toolBuilds = null }: { toolBuilds?: ToolBuildsIndex | null } = {}) {
  const out: PackageRefs = {}
  const blobs: Map<string, { ref: CasRef, limits: ReturnType<typeof commandLimits>, builds: Record<string, string> | null }> = new Map()
  const libs: Map<string, CasRef | null> = new Map()
  for (const name of DEFAULT_CODING_STARTERS) {
    const spec = STARTER_PACKAGES[name]
    if (!spec?.wasmPath || !existsSync(spec.wasmPath)) continue
    if (!blobs.has(spec.wasmPath)) {
      const bytes = new Uint8Array(readFileSync(spec.wasmPath))
      const limits = { ...commandLimits(bytes), ...spec.limits }
      const builds = bytes.byteLength >= TOOL_BUILD_MIN_BYTES
        ? await pinnedWasiToolBuilds(toolBuilds, bytes, { maxMemoryBytes: limits.maxMemoryBytes })
        : null
      blobs.set(spec.wasmPath, { ref: casRef((await putBlobDag(cas, bytes, 'public')).hash), limits, builds })
    }
    let libRoot: CasRef | null = null
    if (spec.libZipPath && existsSync(spec.libZipPath)) {
      if (!libs.has(spec.libZipPath)) {
        const entries = extractZipEntries(new Uint8Array(readFileSync(spec.libZipPath)))
        libs.set(spec.libZipPath, Object.keys(entries).length > 0 ? (await putTreeDag(cas, entries, 'public')).ref : null)
      }
      libRoot = libs.get(spec.libZipPath) ?? null
    }
    const { ref, limits, builds } = (blobs.get(spec.wasmPath) as NonNullable<ReturnType<typeof blobs.get>>)
    out[name] = (await putWasiToolPackage(cas, {
      name, version: spec.version ?? '0.1.0', wasmRef: ref, binName: name, libRoot,
      description: spec.description, limits, builds, continuation: await starterContinuation(cas, spec),
    })).ref
  }
  return out
}

const shippedNixCatalogue = () => checkNixCatalogue(JSON.parse(readFileSync(resolve(import.meta.dirname, 'nix-catalogue.json'), 'utf8')))

export function preinstalledPackages(cas: Cas, { dir = PREINSTALLED_DIR, includeCodingTools = dir === PREINSTALLED_DIR }: ImageDir & { includeCodingTools?: boolean } = {}): Promise<PackageRefs> {
  return cached(cas, `packages:${includeCodingTools ? 'coding' : 'plain'}:${dir}`, async () => {
    const indexPath = resolve(dir, 'preinstalled.json')
    if (!existsSync(indexPath)) throw new Error('PREINSTALLED_IMAGE_MISSING: npm install @chronolog/wasm-os-nixpkgs, or createOs({ image })')
    requireImageFiles(dir)
    const readFile = async (path: string) => new Uint8Array(readFileSync(resolve(dir, 'artifacts', path)))
    const clang = installedClangIndex(dir)
    const rust = installedRustIndex(dir)
    const node = installedNodeIndex(dir)
    const toolBuilds = installedToolBuilds(dir)
    const [codingPkgs, clangPkgs, rustPkgs, nodePkgs, pythonPkgs, commands] = await Promise.all([
      includeCodingTools ? defaultCodingPackages(cas, { toolBuilds }) : Promise.resolve({}),
      clang ? clangImagePackages(cas, { index: clang, readFile }) : Promise.resolve({}),
      rust ? rustImagePackages(cas, { index: rust, readFile }) : Promise.resolve({}),
      node ? nodeContinuation(cas, dir, node).then(continuation => nodeImagePackages(cas, { index: node, readFile, toolBuilds, continuation })) : Promise.resolve({}),
      existsSync(resolve(dir, 'python.json')) ? preinstalledPython(cas, { dir }).then(python => python.packages) : Promise.resolve({}),
      imagePackages(cas, { index: JSON.parse(readFileSync(indexPath, 'utf8')), readFile, toolBuilds }),
    ])
    const image = { ...codingPkgs, ...clangPkgs, ...rustPkgs, ...nodePkgs, ...pythonPkgs, ...commands }
    if (!includeCodingTools) return image
    const shellBytes = new Uint8Array(readFileSync(SHELL_WASM_PATH))
    const [shellBlob, shellBuilds] = await Promise.all([
      putBlobDag(cas, shellBytes, 'public'),
      pinnedShellBuilds(toolBuilds, shellBytes),
    ])
    const shell = await putShellPackage(cas, casRef(shellBlob.hash), { builds: shellBuilds })
    return {
      // `sh` as well: a job mounts this image alone, and its programs start a shell by that name (`npm run`, `system()`)
      ...Object.fromEntries(['sh', ...SHELL_COMMANDS].map(name => [name, shell])),
      // What the terminal's `pkg search` and `pkg add` read: the list alone, never the packages
      [NIX_CATALOGUE_MOUNT]: await putNixCatalogueMount(cas, shippedNixCatalogue(), { image }),
      ...image,
    }
  })
}

/**
 * The image's Python alone (python.json), for a run or an environment without the rest of the
 * image: `{ index, readFile, continuation, packages }`, `packages` as pythonImagePackages gives them (/pkg/python3
 * is the same ref as in an OS). PYTHON_IMAGE_MISSING without python.json.
 */
export function preinstalledPython(cas: Cas, { dir = PREINSTALLED_DIR } = {}) {
  return cached(cas, `python:${dir}`, async () => {
    const indexPath = resolve(dir, 'python.json')
    if (!existsSync(indexPath)) throw new Error('PYTHON_IMAGE_MISSING: npm install @chronolog/wasm-os-nixpkgs, or build it (scripts/build-python-image.ts)')
    requireImageFiles(dir)
    const index = (JSON.parse(readFileSync(indexPath, 'utf8')) as PythonImageIndex)
    if (index.format !== PYTHON_IMAGE_FORMAT) throw new Error('PYTHON_IMAGE_INDEX_INVALID')
    const readFile = async (path: string) => new Uint8Array(readFileSync(resolve(dir, 'artifacts', path)))
    const continuation = await pythonContinuation(cas, dir, index)
    return {
      index,
      readFile,
      continuation,
      packages: await pythonImagePackages(cas, {
        index,
        readFile,
        inflateRaw: inflateWheelMember,
        continuation,
      }),
    }
  })
}

/**
 * The image's Python job program (jobs.json), stored, or null where it is not of this interpreter and its memory: while
 * an image is built, before scripts/build-job-programs.ts.
 */
const pythonContinuation = (cas: Cas, dir: string, { python }: PythonImageIndex) =>
  imageContinuation(cas, dir, 'python3', python.files['bin/python3.wasm'], (python.limits ?? PYTHON_LIMITS).maxMemoryBytes)
/** The same of the image's Node.js. */
const nodeContinuation = (cas: Cas, dir: string, { files, limits }: NodeImageIndex) =>
  imageContinuation(cas, dir, 'node', files[NODE_PROGRAM], (limits ?? NODE_LIMITS).maxMemoryBytes)
async function imageContinuation(cas: Cas, dir: string, command: string, source: string | undefined, maxMemoryBytes: number | undefined): Promise<string | null> {
  const path = resolve(dir, 'jobs.json'), job = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).programs?.[command] : undefined
  if (typeof job?.file !== 'string' || job.source !== source) return null
  const manifest = JSON.parse(readFileSync(resolve(dir, job.file.replace(/\.wasm$/u, '.json')), 'utf8'))
  if (manifest.maxMemoryBytes !== maxMemoryBytes) return null
  return putWasmContinuationProgram(cas, readContinuationFile(manifest, new Uint8Array(readFileSync(resolve(dir, job.file))), job.file), 'public')
}

/**
 * The image's interpreter as `name` (Core's `cpython` release): the package of /pkg/python3 under
 * its own name. Its version names that package (`3.13.18-image.<12 hex of its ref>`), so a new
 * image, environment or limit is a new release and never conflicts with an earlier one.
 */
export async function preinstalledPythonRelease(cas: Cas, { name = 'cpython', dir = PREINSTALLED_DIR } = {}) {
  const { index, readFile, packages, continuation } = await preinstalledPython(cas, { dir })
  const pyRef = packages.python3
  if (!pyRef) throw new Error('PREINSTALLED_PYTHON_MISSING')
  const version = `${index.python.version}-image.${pyRef.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)}`
  return { ref: await pythonInterpreterPackage(cas, { index, readFile, name, version, continuation }), version }
}

/** The image's packages as one node (Chronolog's `putWasiImage`): what its descriptors name. */
export function preinstalledImage(cas: Cas, { dir = PREINSTALLED_DIR }: ImageDir = {}): Promise<CasRef> {
  return cached(cas, `image:${dir}`, async () => putWasiImage(cas, await preinstalledPackages(cas, { dir })))
}

/**
 * The job builds of the image's terminal programs (jobs.json, `scripts/build-job-programs.ts`),
 * stored in `cas`, as `{ command: descriptorRef }`. Each descriptor names the image
 * (`preinstalledImage`) that the OS's one-shot runs mount. Empty until they are built.
 */
export function preinstalledJobs(cas: Cas, { dir = PREINSTALLED_DIR }: ImageDir = {}): Promise<JobMap> {
  return cached(cas, `jobs:${dir}`, async () => {
    const indexPath = resolve(dir, 'jobs.json')
    if (!existsSync(indexPath)) return {}
    const image = await preinstalledImage(cas, { dir })
    const jobs: JobMap = await imageJobs(cas, { index: JSON.parse(readFileSync(indexPath, 'utf8')), image,
      readFile: async (path: string) => new Uint8Array(readFileSync(resolve(dir, path))) })
    const pyDesc = typeof jobs.python3 === 'string' ? jobs.python3 : jobs.python3?.descriptor
    if (pyDesc) {
      jobs.pytest ??= { descriptor: pyDesc, argv: [PYTHON_EXECUTABLE, '-m', 'chronolog_pytest'], env: pythonEnv(), maxFuel: PYTHON_FUEL, effects: ['compute'] }
    }
    // The coding tools' own job programs (scripts/build-tools-job.ts)
    for (const { program, commands, maxFuel } of TOOL_JOBS) {
      const files = toolJobFiles(program)
      if (files === null) continue
      const descriptor = await putJobProgram(cas, readContinuationFile(JSON.parse(readFileSync(files.json, 'utf8')), new Uint8Array(readFileSync(files.wasm)), program), { image, maxFuel })
      for (const [cmd, spec] of Object.entries(commands)) {
        jobs[cmd] ??= { descriptor, argv: [...spec.argv], effects: [...spec.effects] }
      }
    }
    return jobs
  })
}

/** the prepared image kept on disk; a null `cacheDir` keeps none */
export type ImageCacheOptions = { imageCache?: boolean, cacheDir?: string | null }

/**
 * The OS image root of the preinstalled image (`putOsImageRoot`), stored in `cas`: its packages'
 * image, the shell, the OS descriptor with the default limits and the job builds. Returns the
 * root's fields and its `ref`. One root names the whole image: a host keeps one copy of it for all
 * its pages, and `createOs({ image: ref })` binds an OS from it on a device without the image.
 * `builds` lists the roots of the builds its packages pin (`tool.builds`: the Python image's
 * one-shot builds and its job builds, and the coding tools' from tool-builds.json): lazy references
 * outside the root's closure, which a host must hold too (as whole roots of their own) for devices
 * to fetch them. Python's job builds and the tool builds but the shell's are pinned, not stored: a host stores them
 * with `storeOsImageBuilds`. `dir` is the image's directory (PREINSTALLED_DIR).
 */
export function osImageRoot(cas: Cas, { dir = PREINSTALLED_DIR, imageCache: useDiskCache = true, cacheDir }: ImageDir & ImageCacheOptions = {}): Promise<StoredImageRoot> {
  const diskEnabled = useDiskCache !== false && (cacheDir !== undefined ? cacheDir !== null : defaultImageCacheDir() !== null)
  return cached(cas, `root:${dir}`, async () => {
    const cacheKey = diskEnabled
      ? computeImageCacheKey({ dir, shellWasmPath: SHELL_WASM_PATH, osTopicPath: OS_TOPIC_PATH, accountsPath: ACCOUNTS_PATH })
      : null
    if (cacheKey) {
      const hit = (await loadImageCasPack(cas, cacheKey, ...(cacheDir !== undefined ? [{ cacheDir }] : [])) as StoredImageRoot | null)
      if (hit) {
        let perCas = imageCache.get(cas)
        if (!perCas) imageCache.set(cas, perCas = new Map())
        perCas.set(`image:${dir}`, Promise.resolve(hit.image))
        perCas.set(`jobs:${dir}`, Promise.resolve(hit.jobs))
        return hit
      }
    }
    const [image, jobs] = await Promise.all([preinstalledImage(cas, { dir }), preinstalledJobs(cas, { dir })])
    const shellBytes = new Uint8Array(readFileSync(SHELL_WASM_PATH))
    const shellBuilds = await pinnedShellBuilds(installedToolBuilds(dir), shellBytes)
    const [host] = await Promise.all([installOsHostFromBytes(cas, { shellWasmBytes: shellBytes, shellBuilds, image }), storeShellBuild(cas, shellBuilds, dir)])
    const root = { image, shell: host.shell, descriptor: host.descriptor, jobs, programs: Object.keys(await readWasiImage(cas, image, 'public')).sort() }
    const built = { ...root, ref: await putOsImageRoot(cas, root), builds: await pinnedBuildRoots(cas, image, host.shell) }
    if (cacheKey) await saveImageCasPack(cas, cacheKey, built, ...(cacheDir !== undefined ? [{ cacheDir }] : []))
    return built
  })
}

/** The roots of the builds the packages of `image` (and optional `shell`) pin, sorted. */
async function pinnedBuildRoots(cas: Cas, image: CasRef, shell: CasRef | null = null) {
  const roots: Set<string> = new Set()
  const refs = new Set(Object.values(await readWasiImage(cas, image, 'public')))
  if (shell !== null) refs.add(shell)
  for (const ref of refs) {
    const node = await cas.get(ref.slice('cas:sha256-'.length), 'public')
    let pkg: ReturnType<typeof decodePackageNode> | null = null
    try { pkg = node === null ? null : decodePackageNode(node.bytes) } catch { pkg = null }
    for (const build of Object.values(pkg?.tool?.builds ?? {})) roots.add(build.slice('cas:sha256-'.length))
  }
  return [...roots].sort()
}

/**
 * Store in `cas` the prebuilt builds the preinstalled image's root pins (`osImageRoot` `builds`)
 * and image preparation leaves out: what a host runs before it serves the root's builds to
 * devices. They are the coding tools' (artifacts/tool-builds/, tool-builds.json) and a Python job's
 * of the extension modules (python.json `jobBuilds`). A build `cas` holds already is not read
 * again; files that are not the build the index names are refused (IMAGE_BUILD_MISMATCH:<key>).
 * Returns the roots stored.
 */
export async function storeOsImageBuilds(cas: Cas, { dir = PREINSTALLED_DIR, ...options }: ImageDir & ImageCacheOptions = {}) {
  return storeImageBuilds(cas, (await osImageRoot(cas, { dir, ...options })).builds, { dir })
}

/** The prebuilt builds among `roots` (build roots), stored in `cas` from the image in `dir`: `storeOsImageBuilds`. */
export async function storeImageBuilds(cas: Cas, roots: readonly string[], { dir = PREINSTALLED_DIR } = {}) {
  const builds: Map<string, { key: string, store: () => Promise<string> }> = new Map()
  const read = (file: string) => {
    const path = resolve(dir, 'artifacts', file)
    if (!existsSync(path)) throw new Error(`IMAGE_BUILD_FILE_MISSING:${file}`)
    return new Uint8Array(readFileSync(path))
  }
  const tools = installedToolBuilds(dir)
  for (const [key, { root }] of Object.entries(tools?.programs ?? {})) {
    builds.set(root, { key, store: async () => casRef((await putBlobDag(cas, read(`${tools?.dir}/${root}.wasm`), 'public')).hash) })
  }
  const pythonPath = resolve(dir, 'python.json')
  const modules: PythonImageIndex['jobBuilds'] = existsSync(pythonPath) ? JSON.parse(readFileSync(pythonPath, 'utf8')).jobBuilds : undefined
  for (const [key, { root }] of Object.entries(modules?.programs ?? {})) {
    builds.set(root, { key, store: async () => {
      const file = `${modules?.dir}/${key}`
      return putWasmContinuationProgram(cas, readContinuationFile(JSON.parse(new TextDecoder().decode(read(`${file}.json`))), read(`${file}.wasm`), file), 'public')
    } })
  }
  const stored: string[] = []
  for (const root of roots) {
    const build = builds.get(root)
    if (build === undefined || await cas.get(root, 'public') !== null) continue
    if (await build.store() !== casRef(root)) throw new Error(`IMAGE_BUILD_MISMATCH:${build.key}`)
    stored.push(root)
  }
  return stored
}

export interface InstallOsHostOptions {
  packages?: PackageRefs // in place of the preinstalled image
  shellWasmBytes?: Uint8Array | null
  maxFuel?: number
  maxMemoryBytes?: number
}
export type OsHost = import('./os-browser.ts').InstalledOsHost & { jobs: JobMap, programs: readonly string[], osImage?: CasRef, packagesImage?: CasRef }
// A descriptor pins at most 256 packages, `sh` among them. The preinstalled image alone has as many,
// so a map with that and more goes into an image of its own, which the descriptor names. It doesn't
// link it: the binding names it too (`config.packagesImage`), or no other device would get the packages.
type OwnPackages = { packages?: PackageRefs, image?: CasRef }
const ownPackages = async (cas: Cas, packages: PackageRefs): Promise<OwnPackages> => Object.keys(packages).length < 256
  ? { packages } : { image: await putWasiImage(cas, packages) as CasRef }

/**
 * Install `chronolog-shell.wasm`, its `wasi-proc-v3` descriptor, and the `os/<name>` reducer
 * package into `cas`. By default the descriptor names the preinstalled image (`osImageRoot`: the
 * nixpkgs conversions, Python and Clang as `/pkg/<name>`) and the host carries its job builds and
 * root (`osImage`); pass `packages` to pin a package map of your own instead (`{}` for a bare
 * image), with no image jobs.
 */
export async function installOsHost(cas: Cas, { packages, shellWasmBytes = null, maxFuel, maxMemoryBytes }: InstallOsHostOptions = {}): Promise<OsHost> {
  const useCache = packages === undefined && shellWasmBytes === null && maxFuel === undefined && maxMemoryBytes === undefined
  if (useCache) {
    const cached = installed.get(cas)
    if (cached !== undefined) return cached
  }
  const promise = (async () => {
    const root = packages === undefined ? await osImageRoot(cas) : null
    if (root !== null && shellWasmBytes === null && maxFuel === undefined && maxMemoryBytes === undefined) {
      const host = await installOsHostFromBytes(cas, { shell: root.shell, image: root.image })
      return { ...host, jobs: root.jobs, programs: root.programs, osImage: root.ref }
    }
    const bytes = shellWasmBytes ?? new Uint8Array(readFileSync(SHELL_WASM_PATH))
    const shellBuilds = await pinnedShellBuilds(installedToolBuilds(PREINSTALLED_DIR), bytes)
    const own: OwnPackages = root === null ? await ownPackages(cas, packages ?? {}) : {}
    const [host] = await Promise.all([installOsHostFromBytes(cas, {
      shellWasmBytes: bytes,
      shellBuilds,
      ...(root !== null ? { image: root.image } : own),
      maxFuel, maxMemoryBytes,
    }), storeShellBuild(cas, shellBuilds, PREINSTALLED_DIR)])
    return root !== null ? { ...host, jobs: root.jobs, programs: root.programs, osImage: root.ref }
      : { ...host, jobs: {}, programs: Object.keys(packages ?? {}), ...(own.image !== undefined ? { packagesImage: own.image } : {}) }
  })()
  if (useCache) installed.set(cas, promise)
  return promise
}

/** The images that a host's descriptor names, as the binding declares them for other devices. */
const namedImages = ({ osImage, packagesImage }: Pick<OsHost, 'osImage' | 'packagesImage'>) =>
  ({ ...(osImage !== undefined ? { osImage } : {}), ...(packagesImage !== undefined ? { packagesImage } : {}) })

/** jobs over the image's; null removes one */
export type JobChanges = Record<string, CasRef | JobSpec | null>
export type CreateOsOptions = import('./os-browser.ts').CreateOsSettings & { packages?: PackageRefs, shellWasmBytes?: Uint8Array | null, image?: CasRef | null,
   jobs?: JobChanges, procs?: string, alsoBind?: import('./os-browser.ts').AlsoBind | null }
/**
 * Bind an instant, zero-boot Wasm OS topic `os/<name>` into `domain` alongside `drive` (`vfs`).
 * Its terminal programs are the image's job builds plus `jobs` (`{ command: descriptorRef |
 * { descriptor, argv?, maxFuel? } }`; null removes one). Bind the process tree `procs` with
 * `jobDescriptors(...)` among its descriptors so it may run them. `maxFuel` and `maxMemoryBytes`
 * are the OS's caps; each package's own limits (`tool.limits`) apply within them. The binding names
 * its image root (`config.osImage`), so a host that shares the root stores none of it for the page.
 *
 * `image` (an OS image root ref, `osImageRoot`) creates the OS from that root alone: the device
 * reads the root node from the log's host or a peer and needs neither the image package nor its
 * bytes (`createOsFromImage`). It excludes `packages` and `shellWasmBytes`.
 *
 * `alsoBind(config)` names topics (`bindTopic` parameters) to bind in the same authority fact as
 * the OS, given its binding's config: a process tree whose descriptors are `jobDescriptors(config)`.
 * The callback may return a promise for the parameters.
 */
export async function createOs(app: OsBindApp, {
  name,
  domain,
  drive = 'vfs',
  owners = null,
  claimedAccounts = false,
  anonymousNames = 'generated',
  drivePolicy,
  packages,
  shellWasmBytes = null,
  image = null,
  maxFuel, maxMemoryBytes,
  sudoTopic = null, installs,
  jobs = {},
  procs = 'procs',
  alsoBind = null,
}: CreateOsOptions = ({} as CreateOsOptions)) {
  const topic = osTopic(name)
  const resolvedDomain = resolveTopicDomain(app, topic, domain)
  if (image !== null) {
    if (packages !== undefined || shellWasmBytes !== null) throw new Error('OS_IMAGE_OPTIONS_CONFLICT')
    return createOsFromImage(app, { name, image, domain: resolvedDomain, drive, owners, claimedAccounts, anonymousNames, drivePolicy,
      maxFuel, maxMemoryBytes, sudoTopic, installs, jobs, procs, alsoBind,
      imageDigest: osImageDigest({ image, maxFuel, maxMemoryBytes, jobs }) })
  }
  const host = await installOsHost(app.cas, { packages, shellWasmBytes, maxFuel, maxMemoryBytes })
  const allJobs = (Object.fromEntries(Object.entries({ ...host.jobs, ...jobs }).filter(([, job]) => job !== null)) as JobMap)
  const config = osTopicConfig(host.descriptor, { owners, claimedAccounts, anonymousNames, maxFuel, sudoTopic, installs, jobs: allJobs, programs: host.programs, procs })
  const digest = osImageDigest({ packages, shellWasmBytes, maxFuel, maxMemoryBytes, jobs })
  return bindInstalledOs(app, { ...host, topic, drive, domain: resolvedDomain, drivePolicy, alsoBind,
    config: { ...config, ...namedImages(host), image: digest } })
}

// The parts of an OS binding that come from its image (the reducer, its descriptors, the job
// builds, the names of its programs and the image root, `osImage`); every other config key is a setting of the log (owners,
// accounts, anonymous names, sudo, who installs, process tree, fuel ceiling) that an upgrade keeps.
const IMAGE_KEYS = Object.freeze(['derive', 'programs', 'jobs', 'image', 'osImage', 'packagesImage', 'results'])

const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
// The OS sources that turn an image into packages, descriptors and a reducer (a reducer's as stored,
// so a comment in it changes no digest).
const IMAGE_SOURCES = Object.freeze([
  'os.mjs', 'os-browser.mjs', 'os-topic.mjs', 'accounts.mjs', 'preinstalled.mjs',
  'clang-image.mjs', 'rust-image.mjs', 'node-image.mjs', 'jobs.mjs', 'nix-catalogue.mjs', 'wasi-package.mjs',
  'cpython.mjs', 'starter-packages.mjs', 'effect-jobs.mjs', 'start-files.generated.mjs',
  'chronolog.py', 'chronolog_ipython.py', 'chronolog_kernel.py', 'chronolog_pip.py',
  'sitecustomize.py', 'chronolog_pytest.py', 'chronolog_hot.py', 'chronolog_jit.py', 'chronolog_kernels.py', 'chronolog_adapt.py',
])
let kernelVersion: string | undefined
const chronologVersion = () => kernelVersion ??= JSON.parse(readFileSync(resolve(dirname(fileURLToPath(
  import.meta.resolve('@chronolog/peer-session/kernel'))), 'package.json'), 'utf8')).version

// The image's indexes as they are on disk. Each names its files by SHA-256 (a job build by its
// sidecar's moduleHash), so they stand for the bytes without reading them.
function imageIndexes() {
  // The job builds' sidecars below are fetched files: a digest of a partly fetched image would differ.
  requireImageFiles(PREINSTALLED_DIR)
  const read = (name: string) => {
    const path = resolve(PREINSTALLED_DIR, name)
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
  }
  const jobs = read('jobs.json')
  const builds = (Object.values(jobs?.programs ?? {}) as { file?: unknown }[]).map(entry => entry?.file).filter((file): file is string => typeof file === 'string')
  const buildManifests = Object.fromEntries([...new Set(builds)].sort().map(file => [file, read(file.replace(/\.wasm$/u, '.json'))]))
  for (const { program } of TOOL_JOBS) {
    const files = toolJobFiles(program)
    if (files === null) continue
    const manifest = JSON.parse(readFileSync(files.json, 'utf8'))
    buildManifests[`${program}.continuation.wasm`] = { moduleHash: manifest.moduleHash ?? null, sourceHash: manifest.sourceHash ?? null }
  }
  return {
    preinstalled: read('preinstalled.json'), python: read('python.json'), clang: installedClangIndex(PREINSTALLED_DIR), rust: installedRustIndex(PREINSTALLED_DIR), node: installedNodeIndex(PREINSTALLED_DIR), jobs,
    toolBuilds: read('tool-builds.json'),
    builds: buildManifests,
    nixCatalogue: shippedNixCatalogue().root,
  }
}

export type OsImageDigestOptions = InstallOsHostOptions & { image?: CasRef | null, jobs?: JobChanges }
/**
 * The `image` digest (`{ query: 'image' }` on `os/<name>`) of an OS that `createOs` or `upgradeOs`
 * binds with these options: the SHA-256 of what decides its packages, descriptors and reducer (the
 * image's indexes, the shell, the OS sources, the Chronolog version and the options). It reads the
 * indexes and hashes the 1 MB shell, never the image's files, so a page ships it and an owner's
 * device checks it on every open. Equal options on equal files give equal digests everywhere. With
 * `image` (an OS image root ref) the root stands for the image, the shell and the indexes.
 */
const sourcePath = (file: string) => resolve(import.meta.dirname, file.endsWith('.mjs') ? file.slice(0, -4) + SELF_EXT : file)

export function osImageDigest({ packages, shellWasmBytes = null, image = null, maxFuel, maxMemoryBytes, jobs = {} }: OsImageDigestOptions = {}) {
  return sha256(canonicalJson({
    format: 'chronolog-os-image/v1',
    chronolog: chronologVersion(),
    sources: Object.fromEntries(IMAGE_SOURCES.map(file => [file, sha256(REDUCERS[(file as keyof typeof REDUCERS)] ?? readFileSync(sourcePath(file)))])),
    shell: image !== null ? null : sha256(shellWasmBytes ?? readFileSync(SHELL_WASM_PATH)),
    ...(image !== null ? { root: image } : {}),
    image: packages === undefined && image === null ? imageIndexes() : null,
    packages: packages ?? null,
    jobs,
    maxFuel: maxFuel ?? null, maxMemoryBytes: maxMemoryBytes ?? null,
  }))
}

export type UpgradeOsOptions = Omit<OsImageDigestOptions, 'maxFuel'> & { name: string, domain?: string }
/**
 * Bring a bound `os/<name>` to the image this build ships: the same options as `createOs` give the
 * OS reducer, descriptors, job builds and program limits, and the topic is bound again with them in
 * one authority fact. The topic keeps its state (accounts, installed packages, results) and its
 * settings (owners, anonymous names, sudo, process tree, fuel ceiling). Binding needs the log's
 * `bind` right (publisher or administrator): anyone else's upgrade is refused by the authority.
 *
 * Runs already settled keep their results; runs after the fact use the new binding. The process
 * tree is bound to this build's program and to the new job descriptors, and keeps the old ones, so a process
 * started before the upgrade keeps running on the descriptor it was spawned with, and a new spawn
 * uses the new job builds. Returns `{ upgraded: false }` when the binding already matches, and
 * submits nothing then.
 */
export async function upgradeOs(app: OsBindApp, {
  name,
  domain,
  packages,
  shellWasmBytes = null,
  image: root = null,
  maxMemoryBytes,
  jobs = {},
}: UpgradeOsOptions = ({} as UpgradeOsOptions)) {
  if (root !== null && (packages !== undefined || shellWasmBytes !== null)) throw new Error('OS_IMAGE_OPTIONS_CONFLICT')
  const topic = osTopic(name)
  const resolvedDomain = resolveTopicDomain(app, topic, domain)
  const bindings = () => app.session.authority?.latest().registers.bindings
  const bound = bindings()?.get(topic)
  if (!bound) throw new Error(`OS_NOT_BOUND:${topic}`)
  const boundConfig = (bound.config as OsConfig | null | undefined)
  const maxFuel = boundConfig?.maxFuel
  const image = osImageDigest({ packages, shellWasmBytes, image: root, maxFuel, maxMemoryBytes, jobs })
  const rebind = async (target: string, binding: TopicBinding, next: { module: string, imports?: Readonly<Record<string, string>>, config: unknown }) => {
    const done = await app.session.bindTopic({ domain: binding.domain ?? resolvedDomain, topic: target, module: next.module,
      exportName: binding.exportName ?? 'default', imports: next.imports, builtins: binding.builtins ?? {},
      initialState: binding.initialState ?? null, config: next.config })
    if (done.ok === false) throw new Error(`OS_UPGRADE_REFUSED:${target}:${done.code ?? 'refused'}`)
  }
  let upgraded = false
  let config: OsConfig = boundConfig ?? {}
  // Only a different image is stored and bound: the current one costs no more than its digest.
  if (boundConfig?.image !== image) {
    const host = root !== null
      ? await installOsHostFromImage(app.cas, { image: root, fetchNode: fetchNodeAlone(app), maxFuel, maxMemoryBytes })
      : await installOsHost(app.cas, { packages, shellWasmBytes, maxFuel, maxMemoryBytes })
    const allJobs = (Object.fromEntries(Object.entries({ ...host.jobs, ...jobs }).filter(([, job]) => job !== null)) as JobMap)
    const fresh = { ...osTopicConfig(host.descriptor, { jobs: allJobs, programs: host.programs, maxFuel }), ...namedImages(host) }
    config = Object.fromEntries(Object.entries({
      ...Object.fromEntries(Object.entries(boundConfig ?? {}).filter(([k]) => !IMAGE_KEYS.includes(k))),
      ...Object.fromEntries(Object.entries(fresh).filter(([k]) => IMAGE_KEYS.includes(k))),
      image,
    }).sort(([a], [b]) => a < b ? -1 : 1))
    await rebind(topic, bound, { module: host.module, imports: host.imports, config })
    upgraded = true
  }
  // The process tree may run every job build, old and new, also one bound for all of `proc-tree/*`.
  const procs = config.procs ?? 'procs'
  const procTarget = procs === PROCESS_TREE_PREFIX ? procs + '*' : procs
  const tree = bindings()?.get(procTarget)
  // Only the OS's process-tree reducer (any version) gets job builds and this build's program; an
  // unrelated program bound at that address is left as it is. The tree keeps its state: a running
  // process goes on from its checkpoint, its next step under the new program,
  // also in the trees of a `proc-tree/` family. A tree bound at its own address (`bindJobTree`) stays.
  if (tree && await isProcTreeBinding(app, tree)) {
    const treeConfig = (tree.config as { derive?: { descriptors?: readonly CasRef[] } } | null | undefined)
    const granted = Array.isArray(treeConfig?.derive?.descriptors) ? treeConfig.derive.descriptors : []
    const missing = jobDescriptors(config).filter(ref => !granted.includes(ref))
    const [{ putProcTreeProgram }, { standardProgramStanding }] = await Promise.all([import('./proc-tree.ts'), import('@chronolog/peer-session/log-service')])
    const [std, module] = await Promise.all([seedStandardModules(app.cas), putProcTreeProgram(app.cas)])
    const ref = tree.imports?.[PROC_TREE_PROGRAM]
    // A program this build does not know is a newer build's: a device with an older one leaves it.
    const newer = ref !== undefined && !['current', 'older'].includes(await standardProgramStanding(app, PROC_TREE_PROGRAM, ref))
    const moves = !newer && (tree.module !== module || ref !== std[PROC_TREE_PROGRAM])
    if (missing.length > 0 || moves) {
      await rebind(procTarget, tree, { ...(moves ? { module, imports: { ...tree.imports, ...std } } : { module: tree.module, imports: tree.imports }),
        config: { ...treeConfig, derive: { ...treeConfig?.derive, descriptors: [...granted, ...missing] } } })
      upgraded = true
    }
  }
  if (upgraded) await app.sync()
  return { upgraded, topic, image }
}

const PROC_TREE_PACKAGE = 'chronolog-os/proc-tree-topic'
const PROC_TREE_PROGRAM = 'chronolog/proc-tree'

/** Whether `binding`'s module is the OS's process-tree reducer package (`putProcTreeProgram`), of any version. */
async function isProcTreeBinding(app: OsBindApp, binding: Pick<TopicBinding, 'module'> | undefined) {
  const match = typeof binding?.module === 'string' ? /^cas:sha256-([0-9a-f]{64})$/u.exec(binding.module) : null
  if (match === null || match[1] === undefined) return false
  let node = await app.cas.get(match[1], 'public')
  if (node === null) {
    await fetchNodeAlone(app)(match[1])
    node = await app.cas.get(match[1], 'public')
  }
  try { return node !== null && decodePackageNode(node.bytes).name === PROC_TREE_PACKAGE } catch { return false }
}

/**
 * Make a tree of its own for a new root process, from the OS's current descriptor set. Whoever may write may do so. A running
 * tree keeps its reducer when the OS is upgraded. An occupied address is never taken over on a retry, and an unrelated
 * program gets no new descriptors.
 */
export async function bindJobTree(app: OsBindApp & { session: Pick<import('./shapes.ts').LogSession, 'setReducer' | 'getEngine'> }, { name, rootPid, domain }: { name: string, rootPid: string, domain?: string }) {
  const { bindProcTree } = await import('./proc-tree.ts')
  const topic = processTreeTopic(rootPid)
  const osName = osTopic(name)
  const resolvedDomain = resolveTopicDomain(app, osName, domain)
  const bindings = app.session.authority?.latest().registers.bindings, os = bindings?.get(osName)
  const config = (os?.config as OsConfig | null | undefined)
  if (!bindings || os?.domain !== resolvedDomain || config?.procs !== PROCESS_TREE_PREFIX) throw new Error('OS_TREE_ROUTE_REQUIRED')
  if (bindings.has(topic) || app.session.getEngine(resolvedDomain).ownTopic(topic) !== undefined) throw new Error('OS_TREE_ALREADY_BOUND')
  return bindProcTree(app, { domain: resolvedDomain, rootPid, descriptors: jobDescriptors(config) })
}

/** The descriptors a process tree must list to run an OS's jobs (its binding config's `jobs`). */
export function jobDescriptors(config: { jobs?: JobMap } | null | undefined) {
  return [...new Set(Object.values(config?.jobs ?? {}).map(job => typeof job === 'string' ? job : job?.descriptor)
    .filter(ref => typeof ref === 'string'))].sort()
}

/** `name`: the OS whose accounts sign */
export type OsServicesOptions = Partial<import('./os-browser.ts').OsServicesFromBytesOptions> & { name?: string }
/** `upgradeOsServicesFromBytes` for the OS `name`: bring bound mail and sudo to this package's program. */
export function upgradeOsServices(app: OsBindApp, { name = 'dev', accountsTopic = osTopic(name), mail, sudo, requests }: Pick<OsServicesOptions, 'name' | 'accountsTopic' | 'mail' | 'sudo' | 'requests'> = {}) {
  return upgradeOsServicesFromBytes(app, { accountsTopic, mail, sudo, requests })
}

/** Bind the signed mail ledger and sudo vote. */
export function bindOsServices(app: OsBindApp, { name = 'dev', accountsTopic = osTopic(name), ...options }: OsServicesOptions & { domain?: string } = {}) {
  return bindOsServicesFromBytes(app, { ...options, accountsTopic })
}

/** Prepare mail and sudo bindings to provide through `createOs({ alsoBind })`. */
export function prepareOsServiceBindings(app: Pick<OsBindApp, 'cas' | 'session'>, { name = 'dev', accountsTopic = osTopic(name), ...options }: OsServicesOptions & { domain?: string, pendingAccounts?: boolean } = {}) {
  return prepareOsServiceBindingsFromBytes(app, { ...options, accountsTopic })
}

export interface InstallOsPackageOptions {
  name: string // the OS's
  pkgName: string
  operationId?: string
  wasmBytes?: Uint8Array | null // the program, or `ref`
  ref?: CasRef | null
  description?: string | null
  schema?: JsonObject | null
  domain?: string
}
/**
 * Hot-install a raw `.wasm` binary (or `chronolog-pkg/v1` ref) as `/pkg/<pkgName>` on `os/<name>`.
 * Zero reboots, zero topic rebinds, immediately available across all replicas.
 */
export async function installOsPackage(app: OsApp & Pick<Session, 'cas' | 'sync'>, {
  name,
  pkgName,
  operationId,
  wasmBytes = null,
  ref = null,
  description = null,
  schema = null,
  domain,
}: InstallOsPackageOptions = ({} as InstallOsPackageOptions)) {
  const topic = osTopic(name)
  const resolvedDomain = resolveTopicDomain(app, topic, domain)
  let pkgRef = ref
  if (pkgRef === null) {
    if (!(wasmBytes instanceof Uint8Array)) throw new Error('OS_PACKAGE_BYTES_OR_REF_REQUIRED')
    const { hash } = await putBlobDag(app.cas, wasmBytes, 'public')
    pkgRef = casRef(hash)
  }
  const hash = pkgRef.slice('cas:sha256-'.length)
  const op = await submitOperation(app, {
    domain: resolvedDomain, operationId,
    updates: [{
      topic,
      command: 'installPackage',
      input: {
        name: pkgName,
        ref: pkgRef,
        ...(description !== null ? { description } : {}),
        ...(schema !== null ? { schema } : {}),
      },
    }],
    content: [hash],
  })
  const done = await observeOperation(op)
  if (done.outcome !== 'accepted') throw new Error(`OS_INSTALL_PACKAGE_REFUSED:${done.rejectionCode ?? 'refused'}`)
  await observeOperation(op, 'sync', () => app.sync())
  return { name: pkgName, ref: pkgRef }
}

/** One run's record, or null once the OS no longer keeps it. */
export async function osResult(app: OsApp, { name, operationId }: { name: string, operationId: string }): Promise<KeptRun | null> {
  return (await app.query(osTopic(name), { query: 'result', operationId }) as KeptRun | null)
}

/** Query the unified `chronolog-tool/v1` contract descriptor for `os/<name>`. */
export async function describeOs(app: OsApp, { name }: { name: string }): Promise<OsDescription> {
  return (await app.query(osTopic(name), { query: 'describe' }) as OsDescription)
}

/**
 * One-call Node bootstrap for an agentic P2P coding sandbox: ensures the default OS (`os/<name>`)
 * is created and bound if not already present, optionally converges an environment preset (such as
 * `'coding'` or `'data-science'`), and returns an opened `openSandbox()` handle. The options it
 * does not read itself go to `createOs`.
 */
export async function createSandbox(app: OsBindApp & OsApp, {
  name = 'dev',
  domain,
  drive = 'vfs',
  procs = 'procs',
  preset = null,
  envOptions = {},
  latency = false,
  caughtUp = true,
  ...osOptions
}: Omit<CreateOsOptions, 'name'> & { name?: string, preset?: string | import('./env.ts').EnvManifest | null,
   envOptions?: Omit<Partial<Parameters<typeof applyEnv>[1]>, 'lock' | 'manifest'>, latency?: boolean, caughtUp?: boolean } = {}) {
  const topic = osTopic(name)
  const resolvedDomain = resolveTopicDomain(app, topic, domain)
  const bindings = app?.session?.authority?.latest?.()?.registers?.bindings
  const bound = bindings instanceof Map ? bindings.has(topic) : false
  if (!bound) {
    await createOs(app, { name, domain: resolvedDomain, drive, procs, ...osOptions })
  }
  if (preset !== null && preset !== undefined) {
    const manifest = typeof preset === 'string' ? (ENV_PRESETS as Record<string, import('./env.ts').EnvManifest | undefined>)[preset] : preset
    if (!manifest) {
      throw Object.assign(new Error(`Unknown sandbox preset: ${typeof preset === 'string' ? preset : JSON.stringify(preset)}`), { code: 'SANDBOX_UNKNOWN_PRESET' })
    }
    await applyEnv(app, { manifest, osName: name, domain: resolvedDomain, ...envOptions })
  }
  return openSandbox(app, { name, domain: resolvedDomain, drive, caughtUp, latency })
}

const PREVIEW_MIME: Readonly<Record<string, string>> = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
})

/**
 * Start a live localhost HTTP preview server backed directly by the guest OS `/mnt` VFS.
 * Every file edit inside the sandbox is immediately served over `http://127.0.0.1:<port>/`
 * with zero host-side file copying.
 *
 * Pass `handler: { path: '/mnt/app/api.mjs', runtime: 'node' | 'python3', apiPrefix: '/api' }`
 * to also execute dynamic API routes deterministically inside the guest WASI runtime (zero TCP
 * sockets required inside WASI).
 * `fallback`: it also answers a path with no file
 */
export type PreviewHandler = { path: string, runtime?: string, apiPrefix?: string, fallback?: boolean }
export async function serveOsPreview(app: OsApp, {
  name = 'dev',
  drive = 'vfs',
  dir = '/mnt',
  host = '127.0.0.1',
  port = 0,
  handler = null,
}: { name?: string, drive?: string, dir?: string, host?: string, port?: number, handler?: PreviewHandler | null } = {}) {
  const { createServer } = await import('node:http')
  const { readDriveFile } = await import('./drive-read.ts')
  const baseDir = String(dir).replace(/^\/mnt\/?/u, '/').replace(/\/+$/u, '') || '/'
  const apiPrefix = handler?.apiPrefix ?? '/api'
  const readReqBody = (req: import('node:http').IncomingMessage): Promise<string> => new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > 2 * 1024 * 1024) { rejectBody(new Error('PREVIEW_BODY_TOO_LARGE')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    req.on('error', rejectBody)
  })
  const invokeDynamicHandler = async (handler: PreviewHandler, req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, rawUrl: string) => {
    const body = await readReqBody(req)
    const payload = JSON.stringify({ method: req.method || 'GET', url: rawUrl, headers: req.headers || {}, body })
    const runtime = handler.runtime === 'python3' ? 'python3' : 'node'
    const entry = String(handler.path)
    const argv = runtime === 'python3'
      ? ['python3', '-c', `import importlib.util, json, os, sys; s = importlib.util.spec_from_file_location('_h', sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m); req = json.loads(os.environ['cl_preview_req']); print(json.dumps(m.handle(req)))`, entry]
      : ['node', '-e', `import(${JSON.stringify(entry)}).then(async m => { const fn = m.default || m.handle || m.fetch; const req = JSON.parse(process.env.cl_preview_req); const out = await fn(req); console.log(JSON.stringify(out)); })`]
    const run = await runOnOs(app, { name, argv, env: { cl_preview_req: payload }, ephemeral: 'always' })
    if (run.result?.exitCode !== 0) {
      res.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ error: 'PREVIEW_HANDLER_FAILED', stderr: run.result?.stderr ?? run.code ?? '' }))
      return
    }
    const line = (run.result.stdout || '').trim().split('\n').at(-1) || '{}'
    const reply = JSON.parse(line)
    const status = Number.isInteger(reply.status) ? reply.status : 200
    const hdrs = { 'content-type': 'application/json', 'cache-control': 'no-store', ...(reply.headers ?? {}) }
    const outBody = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? '')
    res.writeHead(status, hdrs)
    res.end(outBody)
  }
  const server = createServer(async (req, res) => {
    try {
      const fullUrl = req.url || '/'
      const rawUrl = fullUrl.split('?', 1)[0] ?? '/'
      const decoded = decodeURIComponent(rawUrl)
      if (decoded.includes('\0') || decoded.split('/').includes('..')) {
        res.writeHead(400, { 'content-type': 'text/plain' }); res.end('Bad Request'); return
      }
      if (handler?.path && (decoded === apiPrefix || decoded.startsWith(apiPrefix + '/'))) {
        await invokeDynamicHandler(handler, req, res, fullUrl)
        return
      }
      const rel = decoded === '/' ? '/index.html' : (decoded.endsWith('/') ? decoded + 'index.html' : decoded)
      const vfsPath = (baseDir === '/' ? '' : baseDir) + rel
      const bytes = await readDriveFile(app, (topic, q) => app.query(topic, q), drive, vfsPath)
      if (!bytes) {
        if (handler?.path && handler.fallback === true) {
          await invokeDynamicHandler(handler, req, res, fullUrl)
          return
        }
        res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not Found'); return
      }
      const ext = vfsPath.slice(vfsPath.lastIndexOf('.')).toLowerCase()
      res.writeHead(200, { 'content-type': PREVIEW_MIME[ext] ?? 'application/octet-stream', 'cache-control': 'no-store' })
      res.end(Buffer.from(bytes))
    } catch {
      if (!res.headersSent) {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('Not Found')
      }
    }
  })
  await new Promise((resolveListen: (value?: undefined) => void, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => resolveListen())
  })
  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  return {
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    close: () => new Promise((done: (value?: undefined) => void) => { server.close(() => done()); server.closeAllConnections?.() }),
  }
}
