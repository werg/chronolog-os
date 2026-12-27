// SPDX-License-Identifier: MIT
// Builds the shared Game of Life (life-proc.c over live-proc.c) with the pinned compiler (wasi-sdk.ts).
//
//   node scripts/desktop-apps/life-proc-build.ts [out]     (artifacts/desktop/life-proc)
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clang } from './wasi-sdk.ts'

export async function buildLifeProc(out: string): Promise<{ path: string }> {
  const path = join(resolve(out), 'life.wasm')
  await mkdir(resolve(out), { recursive: true })
  await clang(import.meta.dirname, ['-std=gnu17', '-Wall', '-Wextra', '-Werror', '-Wl,-z,stack-size=65536', '-o', path, 'life-proc.c', 'live-proc.c'])
  return { path }
}

if (import.meta.main) {
  const { path } = await buildLifeProc(process.argv[2] ?? fileURLToPath(new URL('../../artifacts/desktop/life-proc', import.meta.url)))
  console.log(path)
}
