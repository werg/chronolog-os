// SPDX-License-Identifier: MIT
// libffi for wasm32-wasip1 (packages/nix-autoport/python/libffi), the library CPython's _ctypes
// calls C through. Its checks (libffi/ffi-test.c) run as a wasi-proc-v3 process: each call through
// ffi_call equals the direct call (scalars of every wasm type, narrow results, six and sixteen
// arguments, structs of one element and larger ones, sret, long double, variadic arguments, libc's
// memmove and snprintf by address), and the port refuses what it cannot call (a signature with no
// thunk, another ABI, complex types, closures). The program is the committed build
// (tests/fixtures/ffi-test, from `nix build .#autoport.python.libffiTests`); the second test builds
// it again from the sources with the pinned wasi-sdk (WASI_SDK, or the flake's), runs that build and
// requires the same bytes, so the committed program is what the sources say.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore, casRef, executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE } from '@chronolog/peer-session/kernel'
import { ownedTempDir } from './temp-dir.mjs'
import { present } from './present.mjs'

const root = new URL('..', import.meta.url).pathname
const fixtures = new URL('./fixtures/ffi-test/', import.meta.url)
const source = join(root, 'packages/nix-autoport/python/libffi')
const sums = Object.fromEntries(readFileSync(new URL('SHA256SUMS', fixtures), 'utf8').trim().split('\n').map(line => line.split(/\s+/u).reverse()))
const program = new Uint8Array(readFileSync(new URL('ffi-test.wasm', fixtures)))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

const CHECKS = [
  'scalars of every value type', 'narrow results widened to ffi_arg', 'six arguments of int and double', 'sixteen int arguments',
  'float and 64-bit results', 'pointers', 'libc memmove by its address', 'structs of one element, passed and returned as it',
  'larger structs by pointer to a copy, returned through sret', 'a struct laid out from its elements',
  'a struct of one element padded past it goes by pointer',
  'long double as two i64, returned through sret', 'an empty struct is left out; a void result',
  'variadic arguments in a buffer, promoted as C promotes them', 'libc snprintf by its address',
  'signatures without a thunk are refused, not called', 'another ABI is refused',
  'closures are refused: no closure memory, and preparing one fails',
]

/** @returns {Promise<any>} the run's output, open JSON read by field */
async function run(bytes = program) {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const ref = casRef(await cas.put(bytes, [], 'public'))
  /** @type {{ output: any }} */ // open JSON, read by field
  const { output } = await executeWasiProcV3({ cas, partition: 'public', context: {}, inputs: { args: ['ffi-test'], env: {}, cwd: '/tmp' },
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program: ref, packages: {},
      maxMemoryBytes: 16 << 20, maxFuel: 2_000_000_000 } })
  assert.equal(output.rejected, undefined, `ffi-test ran: ${output.rejected}`)
  return output
}

const PASSED = CHECKS.map(name => `ok ${name}\n`).join('') + `${CHECKS.length} checks, 0 failed\n`

test('each call through ffi_call equals the direct call, and what the port cannot call is refused', async () => {
  assert.equal(sha256(program), sums['ffi-test.wasm'], 'the program matches SHA256SUMS')
  const first = await run()
  assert.equal(first.stdout, PASSED)
  assert.equal(first.exitCode, 0)
  const again = await run()
  assert.deepEqual([again.stdout, again.exitCode, again.usage], [first.stdout, first.exitCode, first.usage], 'a second run is the same, fuel included')
})

test('built from the sources with the pinned wasi-sdk, the program passes every check and has the committed bytes', async () => {
  const sdk = process.env.WASI_SDK ?? execFileSync('nix', ['eval', '--raw', `${root}#autoport.python.sdk.outPath`], { encoding: 'utf8' }).trim()
  assert.ok(existsSync(join(sdk, 'bin/clang')), `wasi-sdk at ${sdk}: nix build .#autoport.python.sdk, or set WASI_SDK`)
  const work = ownedTempDir('libffi-')
  try {
    // The commands of packages/nix-autoport/python/libffi.nix.
    const src = join(work, 'src'), lib = join(work, 'lib'), include = join(work, 'include')
    for (const dir of [src, lib, include]) mkdirSync(dir)
    for (const file of ['ffi.h', 'ffi_wasm.h', 'ffi.c', 'gen-dispatch.py']) copyFileSync(join(source, file), join(src, file))
    const generated = spawnSync('python3', ['-I', 'gen-dispatch.py'], { cwd: src, encoding: 'utf8', maxBuffer: 16 << 20 })
    assert.equal(generated.status, 0, generated.stderr)
    writeFileSync(join(src, 'dispatch.c'), generated.stdout)
    const cc = [join(sdk, 'bin/clang'), '--target=wasm32-wasip1', '-O2', '-g0', '-Wall', '-Wextra', '-Werror']
    const compile = args => execFileSync(cc[0], [...cc.slice(1), ...args], { cwd: src, stdio: ['ignore', 'ignore', 'inherit'] })
    for (const name of ['ffi', 'dispatch']) compile([`-ffile-prefix-map=${src}=/src`, '-I.', '-c', `${name}.c`, '-o', `${name}.o`])
    execFileSync(join(sdk, 'bin/llvm-ar'), ['rcsD', join(lib, 'libffi.a'), 'ffi.o', 'dispatch.o'], { cwd: src })
    copyFileSync(join(src, 'ffi.h'), join(include, 'ffi.h'))
    // npm adds wasm-opt to PATH. Clang otherwise runs it only when present.
    compile(['--no-wasm-opt', `-I${include}`, join(source, 'ffi-test.c'), `-L${lib}`, '-lffi', '-o', join(work, 'ffi-test.wasm')])
    const built = new Uint8Array(readFileSync(join(work, 'ffi-test.wasm')))
    assert.equal((await run(built)).stdout, PASSED, 'the sources pass every check')
    assert.equal(sha256(built), sums['ffi-test.wasm'], 'rebuilt from the sources, the program has the committed bytes')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('the thunk table is sorted by signature, one thunk each, with the signatures ffi.h promises', () => {
  const generated = spawnSync('python3', ['-I', join(source, 'gen-dispatch.py')], { encoding: 'utf8', maxBuffer: 16 << 20 })
  assert.equal(generated.status, 0, generated.stderr)
  const keys = [...generated.stdout.matchAll(/^ {2}\{0x([0-9a-f]+)ull, t_\1\},$/gmu)].map(m => BigInt('0x' + m[1]))
  assert.equal(keys.length, Number(present(/ffi_wasm_thunk_count = (\d+);/u.exec(generated.stdout))[1]))
  for (let i = 1; i < keys.length; i++) assert.ok(keys[i - 1] < keys[i], `sorted at ${i}`)
  // ffi_wasm.h's layout: the result in bits 0-2, the count in 3-7, each parameter's type minus one from bit 8.
  const key = (result, params) => params.reduce((k, t, i) => k | (BigInt(t - 1) << BigInt(8 + 2 * i)), BigInt(result) | (BigInt(params.length) << 3n))
  const [VOID, I32, I64, F32, F64] = [0, 1, 2, 3, 4]
  const has = (result, params) => keys.includes(key(result, params))
  assert.ok(has(I64, [I32, I32, F32, F64]) && has(F32, [I64, I64, I64, I64]), 'four of any type')
  assert.ok(has(F64, [I32, F64, I32, F64, I32, F64]), 'six of i32 and f64')
  assert.ok(has(I32, Array(16).fill(I32)), 'sixteen of i32')
  assert.ok(has(VOID, [I32, I64, I64, I64, I64]), 'sret and four of any type')
  // Nearest refusals: past each bound there is no thunk, so ffi_prep_cif refuses rather than trap.
  assert.ok(!has(I32, [I64, I64, I64, I64, I64]) && !has(I32, Array(17).fill(I32)) && !has(I32, [I32, I64, I64, I64, I64]))
  assert.ok(!has(VOID, [I32, F32, F32, F32, F32, F32]))
})
