// SPDX-License-Identifier: MIT
// No ambient WASI context. Every import returns to the canonical Chronolog host.
import { createRequire } from 'node:module'

const unsupported = cause => Object.assign(new Error('WASI_JET_UNSUPPORTED', { cause }), { code: 'WASI_JET_UNSUPPORTED' })

function adapter(native, stats) {
  return (bytes, imports, engineHash) => {
    const memory = {}
    const fuel = { value: 0n }
    const depth = { value: 0 }
    const growRefused = { value: 0 }
    function _start() {
      const fuelView = new BigInt64Array(1)
      const fuelSlot = Buffer.from(fuelView.buffer)
      let thrown, result
      function trampoline(fn, buffer, a0, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11) {
        memory.buffer = buffer
        fuel.value = fuelView[0]
        try {
          const value = fn(a0, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11)
          fuelView[0] = fuel.value
          return (value ?? 0) | 0
        } catch (error) {
          thrown = error
          // Signal a trap to Wasmtime, then propagate the original JS error.
          fuelView[0] = -1n
          return 0
        } finally {
          memory.buffer = null
        }
      }
      const view = Buffer.isBuffer(bytes)
        ? bytes
        : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      try {
        result = native.run(view, Number(fuel.value), fuelSlot, imports, trampoline, engineHash ?? null)
      } catch (error) { throw thrown ?? unsupported(error) }
      stats.instances++
      if (result.cacheHit) stats.cacheHits++
      if (thrown) throw thrown
      fuel.value = BigInt(result.fuel)
      depth.value = result.depth
      growRefused.value = result.growRefused ?? 0
      if (result.trapped) throw unsupported()
    }
    return { exports: { memory, __chronolog_fuel: fuel, __chronolog_depth: depth, __chronolog_grow_refused: growRefused, _start } }
  }
}

export function registerJets(registry, {
  programHashes = (process.env.CHRONOLOG_WASI_PROGRAMS ?? '').split(',').filter(Boolean),
} = {}) {
  if (!programHashes.length || programHashes.some(h => !/^[0-9a-f]{64}$/u.test(h))) throw new Error('WASI_JET_PROGRAM_HASH_REQUIRED')
  const native = createRequire(import.meta.url)('./wasmtime-' + process.platform + '-' + process.arch + '.node')
  return [...new Set(programHashes)].map(programHash => {
    const stats = { instances: 0, cacheHits: 0 }
    const instantiate = adapter(native, stats)
    const jet = {
      jetId: 'chronolog-wasmtime-' + programHash, version: '0.1.0', profileId: 'wasi-proc-v3', programHash,
      // A reducer pool worker registers the same jet (napi-rs: context-aware, one engine per process)
      worker: { module: import.meta.url, export: 'registerJets', args: [{ programHashes: [programHash] }], workerSafe: true },
      stats: () => ({ ...stats }),
      async invoke(/** @type {{ runWithEngine?: any }} */ { runWithEngine }) {
        if (!runWithEngine) throw unsupported()
        return { value: await runWithEngine(instantiate) }
      },
    }
    registry.register(jet)
    return jet
  })
}
