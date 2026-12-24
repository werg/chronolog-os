//! Zero-config local jet auto-discovery & diagnostics for Chronolog sessions.
//!
//! Automatically detects the host ABI (`detectHostJetAbi()`), probes for locally built native
//! jets (such as the Cranelift RV64GC N-API jet `chronolog_riscv_jet.node`) and any extra
//! modules listed in `CHRONOLOG_JET_MODULES`, registers them into a `JetRegistry` with optional
//! differential audit sampling, and can install the registry as the process-wide default via
//! `setDefaultJetRegistry(...)`.
//!
//! On by default in Node: the Node host APIs (`os.mjs`, `packages/vm/src/machines.mjs`) call
//! `ensureDefaultJets()` when they load, so every session opened afterwards without a
//! `jetRegistry` runs the local native jets. Opt out with `CHRONOLOG_JETS=0`, or per session with
//! `jetRegistry: null` or `auditMode: true`.
//!
//! The WASI jet is not among them unless `CHRONOLOG_WASI_JET=1` says so: it is a second engine that
//! must give the same results, and V8 runs the OS's commands as fast (docs/JETS.md has the figures).
//! Its compiled code is cached in a private directory (`$CHRONOLOG_WASI_JET_CACHE`, else
//! `$XDG_CACHE_HOME/chronolog-os/wasi-jet`, else `~/.cache/chronolog-os/wasi-jet`).
//! The browser entry (`os-browser.mjs`) never loads this module.

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { computeBlobDagHash, detectHostJetAbi, getDefaultJetRegistry, JetRegistry, setDefaultJetRegistry } from '@chronolog/peer-session/kernel'

/** @typedef {{ mtimeMs: number, size: number, hash: string }} HashedFile */
/** @type {Map<string, HashedFile>} */
const fileHashCache = new Map()
function cachedFileSha256(/** @type {string} */ path) {
  if (!existsSync(path)) return null
  const st = statSync(path)
  const hit = fileHashCache.get(path)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.hash
  const hash = createHash('sha256').update(readFileSync(path)).digest('hex')
  fileHashCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, hash })
  return hash
}

// A descriptor names the blob DAG root. For multi-chunk programs this
// differs from both the raw file digest and any individual chunk hash.
// Hashing the starter tools takes seconds, so the roots are also kept in the private jet cache
// (`program-roots.json`, by path, size and time). A wrong root there only makes a jet stand for
// another program: the jet runs the module the descriptor names, never one chosen by its root.
/** @type {Map<string, HashedFile>} */
const programRoots = new Map()
/** @type {Map<string, HashedFile> | null} */
let persistedRoots = null
function persistedRootsFile() {
  return activeCacheDir === null ? null : join(activeCacheDir, 'program-roots.json')
}
/** @type {string | null} */
let persistedRootsDir = null
function loadPersistedRoots() {
  if (persistedRoots !== null && persistedRootsDir === activeCacheDir) return persistedRoots
  persistedRoots = new Map()
  persistedRootsDir = activeCacheDir
  try {
    const file = persistedRootsFile()
    if (file !== null && existsSync(file)) for (const [path, v] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) persistedRoots.set(path, v)
  } catch {}
  return persistedRoots
}
function savePersistedRoots() {
  try {
    const file = persistedRootsFile()
    if (file === null) return
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(loadPersistedRoots())), { mode: 0o600 })
    renameSync(tmp, file)
  } catch {}
}
async function programRoot(/** @type {string} */ path) {
  if (!existsSync(path)) return null
  const { mtimeMs, size } = statSync(path)
  const hit = programRoots.get(path) ?? loadPersistedRoots().get(path)
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size && /^[0-9a-f]{64}$/u.test(hit.hash)) return hit.hash
  // The root alone: no throwaway store holding every node of the program
  const hash = computeBlobDagHash(readFileSync(path))
  programRoots.set(path, { mtimeMs, size, hash })
  loadPersistedRoots().set(path, { mtimeMs, size, hash })
  savePersistedRoots()
  return hash
}

const WASI_JET_DIR = resolve(import.meta.dirname, '..', '..', 'wasi-jet')
const WASI_JET_MODULE = resolve(WASI_JET_DIR, 'index.mjs')
const WASI_JET_BINARY = `wasmtime-${process.platform}-${process.arch}.node`
const hasLocalWasiJet = () => existsSync(WASI_JET_MODULE) && existsSync(join(WASI_JET_DIR, WASI_JET_BINARY))
/** Whether sessions that name no registry run commands on the WASI jet. */
const wasiJetByDefault = () => !['', '0', undefined].includes(process.env.CHRONOLOG_WASI_JET)
/**
 * How many of the short WASI runs are compared with the canonical engine before they are answered:
 * one in 20 (docs/JETS.md says what that costs).
 */
export const JET_AUDIT_SAMPLE_RATE = 1 / 20
const SHELL_WASM_PATH = resolve(import.meta.dirname, '..', 'artifacts', 'chronolog-shell.wasm')

const DEFAULT_REACTOR_WASM = resolve(import.meta.dirname, '..', '..', 'riscv-core', 'reactor', 'target', 'wasm32-unknown-unknown', 'release', 'chronolog_riscv_reactor.wasm')
const DEFAULT_RISCV_JET_MOD = resolve(import.meta.dirname, '..', '..', 'riscv-core', 'ts', 'riscv-jet.mjs')
const DEFAULT_RISCV_JET_NODE = resolve(import.meta.dirname, '..', '..', 'riscv-core', 'jet', 'target', 'release', 'chronolog_riscv_jet.node')

function parseEnvJetModules(/** @type {string | undefined} */ envValue) {
  if (typeof envValue !== 'string' || !envValue.trim()) return []
  return envValue.split(',').map(s => s.trim()).filter(Boolean)
}

/**
 * The root of the shell's package (`installOsHostFromBytes`: the shell with its limits), which an
 * OS's descriptor names as its program and a session looks its jet up by; the package's one node,
 * stored in a throwaway store.
 */
async function shellPackageRoot(/** @type {string} */ wasmHash) {
  const [{ ContentAddressedStore, MemoryBytesStore }, { SHELL_LIMITS }, { putWasiToolPackage }] = await Promise.all([
    import('@chronolog/peer-session/kernel'), import('./os-browser.mjs'), import('./wasi-package.mjs')])
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  return (await putWasiToolPackage(cas, { name: 'sh', wasmRef: 'cas:sha256-' + wasmHash, limits: SHELL_LIMITS })).hash
}

async function wasiProgramRoots(shell = true, tools = true) {
  const hashes = new Set(parseEnvJetModules(process.env.CHRONOLOG_WASI_PROGRAMS))
  if (shell !== false) {
    const hash = await programRoot(SHELL_WASM_PATH)
    if (hash) {
      hashes.add(hash)
      hashes.add(await shellPackageRoot(hash))
    }
  }
  if (tools !== false) {
    const { STARTER_PACKAGES } = await import('./starter-packages.mjs')
    for (const spec of Object.values(STARTER_PACKAGES)) {
      if (!spec.wasmPath) continue
      const hash = await programRoot(spec.wasmPath)
      if (hash) hashes.add(hash)
    }
  }
  return [...hashes]
}

/** The default private directory for compiled native WASI code. */
export function defaultWasiJetCacheDir() {
  return resolve(process.env.CHRONOLOG_WASI_JET_CACHE ?? join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'chronolog-os', 'wasi-jet'))
}

/** `dir` created private, or null when it is not this user's alone (never load native code from it). */
function privateDir(/** @type {string} */ dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // Never deserialize native code from a shared, foreign-owned or symlinked cache.
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || (process.geteuid && (stat.uid !== process.geteuid() || (stat.mode & 0o077) !== 0))) return null
    return dir
  } catch {
    return null
  }
}

/** The private directory the WASI engine caches compiled code in (`initWasiJetEngine`), or null. */
/** @type {string | null} */
let activeCacheDir = null

/** Initialize the addon's one engine per process with its persistent cache in `dir`, without leaking the setting. */
/** @param {{ persistentCacheHits(): unknown }} native the `@chronolog/wasi-jet` addon @param {string} dir */
function initWasiJetEngine(native, dir) {
  activeCacheDir = dir
  const previous = process.env.CHRONOLOG_WASI_CACHE_DIR
  try {
    process.env.CHRONOLOG_WASI_CACHE_DIR = dir
    native.persistentCacheHits()
  } finally {
    if (previous === undefined) delete process.env.CHRONOLOG_WASI_CACHE_DIR
    else process.env.CHRONOLOG_WASI_CACHE_DIR = previous
  }
}

/**
 * Call before the first native execution: the addon initializes one engine per process.
 * Null unless `enabled` or `CHRONOLOG_WASI_JET` asks for it.
 * `wasiJetDir`: where the addon is built (a checkout's `packages/wasi-jet`), for an installed
 * package, which has none beside it. The programs registered are always this package's own.
 */
export async function createDefaultJetRegistry(/** @type {{ cacheDir?: string, enabled?: boolean, wasiJetDir?: string }} */ { cacheDir, enabled = wasiJetByDefault(), wasiJetDir } = {}) {
  if (!enabled || !detectHostJetAbi()?.startsWith('napi-')) return null
  try {
    const require = createRequire(import.meta.url)
    const entry = wasiJetDir !== undefined ? resolve(wasiJetDir, 'index.mjs') : hasLocalWasiJet() ? WASI_JET_MODULE : require.resolve('@chronolog/wasi-jet')
    const native = require(join(dirname(entry), WASI_JET_BINARY))
    const dir = privateDir(resolve(cacheDir ?? defaultWasiJetCacheDir()))
    if (dir === null) return null
    initWasiJetEngine(native, dir)
    const { registerJets } = await import(pathToFileURL(entry).href)
    const registry = new JetRegistry({ auditSampleRate: JET_AUDIT_SAMPLE_RATE })
    registerJets(registry, { programHashes: await wasiProgramRoots() })
    return registry
  } catch {
    // The local addon and its private cache are optional; leave execution portable.
    return null
  }
}

/** @type {Promise<import('@chronolog/peer-session/kernel').JetRegistry | null> | null} */
let defaultJets = null
/**
 * Install the local native jets as the process-wide default registry, once (see the module doc):
 * the registry, or null when `CHRONOLOG_JETS=0` or nothing could be loaded. A default someone else
 * set is kept.
 */
export function ensureDefaultJets() {
  if (process.env.CHRONOLOG_JETS === '0') return Promise.resolve(null)
  if (getDefaultJetRegistry() !== null) return Promise.resolve(getDefaultJetRegistry())
  // The shell's jet is there before the first session; the starter tools' join in the background
  // (the first process on a machine hashes them, then their roots are cached)
  const wasi = wasiJetByDefault()
  defaultJets ??= createAutoJetRegistry(wasi ? { autoWasiTools: false } : { wasiProgramHashes: [], auditSampleRate: 0 }).then(({ registry, loaded }) => {
    if (getDefaultJetRegistry() === null && loaded.length > 0) setDefaultJetRegistry(registry)
    if (wasi && getDefaultJetRegistry() === registry) registerToolJets(registry).catch(() => {})
    return getDefaultJetRegistry()
  }, () => null)
  return defaultJets
}

/** Register the WASI jet for the starter tools (`STARTER_PACKAGES`) in `registry`. */
async function registerToolJets(/** @type {import('@chronolog/peer-session/kernel').JetRegistry} */ registry) {
  if (!detectHostJetAbi()?.startsWith('napi-') || !hasLocalWasiJet()) return []
  const programHashes = await wasiProgramRoots(false, true)
  if (programHashes.length === 0) return []
  const { registerJets } = await import(pathToFileURL(WASI_JET_MODULE).href)
  return registerJets(registry, { programHashes })
}

/**
 * @typedef {object} CreateAutoJetRegistryOptions
 * @property {string} [cacheDir]
 * @property {string | null} [emulatorHash]
 * @property {string[]} [wasiProgramHashes]
 * @property {boolean} [autoWasiShell]
 * @property {boolean} [autoWasiTools]
 * @property {number} [auditSampleRate] default `JET_AUDIT_SAMPLE_RATE`; 1 compares every run
 * @property {import('@chronolog/peer-session/kernel').JetRegistryOptions['onDivergence']} [onDivergence]
 * @property {string[] | null} [extraModules]
 * @property {boolean} [setDefault]
 */
/** @typedef {{ jetId: string, version: string, abi: import('@chronolog/peer-session/kernel').JetAbi | null, programHash: string | null }} LoadedJet */
/**
 * Create a `JetRegistry` pre-populated with any conforming native jets available on this host.
 * Safe to call anywhere: if no native `.node` jet is built for this platform, returns an empty
 * `JetRegistry` cleanly (falling back to canonical Wasm).
 *
 * Pass `setDefault: true` (or call `enableAutoJets()`) to automatically attach this registry
 * to every `LogApplicationSession` opened in this process.
 */
export async function createAutoJetRegistry(/** @type {CreateAutoJetRegistryOptions} */ {
  cacheDir = undefined,
  emulatorHash = null,
  wasiProgramHashes,
  autoWasiShell = true,
  autoWasiTools = autoWasiShell,
  auditSampleRate = JET_AUDIT_SAMPLE_RATE,
  onDivergence = undefined,
  extraModules = null,
  setDefault = false,
} = {}) {
  const registry = new JetRegistry({
    auditSampleRate,
    ...(onDivergence !== undefined ? { onDivergence } : {}),
  })
  const hostAbi = detectHostJetAbi()
  /** @type {LoadedJet[]} */
  const loaded = []
  /** @type {{ source: string, error: string }[]} */
  const errors = []

  // 1. Auto-discover RV64GC Cranelift N-API jet if running on a native Node ABI
  if (hostAbi && hostAbi.startsWith('napi-') && existsSync(DEFAULT_RISCV_JET_MOD) && existsSync(DEFAULT_RISCV_JET_NODE)) {
    try {
      const hash = emulatorHash ?? cachedFileSha256(DEFAULT_REACTOR_WASM)
      if (hash !== null) {
        const mod = await import(pathToFileURL(DEFAULT_RISCV_JET_MOD).href)
        const registerFn = mod.registerRiscvMachineJet ?? mod.registerRiscvJet
        if (typeof registerFn === 'function') {
          const jet = registerFn(registry, hash)
          if (jet) loaded.push({ jetId: jet.jetId, version: jet.version, abi: hostAbi, programHash: hash })
        }
      }
    } catch (error) {
      errors.push({ source: 'riscv-jet', error: error instanceof Error ? error.message : String(error) })
    }
  }

  if (hostAbi?.startsWith('napi-') && hasLocalWasiJet() && process.env.CHRONOLOG_WASI_JET !== '0') {
    try {
      // Compiled code persists across restarts in a private cache (an unsafe one is not used);
      // an operator's CHRONOLOG_WASI_CACHE_DIR is the addon's own setting and is kept
      if ((wasiProgramHashes === undefined || wasiProgramHashes.length > 0) && (cacheDir !== undefined || !process.env.CHRONOLOG_WASI_CACHE_DIR)) {
        const dir = privateDir(resolve(cacheDir ?? defaultWasiJetCacheDir()))
        if (dir !== null) initWasiJetEngine(createRequire(import.meta.url)(join(WASI_JET_DIR, WASI_JET_BINARY)), dir)
      }
      const programHashes = wasiProgramHashes === undefined
        ? await wasiProgramRoots(autoWasiShell, autoWasiTools) : wasiProgramHashes
      if (programHashes.length) {
        const { registerJets } = await import(pathToFileURL(WASI_JET_MODULE).href)
        for (const jet of registerJets(registry, { programHashes })) {
          loaded.push({ jetId: jet.jetId, version: jet.version, abi: hostAbi, programHash: jet.programHash })
        }
      }
    } catch (error) {
      errors.push({ source: 'wasi-jet', error: error instanceof Error ? error.message : String(error) })
    }
  }

  // Auto-load any operator-configured jet modules (`CHRONOLOG_JET_MODULES` or `extraModules`)
  const modules = [
    ...parseEnvJetModules(process.env.CHRONOLOG_JET_MODULES),
    ...(Array.isArray(extraModules) ? extraModules : []),
  ]
  for (const spec of modules) {
    try {
      const url = spec.startsWith('file://') || !spec.startsWith('/') && !spec.startsWith('.')
        ? spec
        : pathToFileURL(resolve(spec)).href
      const mod = await import(url)
      const registerFn = mod.registerJets ?? mod.registerJet ?? mod.default
      if (typeof registerFn === 'function') {
        const result = await registerFn(registry, { hostAbi, emulatorHash })
        const items = Array.isArray(result) ? result : (result ? [result] : [])
        for (const jet of items) {
          if (jet && typeof jet.jetId === 'string') {
            loaded.push({ jetId: jet.jetId, version: jet.version ?? '0.0.0', abi: hostAbi, programHash: jet.programHash ?? null })
          }
        }
      }
    } catch (error) {
      errors.push({ source: spec, error: error instanceof Error ? error.message : String(error) })
    }
  }

  if (setDefault) {
    setDefaultJetRegistry(registry)
  }

  return { registry, hostAbi, loaded, errors }
}

/**
 * Zero-config one-liner: discover all available local native jets and register them as the
 * process-wide default `JetRegistry` for all subsequent `LogApplicationSession.open(...)` calls.
 */
export async function enableAutoJets(/** @type {CreateAutoJetRegistryOptions} */ options = {}) {
  return createAutoJetRegistry({ ...options, setDefault: true })
}
