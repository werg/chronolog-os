// SPDX-License-Identifier: MIT
// Run on a third runner. Recompute every digest from both artifacts, without
// relying on a builder-provided manifest or loading any guest code.
import { createHash } from 'node:crypto'
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const starter = ['chronolog-shell', 'jq', 'wasm-tools', 'rg', 'fd', 'tendril-build', 'py', 'sqlite3', 'tree-sitter', 'js']
export const specialty = ['resvg', 'ruff', 'dot', 'biome', 'cc', 'llvm', 'wcc', 'typst']
export const expectedFiles = [...starter, ...specialty].map(name => name + '.wasm').concat('cc.lib.zip', 'dot.lib.zip', 'llvm.lib.zip', 'wcc.lib.zip', 'typst.lib.zip').sort()

function digest(dir, filename) {
  const path = resolve(dir, filename)
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular file ' + filename)
  const bytes = readFileSync(path)
  if (filename.endsWith('.wasm')) {
    const mod = new WebAssembly.Module(bytes)
    if (!WebAssembly.Module.exports(mod).some(e => e.name === '_start' && e.kind === 'function') ||
        WebAssembly.Module.imports(mod).some(i => !['wasi_snapshot_preview1', 'chronolog_proc'].includes(i.module))) {
      throw new Error('Unexpected command ABI in ' + filename)
    }
  }
  return createHash('sha256').update(bytes).digest('hex')
}

export function verifyWasiBuilds(left, right, output) {
  for (const dir of [left, right]) {
    if (JSON.stringify(readdirSync(dir).sort()) !== JSON.stringify(expectedFiles)) {
      throw new Error('Unexpected or missing artifacts in ' + dir)
    }
  }
  const lines = expectedFiles.map(filename => {
    const hash = digest(left, filename)
    if (hash !== digest(right, filename)) throw new Error('Non-reproducible output ' + filename)
    return hash + '  ' + filename + '\n'
  })
  // Emit nothing on mismatch. A stale release directory cannot be reused.
  mkdirSync(output)
  for (const name of expectedFiles) copyFileSync(resolve(left, name), resolve(output, name))
  writeFileSync(resolve(output, 'SHA256SUMS'), lines.join(''))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 5) throw new Error('Usage: verify-wasi-builds.mjs first second output')
  verifyWasiBuilds(...process.argv.slice(2))
}
