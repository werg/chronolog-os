// SPDX-License-Identifier: MIT
// libffi for wasm32-wasip1 (packages/nix-autoport/python/libffi), the library CPython's _ctypes
// calls C through. Its checks (libffi/ffi-test.c) run as a wasi-proc-v3 process, built from the
// sources with the pinned wasi-sdk (WASI_SDK, or the flake's): each call through ffi_call equals
// the direct call, and the port refuses what it cannot call.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore, casRef, executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE } from '@chronolog/peer-session/kernel'
import { ownedTempDir } from './temp-dir.mjs'

const root = new URL('..', import.meta.url).pathname
const source = join(root, 'packages/nix-autoport/python/libffi')

/** @returns {Promise<any>} the run's output, open JSON read by field */
async function run(bytes) {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const ref = casRef(await cas.put(bytes, [], 'public'))
  /** @type {{ output: any }} */ // open JSON, read by field
  const { output } = await executeWasiProcV3({ cas, partition: 'public', context: {}, inputs: { args: ['ffi-test'], env: {}, cwd: '/tmp' },
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program: ref, packages: {},
      maxMemoryBytes: 16 << 20, maxFuel: 2_000_000_000 } })
  assert.equal(output.rejected, undefined, `ffi-test ran: ${output.rejected}`)
  return output
}

test('built from the sources with the pinned wasi-sdk, each call through ffi_call equals the direct call', async () => {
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
    const output = await run(built)
    assert.equal(output.exitCode, 0, output.stdout)
    assert.match(output.stdout, /\n[1-9]\d* checks, 0 failed\n$/u)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
