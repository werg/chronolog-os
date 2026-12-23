// SPDX-License-Identifier: MIT
// How deep the call stack is when the nix command leaves it for a new segment (packages/nix-eval/fibers):
// the measurement behind that crate's SEGMENT_BYTES and CHECK_BYTES, to repeat when brix, Binaryen or
// the compiler changes. Build with `cargo build --features calibrate`, then `wasm-opt --asyncify`.
//
//   node --no-warnings --stack-size=60000 scripts/nix-stack-depth.mjs <nix.wasm> <packed nixpkgs dir> eval --expr '…'
import { readFileSync } from 'node:fs'
import { WASI } from 'node:wasi'
import { wasiProcV3Build } from '@chronolog/peer-session/kernel'

const [file, nixpkgs, ...args] = process.argv.slice(2)
const wasi = new WASI({ version: 'preview1', args: ['nix', ...args, '--no-eval-cache'], env: { PWD: '/' }, preopens: { '/pkg/nixpkgs': nixpkgs }, returnOnExit: true })
const imports = /** @type {{ wasi_snapshot_preview1: Record<string, Function> }} */ (wasi.getImportObject())
const { clock_res_get: clockResolution } = imports.wasi_snapshot_preview1
/** @type {{ value: number } | null} the depth the runtime's instrumentation counts */
let depth = null
/** @type {number[]} */
const depths = []
/** @type {{ depth: number, bytes: number, checks: number }} */
let deepest = { depth: 0, bytes: 0, checks: 0 }
imports.wasi_snapshot_preview1.clock_res_get = (/** @type {number} */ id, /** @type {number} */ second) => {
  if (id < 1000 || depth === null) return clockResolution(id, second)
  depths.push(depth.value)
  if (depth.value > deepest.depth) deepest = { depth: depth.value, bytes: id - 1000, checks: second }
  return 0
}
const program = wasiProcV3Build(new Uint8Array(readFileSync(file)), { maxMemoryBytes: 4 * 1024 ** 3, lowering: 'static' })
const instance = await WebAssembly.instantiate(await WebAssembly.compile(new Uint8Array(program)),
  /** @type {WebAssembly.Imports} */ (/** @type {unknown} */ ({ ...imports, wasi_ext: { posix_spawn: () => 52, waitpid: () => 52 } })))
depth = /** @type {{ value: number }} */ (instance.exports.__chronolog_depth)
const fuel = /** @type {{ value: bigint }} */ (instance.exports.__chronolog_fuel)
fuel.value = 1n << 60n
const exit = wasi.start(instance)
depths.sort((a, b) => a - b)
console.log(JSON.stringify({ exit, switches: depths.length, medianDepth: depths[depths.length >> 1] ?? 0, deepest }))
