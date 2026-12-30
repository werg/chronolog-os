// SPDX-License-Identifier: MIT
// Build the compiled JS and declarations @chronolog/wasm-os ships (packages/wasm-os/dist/, never committed),
// generated from its TypeScript source in packages/wasm-os/src/.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(import.meta.dirname, '..')

export function buildTypes() {
  const pkg = join(root, 'packages/wasm-os')
  const srcDir = join(pkg, 'src')
  const distDir = join(pkg, 'dist')
  rmSync(join(pkg, 'types'), { recursive: true, force: true })
  rmSync(distDir, { recursive: true, force: true })
  const run = spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.types.json'], { cwd: root, encoding: 'utf8' })
  if (run.status !== 0) throw new Error('TYPES_BUILD_FAILED\n' + run.stdout + run.stderr)
  // Copy non-TS runtime assets (Python helpers, JSON catalogues) beside the compiled JS modules.
  for (const file of readdirSync(srcDir, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.py') && !file.endsWith('.json')) continue
    const dest = join(distDir, file)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(srcDir, file), dest)
  }
  // A program's declarations name the reducer host's builtin modules, which the peer declares
  for (const file of readdirSync(distDir, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.d.ts')) continue
    const text = readFileSync(join(distDir, file), 'utf8')
    if (/['"]chronolog[/:]/u.test(text)) writeFileSync(join(distDir, file), '/// <reference types="@chronolog/peer-session/reducer-env" />\n' + text)
  }
  const { exports, bin } = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
  for (const [name, target] of Object.entries(exports) as [string, string | { types: string, default: string }][]) {
    if (typeof target === 'string') {
      if (!existsSync(join(pkg, target))) throw new Error('DIST_MISSING:' + name)
      continue
    }
    if (!existsSync(join(pkg, target.types))) throw new Error('TYPES_MISSING:' + name)
    if (!existsSync(join(pkg, target.default))) throw new Error('DIST_MISSING:' + name)
  }
  for (const [name, target] of Object.entries(bin ?? {}) as [string, string][]) {
    if (!existsSync(join(pkg, target))) throw new Error('BIN_MISSING:' + name)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) buildTypes()
