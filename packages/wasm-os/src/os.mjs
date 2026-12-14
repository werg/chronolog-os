//! Node host API for the Chronolog-native Wasm OS (`os/<name>`).
//!
//!   const os = await createOs(app, { name: 'dev' })
//!   const r = await runOnOs(app, { name: 'dev', cmd: 'echo hello > /mnt/hi.txt && cat /mnt/hi.txt' })
//!
//! The OS is a reducer that runs WASI commands against the shared drive: no Linux boot and no RAM
//! checkpoints. People, browsers and scripts use the same `chronolog-tool/v1` contract.
//!
//! Pure browser/runtime helpers (`osTopic`, `osTopicState`, `osTopicConfig`, `isOsRunModifying`,
//! `runOnOs`, `installOsHostFromBytes`) live in `./os-browser.mjs` so Node and browser builds
//! share a single implementation.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { imagePackages, pythonImagePackages } from './preinstalled.mjs'
import { clangImageLimits, clangImagePackages } from './clang-image.mjs'
import { imageJobs } from './jobs.mjs'
import {
  base64ToBytes,
  base64ToUtf8,
  bindOsServicesFromBytes,
  bindOsVfs,
  claimOsAccount,
  createOsFromBytes,
  installOsHostFromBytes,
  isOsRunModifying,
  osTopic,
  osTopicConfig,
  osTopicState,
  osVfsPolicy,
  runOnOs,
  upgradeOsServicesFromBytes,
  bindInstalledOs,
  OS_SETTLEMENT_WINDOW_MS,
  OWNER_SETTLEMENT,
  osSettlement,
  submitAuthorTime,
} from './os-browser.mjs'

export {
  OS_SETTLEMENT_WINDOW_MS,
  OWNER_SETTLEMENT,
  osSettlement,
  submitAuthorTime,
  base64ToBytes,
  base64ToUtf8,
  bindOsServicesFromBytes,
  bindOsVfs,
  claimOsAccount,
  createOsFromBytes,
  installOsHostFromBytes,
  isOsRunModifying,
  osTopic,
  osTopicConfig,
  osTopicState,
  osVfsPolicy,
  runOnOs,
  upgradeOsServicesFromBytes,
}

export { createDefaultJetRegistry } from './jets.mjs'
export { captureWarmWasiSnapshot, compileWarmWasiModule, instantiateWarmWasiSnapshot, runWarmWasiSnapshot } from './wizer-snapshot.mjs'
export { imagePackages, PREINSTALLED_FORMAT, PYTHON_IMAGE_FORMAT, pythonImagePackages } from './preinstalled.mjs'
export { execOnOs, foregroundArgv, imageJobs, JOBS_FORMAT, putJobProgram } from './jobs.mjs'

export const SHELL_WASM_PATH = resolve(import.meta.dirname, '..', 'artifacts', 'chronolog-shell.wasm')
const OS_TOPIC_PATH = resolve(import.meta.dirname, 'os-topic.mjs')
const ACCOUNTS_PATH = resolve(import.meta.dirname, 'accounts.mjs')

const installed = new WeakMap()

/**
 * The image's directory: the installed `@chronolog/wasm-os-nixpkgs` package, or in a checkout
 * packages/nix-autoport (the same files before packing).
 */
function imageDir() {
  try {
    return dirname(fileURLToPath(import.meta.resolve('@chronolog/wasm-os-nixpkgs/preinstalled.json')))
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    return resolve(import.meta.dirname, '../../nix-autoport')
  }
}
export const PREINSTALLED_DIR = imageDir()
const imageCache = new WeakMap()
const cached = (cas, key, load) => {
  let perCas = imageCache.get(cas)
  if (!perCas) imageCache.set(cas, perCas = new Map())
  if (!perCas.has(key)) perCas.set(key, load())
  return perCas.get(key)
}
/**
 * The preinstalled nixpkgs commands (preinstalled.json of `@chronolog/wasm-os-nixpkgs`), the
 * image's Python (python.json) and its C/C++ toolchain (clang.json), stored in `cas`, as
 * `{ command: pkgRef }`. An OS without its image is an error: install the companion package or
 * pass `packages`.
 */
export function preinstalledPackages(cas, { exceptions } = {}) {
  return cached(cas, exceptions === 'wasm-eh-v1' ? 'eh' : 'base', async () => {
    const indexPath = resolve(PREINSTALLED_DIR, 'preinstalled.json')
    if (!existsSync(indexPath)) throw new Error('PREINSTALLED_IMAGE_MISSING: npm install @chronolog/wasm-os-nixpkgs')
    const readFile = async path => new Uint8Array(readFileSync(resolve(PREINSTALLED_DIR, 'artifacts', path)))
    const commands = await imagePackages(cas, { index: JSON.parse(readFileSync(indexPath, 'utf8')), exceptions, readFile })
    const pythonPath = resolve(PREINSTALLED_DIR, 'python.json')
    const clangPath = resolve(PREINSTALLED_DIR, 'clang.json')
    return {
      ...existsSync(clangPath) ? await clangImagePackages(cas, { index: JSON.parse(readFileSync(clangPath, 'utf8')), readFile }) : {},
      ...existsSync(pythonPath) ? await pythonImagePackages(cas, { index: JSON.parse(readFileSync(pythonPath, 'utf8')), exceptions, readFile }) : {},
      ...commands,
    }
  })
}

/**
 * The image's commands that need more memory or fuel than an ordinary one, from their manifests,
 * as `{ command: { maxFuel, maxMemoryBytes } }`: the C/C++ toolchain (clang.json).
 */
export function preinstalledLimits() {
  const clangPath = resolve(PREINSTALLED_DIR, 'clang.json')
  return existsSync(clangPath) ? clangImageLimits(JSON.parse(readFileSync(clangPath, 'utf8'))) : {}
}

/**
 * The job builds of the image's terminal programs (jobs.json, `scripts/build-job-programs.mjs`),
 * stored in `cas`, as `{ command: descriptorRef }`. Each descriptor mounts the same image packages
 * as the OS's one-shot runs. Empty until they are built.
 */
export function preinstalledJobs(cas, { exceptions } = {}) {
  return cached(cas, exceptions === 'wasm-eh-v1' ? 'jobs-eh' : 'jobs', async () => {
    const indexPath = resolve(PREINSTALLED_DIR, 'jobs.json')
    if (!existsSync(indexPath)) return {}
    return imageJobs(cas, { index: JSON.parse(readFileSync(indexPath, 'utf8')), packages: await preinstalledPackages(cas, { exceptions }),
      readFile: async path => new Uint8Array(readFileSync(resolve(PREINSTALLED_DIR, path))) })
  })
}

/**
 * Install `chronolog-shell.wasm`, its `wasi-proc-v3` descriptor, and the `os/<name>` reducer
 * package into `cas`. The descriptor pins the image's static `/pkg/<name>` packages: by default the
 * preinstalled nixpkgs conversions (`preinstalledPackages`); pass `packages` to choose them (`{}`
 * for a bare image).
 */
export async function installOsHost(cas, { packages, shellWasmBytes = null, exceptions, maxFuel, maxMemoryBytes, programLimits } = {}) {
  const useCache = packages === undefined && shellWasmBytes === null && exceptions === undefined && maxFuel === undefined &&
    maxMemoryBytes === undefined && programLimits === undefined
  // A caller's own package map gets no image jobs (pass `jobs` to createOs).
  const jobs = packages === undefined ? preinstalledJobs(cas, { exceptions }) : Promise.resolve({})
  if (useCache) {
    const cached = installed.get(cas)
    if (cached !== undefined) return cached
  }
  const promise = (async () => installOsHostFromBytes(cas, {
    shellWasmBytes: shellWasmBytes ?? new Uint8Array(readFileSync(SHELL_WASM_PATH)),
    osTopicSource: readFileSync(OS_TOPIC_PATH, 'utf8'),
    accountsSource: readFileSync(ACCOUNTS_PATH, 'utf8'),
    packages: packages === undefined ? await preinstalledPackages(cas, { exceptions }) : packages,
    // A caller's own package map has only the limits it passes.
    programLimits: programLimits ?? (packages === undefined ? preinstalledLimits() : {}),
    exceptions, maxFuel, maxMemoryBytes,
  }).then(async host => ({ ...host, jobs: await jobs })))()
  if (useCache) installed.set(cas, promise)
  return promise
}

/**
 * Bind an instant, zero-boot Wasm OS topic `os/<name>` into `domain` alongside `drive` (`vfs`).
 * Its terminal programs are the image's job builds plus `jobs` (`{ command: descriptorRef |
 * { descriptor, argv?, maxFuel? } }`; null removes one). Bind the process tree `procs` with
 * `jobDescriptors(...)` among its descriptors so it may run them. `programLimits` (`{ command:
 * { maxFuel, maxMemoryBytes } }`; by default the image's, `preinstalledLimits()`) raises the limits of
 * a run that names one of those commands, above the OS's `maxFuel` and `maxMemoryBytes`.
 */
export async function createOs(app, {
  name,
  domain = 'os',
  drive = 'vfs',
  owners = null,
  claimedAccounts = false,
  anonymousNames = 'generated',
  drivePolicy,
  packages,
  shellWasmBytes = null,
  exceptions,
  maxFuel, maxMemoryBytes, programLimits,
  sudoTopic = null,
  jobs = {},
  procs = 'procs',
} = {}) {
  const topic = osTopic(name)
  const host = await installOsHost(app.cas, { packages, shellWasmBytes, exceptions, maxFuel, maxMemoryBytes, programLimits })
  const allJobs = Object.fromEntries(Object.entries({ ...host.jobs, ...jobs }).filter(([, job]) => job !== null))
  const config = osTopicConfig(host.descriptor, { programs: host.programs, owners, claimedAccounts, anonymousNames, maxFuel, sudoTopic, jobs: allJobs, procs })
  const image = osImageDigest({ packages, shellWasmBytes, exceptions, maxFuel, maxMemoryBytes, programLimits, jobs })
  return bindInstalledOs(app, { ...host, topic, drive, domain, drivePolicy, config: { ...config, image } })
}

// The parts of an OS binding that come from its image (the reducer, its descriptors, the job builds
// and the programs' limits); every other config key is a setting of the log (owners, accounts,
// anonymous names, sudo, process tree, fuel ceiling) that an upgrade keeps.
const IMAGE_KEYS = Object.freeze(['derive', 'programs', 'jobs', 'image'])
const canonical = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
// The OS sources that turn an image into packages, descriptors and a reducer.
const IMAGE_SOURCES = Object.freeze(['os.mjs', 'os-browser.mjs', 'os-topic.mjs', 'accounts.mjs', 'preinstalled.mjs',
  'clang-image.mjs', 'jobs.mjs', 'wasi-package.mjs'])
let kernelVersion
const chronologVersion = () => kernelVersion ??= JSON.parse(readFileSync(resolve(dirname(fileURLToPath(
  import.meta.resolve('@chronolog/peer-session/kernel'))), 'package.json'), 'utf8')).version

// The image's indexes as they are on disk. Each names its files by SHA-256 (a job build by its
// sidecar's moduleHash), so they stand for the bytes without reading them.
function imageIndexes() {
  const read = name => {
    const path = resolve(PREINSTALLED_DIR, name)
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
  }
  const jobs = read('jobs.json')
  const builds = Object.values(jobs?.programs ?? {}).map(entry => entry?.file).filter(file => typeof file === 'string')
  return {
    preinstalled: read('preinstalled.json'), python: read('python.json'), clang: read('clang.json'), jobs,
    builds: Object.fromEntries([...new Set(builds)].sort().map(file => [file, read(file.replace(/\.wasm$/u, '.json'))])),
  }
}

/**
 * The `image` digest (`{ query: 'image' }` on `os/<name>`) of an OS that `createOs` or `upgradeOs`
 * binds with these options: the SHA-256 of what decides its packages, descriptors and reducer (the
 * image's indexes, the shell, the OS sources, the Chronolog version and the options). It reads the
 * indexes and hashes the 1 MB shell, never the image's files, so a page ships it and an owner's
 * device checks it on every open. Equal options on equal files give equal digests everywhere.
 */
export function osImageDigest({ packages, shellWasmBytes = null, exceptions, maxFuel, maxMemoryBytes, programLimits, jobs = {} } = {}) {
  return sha256(canonical({
    format: 'chronolog-os-image/v1',
    chronolog: chronologVersion(),
    sources: Object.fromEntries(IMAGE_SOURCES.map(file => [file, sha256(readFileSync(resolve(import.meta.dirname, file)))])),
    shell: sha256(shellWasmBytes ?? readFileSync(SHELL_WASM_PATH)),
    image: packages === undefined ? imageIndexes() : null,
    packages: packages ?? null,
    programLimits: programLimits ?? (packages === undefined ? preinstalledLimits() : {}),
    jobs,
    exceptions: exceptions ?? null, maxFuel: maxFuel ?? null, maxMemoryBytes: maxMemoryBytes ?? null,
  }))
}

/**
 * Bring a bound `os/<name>` to the image this build ships: the same options as `createOs` give the
 * OS reducer, descriptors, job builds and program limits, and the topic is bound again with them in
 * one authority fact. The topic keeps its state (accounts, installed packages, results) and its
 * settings (owners, anonymous names, sudo, process tree, fuel ceiling). Binding needs the log's
 * `bind` right (publisher or administrator): anyone else's upgrade is refused by the authority.
 *
 * Runs already settled keep their results; runs after the fact use the new binding. The process
 * tree's binding is extended with the new job descriptors and keeps the old ones, so a process
 * started before the upgrade keeps running on the descriptor it was spawned with, and a new spawn
 * uses the new job builds. Returns `{ upgraded: false }` when the binding already matches, and
 * submits nothing then.
 */
export async function upgradeOs(app, {
  name,
  domain = 'os',
  packages,
  shellWasmBytes = null,
  exceptions,
  maxMemoryBytes, programLimits,
  jobs = {},
} = {}) {
  const topic = osTopic(name)
  const bindings = () => app.session.authority?.latest().registers.bindings
  const bound = bindings()?.get(topic)
  if (!bound) throw new Error(`OS_NOT_BOUND:${topic}`)
  const maxFuel = bound.config?.maxFuel
  const image = osImageDigest({ packages, shellWasmBytes, exceptions, maxFuel, maxMemoryBytes, programLimits, jobs })
  const rebind = async (target, binding, next) => {
    const done = await app.session.bindTopic({ domain: binding.domain ?? domain, topic: target, module: next.module,
      exportName: binding.exportName ?? 'default', imports: next.imports, builtins: binding.builtins ?? {},
      initialState: binding.initialState ?? null, config: next.config })
    if (!done.ok) throw new Error(`OS_UPGRADE_REFUSED:${target}:${done.code ?? 'refused'}`)
  }
  let upgraded = false
  let config = bound.config ?? {}
  // Only a different image is stored and bound: the current one costs no more than its digest.
  if (bound.config?.image !== image) {
    const host = await installOsHost(app.cas, { packages, shellWasmBytes, exceptions, maxFuel, maxMemoryBytes, programLimits })
    const allJobs = Object.fromEntries(Object.entries({ ...host.jobs, ...jobs }).filter(([, job]) => job !== null))
    const fresh = osTopicConfig(host.descriptor, { programs: host.programs, jobs: allJobs, maxFuel })
    config = Object.fromEntries(Object.entries({
      ...Object.fromEntries(Object.entries(bound.config ?? {}).filter(([k]) => !IMAGE_KEYS.includes(k))),
      ...Object.fromEntries(Object.entries(fresh).filter(([k]) => IMAGE_KEYS.includes(k))),
      image,
    }).sort(([a], [b]) => a < b ? -1 : 1))
    await rebind(topic, bound, { module: host.module, imports: host.imports, config })
    upgraded = true
  }
  // The process tree may run every job build, old and new.
  const procs = config.procs ?? 'procs'
  const tree = bindings()?.get(procs)
  if (tree) {
    const granted = Array.isArray(tree.config?.derive?.descriptors) ? tree.config.derive.descriptors : []
    const missing = jobDescriptors(config).filter(ref => !granted.includes(ref))
    if (missing.length > 0) {
      await rebind(procs, tree, { module: tree.module, imports: tree.imports,
        config: { ...tree.config, derive: { ...tree.config?.derive, descriptors: [...granted, ...missing] } } })
      upgraded = true
    }
  }
  if (upgraded) await app.sync()
  return { upgraded, topic, image }
}

/** The descriptors a process tree must list to run an OS's jobs (its binding config's `jobs`). */
export function jobDescriptors(config) {
  return [...new Set(Object.values(config?.jobs ?? {}).map(job => typeof job === 'string' ? job : job?.descriptor)
    .filter(ref => typeof ref === 'string'))].sort()
}

/** `upgradeOsServicesFromBytes` with the installed reducer sources: bring bound mail and sudo to them and to these rules. */
export function upgradeOsServices(app, { name = 'dev', accountsTopic = osTopic(name), ...options } = {}) {
  return upgradeOsServicesFromBytes(app, { ...options, accountsTopic,
    servicesSource: readFileSync(new URL('./os-services-topic.mjs', import.meta.url), 'utf8'),
    accountsSource: readFileSync(ACCOUNTS_PATH, 'utf8'),
    stagedTopicSource: readFileSync(new URL('./staged-topic.mjs', import.meta.url), 'utf8'),
  })
}

/** Bind the signed mail ledger and sudo vote using the installed reducer sources. */
export function bindOsServices(app, { name = 'dev', accountsTopic = osTopic(name), ...options } = {}) {
  return bindOsServicesFromBytes(app, { ...options, accountsTopic,
    servicesSource: readFileSync(new URL('./os-services-topic.mjs', import.meta.url), 'utf8'),
    accountsSource: readFileSync(ACCOUNTS_PATH, 'utf8'),
    stagedTopicSource: readFileSync(new URL('./staged-topic.mjs', import.meta.url), 'utf8'),
  })
}

/**
 * Hot-install a raw `.wasm` binary (or `chronolog-pkg/v1` ref) as `/pkg/<pkgName>` on `os/<name>`.
 * Zero reboots, zero topic rebinds, immediately available across all replicas.
 */
export async function installOsPackage(app, {
  name,
  pkgName,
  wasmBytes = null,
  ref = null,
  description = null,
  schema = null,
  domain = 'os',
} = {}) {
  const topic = osTopic(name)
  let pkgRef = ref
  if (pkgRef === null) {
    if (!(wasmBytes instanceof Uint8Array)) throw new Error('OS_PACKAGE_BYTES_OR_REF_REQUIRED')
    const { hash } = await putBlobDag(app.cas, wasmBytes, 'public')
    pkgRef = casRef(hash)
  }
  const hash = pkgRef.slice('cas:sha256-'.length)
  const op = await app.submit({
    domain,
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
  const done = await op.materialized()
  if (done.outcome !== 'accepted') throw new Error(`OS_INSTALL_PACKAGE_REFUSED:${done.rejectionCode ?? 'refused'}`)
  await app.sync()
  return { name: pkgName, ref: pkgRef }
}

export async function osResult(app, { name, operationId }) {
  return app.query(osTopic(name), { query: 'result', operationId })
}

/** Query the unified `chronolog-tool/v1` contract descriptor for `os/<name>`. */
export async function describeOs(app, { name }) {
  return app.query(osTopic(name), { query: 'describe' })
}
