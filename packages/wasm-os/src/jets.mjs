//! Zero-config local jet auto-discovery & diagnostics for Chronolog sessions.
//!
//! Automatically detects the host ABI (`detectHostJetAbi()`), probes for locally built native
//! jets (such as the Cranelift RV64GC N-API jet `chronolog_riscv_jet.node`) and any extra
//! modules listed in `CHRONOLOG_JET_MODULES`, registers them into a `JetRegistry` with optional
//! differential audit sampling, and can install the registry as the process-wide default via
//! `setDefaultJetRegistry(...)`.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { detectHostJetAbi, JetRegistry, setDefaultJetRegistry } from '@chronolog/peer-session/kernel'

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
      const hash = emulatorHash ?? (existsSync(DEFAULT_REACTOR_WASM)
        ? createHash('sha256').update(readFileSync(DEFAULT_REACTOR_WASM)).digest('hex')
        : null)
      if (hash !== null) {
        const mod = await import(pathToFileURL(DEFAULT_RISCV_JET_MOD).href)
        if (typeof mod.isRiscvJetAvailable === 'function' && mod.isRiscvJetAvailable()) {
          const jet = mod.registerRiscvJet(registry, hash)
          loaded.push({ jetId: jet.jetId, version: jet.version, abi: hostAbi, programHash: hash })
        }
      }
    } catch (error) {
      errors.push({ source: 'riscv-jet', error: error instanceof Error ? error.message : String(error) })
    }
  }

  if (hostAbi?.startsWith('napi-') && existsSync(WASI_JET_MODULE) && existsSync(WASI_JET_NATIVE)) {
    try {
      const programHashes = wasiProgramHashes ?? [
        ...parseEnvJetModules(process.env.CHRONOLOG_WASI_PROGRAMS),
        ...(autoWasiShell !== false && existsSync(SHELL_WASM_PATH)
          ? [createHash('sha256').update(readFileSync(SHELL_WASM_PATH)).digest('hex')]
          : []),
      ]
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
