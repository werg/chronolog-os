// SPDX-License-Identifier: MIT
//! Native Cranelift RV64GC JIT jet loader for Chronolog's `JetRegistry` (`riscv-linux-v1`).
//!
//! Loads `chronolog_riscv_jet.node` (built via `npm run build:riscv-jet`) and exposes a
//! `ChronologJet<MachineReactorJetInput, undefined, MachineReactorBackend>` whose `MachineInstance`
//! shares the exact same `MerklePageFile`, `PAGE_MISSING`, and `FuelMeter` as `reactor.wasm`.
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ZERO_USAGE } from '@chronolog/kernel'
import { MACHINE_JET_PROFILE } from '@chronolog/materializer'

const HERE = dirname(fileURLToPath(import.meta.url))
export const RISCV_JET_NODE_PATH = resolve(HERE, '../jet/target/release/chronolog_riscv_jet.node')

let cachedAddon = undefined

/** Load the native Cranelift RV64GC N-API addon if built for this host, else `null`. */
export function loadRiscvJetAddon(path = RISCV_JET_NODE_PATH) {
  if (path === RISCV_JET_NODE_PATH && cachedAddon !== undefined) return cachedAddon
  if (!existsSync(path)) {
    if (path === RISCV_JET_NODE_PATH) cachedAddon = null
    return null
  }
  const req = createRequire(import.meta.url)
  const addon = req(path)
  if (path === RISCV_JET_NODE_PATH) cachedAddon = addon
  return addon
}

/**
 * Create a conforming `ChronologJet` for the pinned canonical `emulatorHash` (64-hex or `cas:sha256-...`).
 * Returns `null` when the native addon is unavailable on this host.
 */
export function createRiscvMachineJet(emulatorHash, { addonPath = RISCV_JET_NODE_PATH, version = '0.1.0' } = {}) {
  const addon = loadRiscvJetAddon(addonPath)
  if (addon === null) return null
  const programHash = String(emulatorHash).replace(/^cas:sha256-/u, '')
  return {
    jetId: `chronolog-riscv-cranelift-jet@${version}`,
    version,
    programHash,
    profileId: MACHINE_JET_PROFILE,
    // A reducer pool worker registers the same jet (napi_register_module_v1: context-aware; the
    // Cranelift code cache is process-wide behind a Mutex)
    worker: {
      module: import.meta.url, export: 'registerRiscvMachineJet', workerSafe: true,
      args: [programHash, { version, ...(addonPath === RISCV_JET_NODE_PATH ? {} : { addonPath }) }],
    },
    invoke(/** @type {{ pages?: any }} */ { pages }) {
      const handle = addon.create(pages)
      let closed = false
      const toU8 = buf => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      const backend = {
        resumable: true,
        init: (snap, profile, ramSize) => addon.init(handle, snap, profile, ramSize),
        boot: bundle => addon.boot(handle, bundle),
        step: (maxCycles, advanceMtime) => addon.step(handle, maxCycles, advanceMtime),
        resume: maxCycles => addon.resume(handle, maxCycles),
        stopArg0: () => addon.stopArg0(handle),
        stopArg1: () => addon.stopArg1(handle),
        cycles: () => addon.cycles(handle),
        mtime: () => addon.mtime(handle),
        // Instructions the native JIT retired, or null for an ISA without a counter
        jitInstructions: () => addon.jitInstructions(handle),
        read9p: () => toU8(addon.read9p(handle)),
        complete9p: bytes => addon.complete9p(handle, bytes),
        vsockPush: bytes => addon.vsockPush(handle, bytes),
        vsockDrain: () => toU8(addon.vsockDrain(handle)),
        uartDrain: () => toU8(addon.uartDrain(handle)),
        snapshot: () => toU8(addon.snapshot(handle)),
        commit: () => toU8(addon.commit(handle)),
        close: () => {
          if (closed) return
          closed = true
          addon.close(handle)
        },
      }
      return { value: backend, usage: ZERO_USAGE, maxCallDepth: 0 }
    },
  }
}

/** Register the native Cranelift RV64GC jet into `registry` if available on this host. */
export function registerRiscvMachineJet(registry, emulatorHash, options = {}) {
  const jet = createRiscvMachineJet(emulatorHash, options)
  if (jet !== null) registry.register(jet)
  return jet
}
