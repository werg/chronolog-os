// SPDX-License-Identifier: MIT
// The pinned C compiler of the live processes (Freedoom and Life). The same sources give the same bytes.
//
// WASI_SDK_PATH names wasi-sdk 34.0 (default ~/.cache/chronolog-wasi-sdk/).
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

/** The lines of wasi-sdk's VERSION file that name the compiler and C library. */
export const sdk = ['34.0', 'wasi-libc: 2e6fb9d8ee0c', 'llvm: 895aa2c896ad']
// wasm-opt, when one happens to be on PATH, would change the bytes from machine to machine.
const flags = ['--target=wasm32-wasip1', '-O2', '--no-wasm-opt', '-Wl,--strip-all']

/** Compiles `args` (sources named relative to `cwd`, so that no path of this machine gets into the program). */
export async function clang(cwd: string, args: readonly string[]): Promise<void> {
  const toolchain = process.env.WASI_SDK_PATH ?? join(homedir(), '.cache/chronolog-wasi-sdk',
    `wasi-sdk-34.0-${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-linux`)
  const version = (await readFile(join(toolchain, 'VERSION'), 'utf8')).split('\n')
  if (!sdk.every(line => version.includes(line))) throw Error(`WASI_SDK_PATH must be wasi-sdk ${sdk.join(', ')}`)
  await promisify(execFile)(join(toolchain, 'bin/clang'), [...flags, `-ffile-prefix-map=${cwd}=.`, ...args], { cwd, maxBuffer: 16 * 1024 * 1024 })
}
