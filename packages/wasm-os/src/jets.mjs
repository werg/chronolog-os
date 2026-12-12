//! Zero-config local jet auto-discovery & diagnostics for Chronolog sessions.
//!
//! Automatically detects the host ABI (`detectHostJetAbi()`), probes for locally built native
//! jets (such as the Cranelift RV64GC N-API jet `chronolog_riscv_jet.node`) and any extra
//! modules listed in `CHRONOLOG_JET_MODULES`, registers them into a `JetRegistry` with optional
//! differential audit sampling, and can install the registry as the process-wide default via
//! `setDefaultJetRegistry(...)`.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ContentAddressedStore, MemoryBytesStore, putBlobDag, detectHostJetAbi, JetRegistry, setDefaultJetRegistry } from '@chronolog/peer-session/kernel'
import { STARTER_PACKAGES } from './packages.mjs'

const fileHashCache = new Map()
function cachedFileSha256(path) {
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
const programRoots = new Map()
async function programRoot(path) {
  if (!existsSync(path)) return null
  const { mtimeMs, size } = statSync(path)
  const hit = programRoots.get(path)
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit.hash
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const { hash } = await putBlobDag(cas, readFileSync(path), 'public')
  programRoots.set(path, { mtimeMs, size, hash })
  return hash
}

const WASI_JET_DIR = resolve(import.meta.dirname, '..', '..', 'wasi-jet')
const WASI_JET_MODULE = resolve(WASI_JET_DIR, 'index.mjs')
const WASI_JET_NATIVE = resolve(WASI_JET_DIR, `wasmtime-${process.platform}-${process.arch}.node`)
const SHELL_WASM_PATH = resolve(import.meta.dirname, '..', 'artifacts', 'chronolog-shell.wasm')

const DEFAULT_REACTOR_WASM = resolve(import.meta.dirname, '..', '..', 'riscv-core', 'reactor', 'target', 'wasm32-unknown-unknown', 'release', 'chronolog_riscv_reactor.wasm')
const DEFAULT_RISCV_JET_MOD = resolve(import.meta.dirname, '..', '..', 'riscv-core', 'ts', 'riscv-jet.mjs')

function parseEnvJetModules(envValue) {
  if (typeof envValue !== 'string' || !envValue.trim()) return []
  return envValue.split(',').map(s => s.trim()).filter(Boolean)
}

/**
 * Create a `JetRegistry` pre-populated with any conforming native jets available on this host.
 * Safe to call anywhere: if no native `.node` jet is built for this platform, returns an empty
 * `JetRegistry` cleanly (falling back to canonical Wasm).
 *
 * Pass `setDefault: true` (or call `enableAutoJets()`) to automatically attach this registry
 * to every `LogApplicationSession` opened in this process.
 */
export async function createAutoJetRegistry({
  emulatorHash = null,
  wasiProgramHashes,
  autoWasiShell = true,
  autoWasiTools = autoWasiShell,
  auditSampleRate = 0,
  onDivergence = undefined,
  extraModules = null,
  setDefault = false,
} = {}) {
  const registry = new JetRegistry({
    auditSampleRate,
    ...(onDivergence !== undefined ? { onDivergence } : {}),
  })
  const hostAbi = detectHostJetAbi()
  const loaded = []
  const errors = []

  // 1. Auto-discover RV64GC Cranelift N-API jet if running on a native Node ABI
  if (hostAbi && hostAbi.startsWith('napi-') && existsSync(DEFAULT_RISCV_JET_MOD)) {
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

  if (hostAbi?.startsWith('napi-') && existsSync(WASI_JET_MODULE) && existsSync(WASI_JET_NATIVE)) {
    try {
      let programHashes = wasiProgramHashes
      if (programHashes === undefined) {
        const hashes = new Set(parseEnvJetModules(process.env.CHRONOLOG_WASI_PROGRAMS))
        if (autoWasiShell !== false) {
          const shellHash = await programRoot(SHELL_WASM_PATH)
          if (shellHash) hashes.add(shellHash)
        }
        if (autoWasiTools !== false) {
          for (const spec of Object.values(STARTER_PACKAGES)) {
            if (spec?.wasmPath) {
              const h = await programRoot(spec.wasmPath)
              if (h) hashes.add(h)
            }
          }
        }
        programHashes = [...hashes]
      }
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
export async function enableAutoJets(options = {}) {
  return createAutoJetRegistry({ ...options, setDefault: true })
}
