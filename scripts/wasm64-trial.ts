#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// A program with 64-bit pointers whose memory is lowered to 32 bits (docs/LINUX_TARGET.md, part 6.1): the same answers as its 32-bit build, and its
// size and time beside it. Wants WASI_SDK (wasi-sdk) and WASM_OPT (Binaryen's wasm-opt).

import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const SRC = resolve(ROOT, 'packages/linux-target/tests/wasm64_trial.c')
const SDK = process.env.WASI_SDK ?? ''
const WASM_OPT = process.env.WASM_OPT ?? ''

if (!existsSync(join(SDK, 'bin/clang'))) throw new Error(`Missing clang at ${SDK}/bin/clang`)
if (!existsSync(WASM_OPT)) throw new Error(`Missing wasm-opt at ${WASM_OPT}`)

const work = mkdtempSync(join(tmpdir(), 'chronolog-wasm64-trial-'))
try {
  const w32 = join(work, 'bench32.wasm')
  const w64Raw = join(work, 'bench64.raw.wasm')
  const w64Lowered = join(work, 'bench64.lowered.wasm')

  execFileSync(join(SDK, 'bin/clang'), ['--target=wasm32-unknown-unknown', '-O2', '-msimd128', '-nostdlib', '-Wl,--no-entry', SRC, '-o', w32], { stdio: 'pipe' })
  execFileSync(join(SDK, 'bin/clang'), ['--target=wasm64-unknown-unknown', '-O2', '-msimd128', '-nostdlib', '-Wl,--no-entry', SRC, '-o', w64Raw], { stdio: 'pipe' })
  execFileSync(WASM_OPT, ['--enable-memory64', '--enable-simd', '--memory64-lowering', '-O2', w64Raw, '-o', w64Lowered], { stdio: 'pipe' })

  const results: { label: string; bytes: number; ptr: number; long: number; checksum: bigint; avgMs: number }[] = []
  for (const [label, path] of [['wasm32', w32], ['wasm64-lowered', w64Lowered]] as const) {
    const bytes = readFileSync(path)
    const { instance } = await WebAssembly.instantiate(bytes)
    const exports = instance.exports as { ptr_size: () => number; long_size: () => number; run_bench: () => bigint }
    const ptr = exports.ptr_size()
    const long = exports.long_size()
    // Warm up
    exports.run_bench()
    const t0 = performance.now()
    let checksum = 0n
    for (let i = 0; i < 20; i++) checksum = exports.run_bench()
    const avgMs = (performance.now() - t0) / 20
    results.push({ label, bytes: bytes.byteLength, ptr, long, checksum, avgMs })
    console.log(`${label}: size=${bytes.byteLength}B ptr=${ptr}B long=${long}B checksum=0x${checksum.toString(16)} avg=${avgMs.toFixed(2)}ms`)
  }

  const [r32, r64] = results as [typeof results[0], typeof results[0]]
  if (r32.ptr !== 4 || r32.long !== 4) throw new Error(`Expected wasm32 4B ptr/long, got ${r32.ptr}/${r32.long}`)
  if (r64.ptr !== 8 || r64.long !== 8) throw new Error(`Expected wasm64-lowered 8B ptr/long, got ${r64.ptr}/${r64.long}`)
  if (r32.checksum !== r64.checksum) throw new Error(`Checksum mismatch: wasm32=0x${r32.checksum.toString(16)} vs wasm64=0x${r64.checksum.toString(16)}`)
  const overheadPct = ((r64.avgMs - r32.avgMs) / r32.avgMs) * 100
  console.log(`PASS  wasm64-lowered matches wasm32 checksum exactly (${overheadPct >= 0 ? '+' : ''}${overheadPct.toFixed(1)}% runtime vs wasm32, ${r64.bytes - r32.bytes >= 0 ? '+' : ''}${r64.bytes - r32.bytes}B size)`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
