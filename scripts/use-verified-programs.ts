#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Puts the programs that two machines built alike (scripts/verify-wasi-builds.ts) in the place of the committed ones, and makes
// the jobs of the coding tools from them: node scripts/use-verified-programs.ts <directory>
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const [from] = process.argv.slice(2)
if (from === undefined) throw new Error('use: node scripts/use-verified-programs.ts <directory>')
const root = resolve(import.meta.dirname, '..')
for (const dir of ['packages/wasm-os/artifacts', 'packages/wasm-os-tools/artifacts']) {
  for (const file of readdirSync(join(root, dir))) {
    // zk.wasm is Chronolog's own build; the continuations are made from the programs below
    if (!(file.endsWith('.wasm') || file.endsWith('.lib.zip')) || file === 'zk.wasm' || file.endsWith('.continuation.wasm')) continue
    copyFileSync(join(from, file), join(root, dir, file))
  }
}
mkdirSync(join(root, 'packages/wasm-os/target'), { recursive: true })
copyFileSync(join(from, 'js-job.wasm'), join(root, 'packages/wasm-os/target/js-job.wasm'))
execFileSync(process.execPath, [join(root, 'scripts/build-tools-job.ts')], { stdio: 'inherit' })
