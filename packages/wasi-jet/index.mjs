// SPDX-License-Identifier: MIT
// No ambient WASI context. Every import returns to the canonical Chronolog host.
import { createRequire } from 'node:module'

const unsupported = cause => Object.assign(new Error('WASI_JET_UNSUPPORTED', { cause }), { code: 'WASI_JET_UNSUPPORTED' })

function adapter(native, stats) {
  return (bytes, imports) => {
    const memory = {}
    const fuel = { value: 0n }
    const depth = { value: 0 }
    const growRefused = { value: 0 }
    function _start() {
      let thrown, result
      function call(module, name, args, buffer, remaining) {
        memory.buffer = buffer
        fuel.value = remaining
        try {
          if (!Object.hasOwn(imports, module) || !Object.hasOwn(imports[module], name)) throw unsupported()
          const value = imports[module][name](...args)
          return { value: value ?? 0, fuel: Number(fuel.value), buffer }
        } catch (error) {
          thrown = error
          // Signal a trap to Wasmtime, then propagate the original JS error.
          return { value: 0, fuel: -1, buffer }
        }
      }
      try {
        result = native.run(Buffer.from(bytes), Number(fuel.value), call)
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
      stats: () => ({ ...stats }),
      async invoke({ runWithEngine }) {
        if (!runWithEngine) throw unsupported()
        return { value: await runWithEngine(instantiate) }
      },
    }
    registry.register(jet)
    return jet
  })
}
