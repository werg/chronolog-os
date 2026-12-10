#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Build and pre-instrument interactive Asyncify WASI apps (`tui-repl`, `canvas-paint`)
// so browsers, Workers, and Node hosts can spawn them in `chronolog/proc-tree` with ZERO binaryen at runtime.

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { compileResumableWasm } from '../packages/wasm-os/src/proc-tree.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const WASM_OS = join(ROOT, 'packages/wasm-os')
const ARTIFACTS = join(WASM_OS, 'artifacts')
const TARGET_DIR = join(WASM_OS, 'target/wasm32-wasip1/release')

const APPS = [
  { name: 'tui-repl', maxMemoryBytes: 4 * 1024 * 1024, stackMemoryBytes: 256 * 1024 },
  { name: 'canvas-paint', maxMemoryBytes: 4 * 1024 * 1024, stackMemoryBytes: 256 * 1024 },
]

execFileSync('cargo', [
  'build', '--release', '--target', 'wasm32-wasip1', '-p', 'chronolog-interactive',
], {
  cwd: WASM_OS,
  env: { ...process.env, PATH: `${process.env.HOME}/.cargo/bin:${process.env.PATH ?? ''}` },
  stdio: 'inherit',
})

mkdirSync(ARTIFACTS, { recursive: true })

for (const app of APPS) {
  const raw = new Uint8Array(readFileSync(join(TARGET_DIR, `${app.name}.wasm`)))
  const compiled = await compileResumableWasm(raw, {
    maxMemoryBytes: app.maxMemoryBytes,
    stackMemoryBytes: app.stackMemoryBytes,
    allowWasi: true,
  })
  const { bytes, ...manifest } = compiled
  writeFileSync(join(ARTIFACTS, `${app.name}.continuation.wasm`), bytes)
  writeFileSync(join(ARTIFACTS, `${app.name}.continuation.json`), JSON.stringify(manifest, null, 2) + '\n')
  console.log(`Built ${app.name}: raw=${raw.byteLength} B -> asyncify=${bytes.byteLength} B (${manifest.entries.map(e => e.name).join(',')})`)
}
