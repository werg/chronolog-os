#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Build and pre-instrument interactive Asyncify WASI apps (`tui-repl`, `canvas-paint`)
// so browsers, Workers, and Node hosts can spawn them in `chronolog/proc-tree` with ZERO binaryen at runtime.

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { compileResumableWasm } from '../packages/wasm-os/src/proc-tree.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const WASM_OS = join(ROOT, 'packages/wasm-os')
const ARTIFACTS = join(WASM_OS, '../wasm-os-apps/artifacts')
const { values } = parseArgs({ options: { check: { type: 'boolean' }, prebuilt: { type: 'string' } } })
const TARGET_DIR = values.prebuilt ? resolve(values.prebuilt) : resolve(WASM_OS, process.env.CARGO_TARGET_DIR ?? 'target', 'wasm32-wasip1/release')

const APPS = [
  { name: 'tui-repl', maxMemoryBytes: 4 * 1024 * 1024, stackMemoryBytes: 256 * 1024 },
  { name: 'tui-edit', maxMemoryBytes: 4 * 1024 * 1024, stackMemoryBytes: 256 * 1024 },
  { name: 'canvas-paint', maxMemoryBytes: 4 * 1024 * 1024, stackMemoryBytes: 256 * 1024 },
  { name: 'data-explorer', maxMemoryBytes: 4 * 1024 * 1024, stackMemoryBytes: 256 * 1024 },
  { name: 'life-sim', maxMemoryBytes: 4 * 1024 * 1024, stackMemoryBytes: 256 * 1024 },
  { name: 'kilo', maxMemoryBytes: 4 * 1024 * 1024, stackMemoryBytes: 256 * 1024 },
  { name: 'calc-grid', maxMemoryBytes: 4 * 1024 * 1024, stackMemoryBytes: 256 * 1024 },
  { name: 'canvas-diagram', maxMemoryBytes: 4 * 1024 * 1024, stackMemoryBytes: 256 * 1024 },
  { name: 'chip8', maxMemoryBytes: 4 * 1024 * 1024, stackMemoryBytes: 256 * 1024 },
  { name: 'pi', maxMemoryBytes: 8 * 1024 * 1024, stackMemoryBytes: 512 * 1024 },
]

if (!values.prebuilt) execFileSync('cargo', [
  'build', '--locked', '--release', '--target', 'wasm32-wasip1', '-p', 'chronolog-interactive',
], {
  cwd: WASM_OS,
  env: { ...process.env, PATH: `${process.env.HOME}/.cargo/bin:${process.env.PATH ?? ''}` },
  stdio: 'inherit',
})

if (!values.check) mkdirSync(ARTIFACTS, { recursive: true })
function emit(file, bytes) {
  const path = join(ARTIFACTS, file)
  if (values.check) {
    if (!readFileSync(path).equals(Buffer.from(bytes))) throw new Error('Interactive artifact mismatch ' + file)
  } else {
    writeFileSync(path, bytes)
  }
}

for (const app of APPS) {
  const raw = new Uint8Array(readFileSync(join(TARGET_DIR, `${app.name}.wasm`)))
  const compiled = await compileResumableWasm(raw, {
    maxMemoryBytes: app.maxMemoryBytes,
    stackMemoryBytes: app.stackMemoryBytes,
    allowWasi: true,
    optimize: 'size',
  })
  const { bytes, ...manifest } = compiled
  emit(`${app.name}.continuation.wasm`, bytes)
  emit(`${app.name}.continuation.json`, JSON.stringify(manifest, null, 2) + '\n')
  console.log(`Built ${app.name}: raw=${raw.byteLength} B -> asyncify=${bytes.byteLength} B (${manifest.entries.map(e => e.name).join(',')})`)
}
