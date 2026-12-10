//! Zero-config local jet auto-discovery & diagnostics for Chronolog sessions.
//!
//! Automatically detects the host ABI (`detectHostJetAbi()`), probes for locally built native
//! jets (such as the Cranelift RV64GC N-API jet `chronolog_riscv_jet.node`), registers them into
//! a `JetRegistry` with optional differential audit sampling, and returns full diagnostics.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { detectHostJetAbi, JetRegistry } from '@chronolog/materializer'

const DEFAULT_REACTOR_WASM = resolve(import.meta.dirname, '..', '..', 'riscv-core', 'reactor', 'target', 'wasm32-unknown-unknown', 'release', 'chronolog_riscv_reactor.wasm')
const DEFAULT_RISCV_JET_MOD = resolve(import.meta.dirname, '..', '..', 'riscv-core', 'ts', 'riscv-jet.mjs')

/**
 * Create a `JetRegistry` pre-populated with any conforming native jets available on this host.
 * Safe to call anywhere: if no native `.node` jet is built for this platform, returns an empty
 * `JetRegistry` cleanly (falling back to canonical Wasm).
 */
export async function createAutoJetRegistry({
  emulatorHash = null,
  auditSampleRate = 0,
  onDivergence = undefined,
} = {}) {
  const registry = new JetRegistry({
    auditSampleRate,
    ...(onDivergence !== undefined ? { onDivergence } : {}),
  })
  const hostAbi = detectHostJetAbi()
  const loaded = []

  // Auto-discover RV64GC Cranelift N-API jet if running on a native Node ABI
  if (hostAbi && hostAbi.startsWith('napi-') && existsSync(DEFAULT_RISCV_JET_MOD)) {
    try {
      const hash = emulatorHash ?? (existsSync(DEFAULT_REACTOR_WASM)
        ? createHash('sha256').update(readFileSync(DEFAULT_REACTOR_WASM)).digest('hex')
        : null)
      if (hash !== null) {
        const mod = await import(DEFAULT_RISCV_JET_MOD)
        if (typeof mod.isRiscvJetAvailable === 'function' && mod.isRiscvJetAvailable()) {
          const jet = mod.registerRiscvJet(registry, hash)
          loaded.push({ jetId: jet.jetId, version: jet.version, abi: hostAbi, programHash: hash })
        }
      }
    } catch {
      // Optional local accelerator: never fail session startup
    }
  }

  return { registry, hostAbi, loaded }
}
