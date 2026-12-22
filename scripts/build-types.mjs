// SPDX-License-Identifier: MIT
// Write the declarations @chronolog/wasm-os ships (packages/wasm-os/types/, never committed), generated
// from its source: the JSDoc types there are the only place a type is written.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(import.meta.dirname, '..')

export function buildTypes() {
  const pkg = join(root, 'packages/wasm-os')
  rmSync(join(pkg, 'types'), { recursive: true, force: true })
  const run = spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.types.json'], { cwd: root, encoding: 'utf8' })
  if (run.status !== 0) throw new Error('TYPES_BUILD_FAILED\n' + run.stdout + run.stderr)
  const { exports } = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
  for (const [name, target] of Object.entries(exports)) {
    if (!existsSync(join(pkg, target.types))) throw new Error('TYPES_MISSING:' + name)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) buildTypes()
