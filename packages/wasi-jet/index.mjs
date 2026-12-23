// SPDX-License-Identifier: MIT
// No ambient WASI context. Every import returns to the canonical Chronolog host.
import { createRequire } from 'node:module'

const unsupported = (/** @type {unknown} */ cause = undefined) => Object.assign(new Error('WASI_JET_UNSUPPORTED', { cause }), { code: 'WASI_JET_UNSUPPORTED' })

/** @import { WasiProcV3Instantiate, WasiProcV3JetInput } from '@chronolog/materializer' */
/** @import { ChronologJet, JetRegistry } from '@chronolog/peer-session/kernel' */
/**
 * The Wasmtime addon (src/lib.rs). `trampoline` runs one host import `fn` against the guest's memory.
 * @typedef {object} NativeEngine
 * `counters` holds the fuel left (i64) and the call depth (i32) while a host import runs.
 * @property {(bytes: Buffer, fuel: number, counters: Buffer, imports: WebAssembly.Imports, trampoline: typeof Function.prototype, engineHash: string | null)
 *   => { fuel: number, depth: number, memoryBytes: number, trapped: boolean, cacheHit: boolean }} run
 */
/** @typedef {{ instances: number, cacheHits: number }} JetStats */
/** @typedef {(a0: number, a1: number, a2: number, a3: number, a4: number, a5: number, a6: number, a7: number, a8: number, a9: number, a10: number, a11: number) => number | void} HostImport */

/**
 * @param {NativeEngine} native
 * @param {JetStats} stats
 * @returns {WasiProcV3Instantiate}
 */
function adapter(native, stats) {
  return (bytes, imports, engineHash) => {
    // The guest's memory while a host import runs. Chronolog takes only a WebAssembly.Memory for one,
    // whose own `buffer` would answer for an instance of V8's, so this one has its own. Once the
    // program ended only the size is asked for: what a run holds counts it until its children end.
    /** @type {ArrayBufferLike | null} */
    let buffer = null
    let endedBytes = 0
    const memory = Object.create(WebAssembly.Memory.prototype, { buffer: { get: () => buffer ?? (endedBytes === 0 ? null : buffer = new ArrayBuffer(endedBytes)) } })
    const fuel = { value: 0n }
    const depth = { value: 0 }
    function _start() {
      const fuelView = new BigInt64Array(2)
      const depthView = new Int32Array(fuelView.buffer, 8, 1)
      /** @type {unknown} */
      let thrown
      let result
      /**
       * @param {HostImport} fn
       * @param {ArrayBufferLike} current
       * @param {number} a0 @param {number} a1 @param {number} a2 @param {number} a3
       * @param {number} a4 @param {number} a5 @param {number} a6 @param {number} a7
       * @param {number} a8 @param {number} a9 @param {number} a10 @param {number} a11
       */
      function trampoline(fn, current, a0, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11) {
        buffer = current
        fuel.value = fuelView[0]
        depth.value = depthView[0]
        try {
          const value = fn(a0, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11)
          fuelView[0] = fuel.value
          return /** @type {number} */ (value ?? 0) | 0
        } catch (error) {
          thrown = error
          // Signal a trap to Wasmtime, then propagate the original JS error.
          fuelView[0] = -1n
          return 0
        } finally {
          buffer = null
        }
      }
      const view = Buffer.isBuffer(bytes)
        ? bytes
        : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      try {
        result = native.run(view, Number(fuel.value), Buffer.from(fuelView.buffer), imports, trampoline, engineHash ?? null)
      } catch (error) { throw thrown ?? unsupported(error) }
      stats.instances++
      if (result.cacheHit) stats.cacheHits++
      endedBytes = result.memoryBytes
      if (thrown) throw thrown
      // The host takes fuel below zero, or calls past the limit, for the program's end, and any other
      // trap for this engine's own (its stack, or memory it could not give): the canonical run
      // decides. With exactly none left it could be either, so that one goes there too.
      const unclear = result.trapped && result.fuel === 0
      fuel.value = unclear ? 1n : BigInt(result.fuel)
      depth.value = unclear ? 0 : result.depth
      if (result.trapped) throw unsupported()
    }
    return { exports: { memory, __chronolog_fuel: fuel, __chronolog_depth: depth, __chronolog_grow_refused: { value: 0 }, _start } }
  }
}

/**
 * Register one Wasmtime jet per program into `registry`.
 * @param {Pick<JetRegistry, 'register'>} registry
 */
export function registerJets(registry, {
  programHashes = (process.env.CHRONOLOG_WASI_PROGRAMS ?? '').split(',').filter(Boolean),
} = {}) {
  if (!programHashes.length || programHashes.some(h => !/^[0-9a-f]{64}$/u.test(h))) throw new Error('WASI_JET_PROGRAM_HASH_REQUIRED')
  const native = /** @type {NativeEngine} */ (createRequire(import.meta.url)('./wasmtime-' + process.platform + '-' + process.arch + '.node'))
  return [...new Set(programHashes)].map(programHash => {
    const stats = { instances: 0, cacheHits: 0 }
    const instantiate = adapter(native, stats)
    /**
     * A `wasi-proc-v3` jet's caller meters through `runWithEngine` and reads only `value`.
     * @type {Omit<ChronologJet, 'invoke'> & {
     *   stats: () => JetStats, invoke: (input: Partial<Pick<WasiProcV3JetInput, 'runWithEngine'>>) => Promise<{ value: unknown }> }}
     */
    const jet = {
      jetId: 'chronolog-wasmtime-' + programHash, version: '0.1.0', profileId: 'wasi-proc-v3', programHash,
      // A reducer pool worker registers the same jet (napi-rs: context-aware, one engine per process)
      worker: { module: import.meta.url, export: 'registerJets', args: [{ programHashes: [programHash] }], workerSafe: true },
      stats: () => ({ ...stats }),
      async invoke({ runWithEngine }) {
        if (!runWithEngine) throw unsupported()
        return { value: await runWithEngine(instantiate) }
      },
    }
    registry.register(/** @type {ChronologJet} no `usage`: see above */ (/** @type {unknown} */ (jet)))
    return jet
  })
}
