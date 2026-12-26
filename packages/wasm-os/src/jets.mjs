// SPDX-License-Identifier: MIT
//! Compatibility stubs for local jet registries.
//!
//! Chronolog OS executes on canonical V8/WebAssembly engines with zero native addons.
//! These helpers remain exported so optional operator-configured `CHRONOLOG_JET_MODULES` and
//! downstream probes (`createDefaultJetRegistry`, `ensureDefaultJets`, `jetStatus`,
//! `createAutoJetRegistry`, `enableAutoJets`) keep working without import-time side effects.

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { detectHostJetAbi, getDefaultJetRegistry, JetRegistry, setDefaultJetRegistry } from '@chronolog/peer-session/kernel'

export const JET_AUDIT_SAMPLE_RATE = 1 / 20

/** @param {string | undefined} envValue */
function parseEnvJetModules(envValue) {
  if (typeof envValue !== 'string' || !envValue.trim()) return []
  return envValue.split(',').map(s => s.trim()).filter(Boolean)
}

/** The default private directory for compiled native WASI code (retained for compatibility). */
export function defaultWasiJetCacheDir() {
  return resolve(process.env.CHRONOLOG_WASI_JET_CACHE ?? join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'chronolog-os', 'wasi-jet'))
}

/** Current jet status on this host. */
export function jetStatus() {
  const registry = getDefaultJetRegistry()
  return {
    enabled: registry !== null,
    defaultRegistry: registry !== null,
    hostAbi: detectHostJetAbi(),
  }
}

/**
 * Compatibility stub: no bundled native WASI jet addon ships with Chronolog OS.
 * Always resolves to `null`.
 * @param {{ cacheDir?: string, enabled?: boolean, wasiJetDir?: string }} [_options]
 * @returns {Promise<import('@chronolog/peer-session/kernel').JetRegistry | null>}
 */
export async function createDefaultJetRegistry(_options = {}) {
  return null
}

/**
 * Compatibility stub: returns any process-wide default `JetRegistry` already installed, else `null`.
 * Never probes the filesystem or spawns work on module import.
 * @returns {Promise<import('@chronolog/peer-session/kernel').JetRegistry | null>}
 */
export function ensureDefaultJets() {
  if (process.env.CHRONOLOG_JETS === '0') return Promise.resolve(null)
  return Promise.resolve(getDefaultJetRegistry())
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
 * Create a `JetRegistry`, optionally loading operator-configured `CHRONOLOG_JET_MODULES` or
 * `extraModules`. Returns an empty `JetRegistry` when none are configured.
 * @param {CreateAutoJetRegistryOptions} [options]
 */
export async function createAutoJetRegistry({
  emulatorHash = null,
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
 * Create a `JetRegistry` and install it as the process-wide default.
 * @param {CreateAutoJetRegistryOptions} [options]
 */
export async function enableAutoJets(options = {}) {
  return createAutoJetRegistry({ ...options, setDefault: true })
}
