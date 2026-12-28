// SPDX-License-Identifier: MIT
// How deep the call stack is when the nix command leaves it for a new segment (packages/nix-eval/fibers):
// the measurement behind that crate's SEGMENT_BYTES and CHECK_BYTES, to repeat when brix, Binaryen or
// the compiler changes. Build with `cargo build --features calibrate`, then `wasm-opt --asyncify`.
//
//   node --no-warnings --stack-size=60000 scripts/nix-stack-depth.ts <nix.wasm> <packed nixpkgs dir> eval --expr '…'
import { readFileSync } from 'node:fs'
import { WASI } from 'node:wasi'
import { wasiProcV3Build } from '@chronolog/peer-session/kernel'

const [file, nixpkgs, ...args] = process.argv.slice(2)
if (!file || !nixpkgs) throw new Error('Usage: nix-stack-depth.ts <nix.wasm> <packed nixpkgs dir> [args...]')
const wasi = new WASI({ version: 'preview1', args: ['nix', ...args, '--no-eval-cache'], env: { PWD: '/' }, preopens: { '/pkg/nixpkgs': nixpkgs }, returnOnExit: true })
const imports = (wasi.getImportObject() as { wasi_snapshot_preview1: Record<string, Function> })
const { clock_res_get: clockResolution } = imports.wasi_snapshot_preview1
if (!clockResolution) throw new Error('Missing clock_res_get')
let depth: { value: number } | null = null
const depths: number[] = []
let deepest: { depth: number, bytes: number, checks: number } = { depth: 0, bytes: 0, checks: 0 }
imports.wasi_snapshot_preview1.clock_res_get = (id: number, second: number) => {
  if (id < 1000 || depth === null) return clockResolution(id, second)
  depths.push(depth.value)
  if (depth.value > deepest.depth) deepest = { depth: depth.value, bytes: id - 1000, checks: second }
  return 0
}
const program = wasiProcV3Build(new Uint8Array(readFileSync(file)), { maxMemoryBytes: 4 * 1024 ** 3, lowering: 'static' })
const compiled = await WebAssembly.compile(new Uint8Array(program))
/** Node is no kernel of an OS: whatever the program may ask of one answers ENOSYS (52). */
const noKernel = Object.fromEntries(WebAssembly.Module.imports(compiled).filter(wanted => wanted.module === 'wasi_ext').map(wanted => [wanted.name, () => 52]))
const instance = await WebAssembly.instantiate(compiled, (({ ...imports, wasi_ext: noKernel } as unknown) as WebAssembly.Imports))
depth = (instance.exports.__chronolog_depth as { value: number })
const fuel = (instance.exports.__chronolog_fuel as { value: bigint })
fuel.value = 1n << 60n
const exit = wasi.start(instance)
depths.sort((a, b) => a - b)
console.log(JSON.stringify({ exit, switches: depths.length, medianDepth: depths[depths.length >> 1] ?? 0, deepest }))
