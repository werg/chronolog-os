// SPDX-License-Identifier: MIT
// Run on a third runner. Recompute every digest from both artifacts, without
// relying on a builder-provided manifest or loading any guest code.
import { createHash } from 'node:crypto'
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loweredProgram, POSIX_WASI_EXT_IMPORTS } from '../packages/wasm-os/src/wasi-ext.mjs'

export const starter = ['chronolog-shell', 'chronolog-tools', 'pkg-build', 'jq', 'wasm-tools', 'rg', 'fd', 'tendril-build', 'sqlite3', 'tree-sitter', 'js']
export const specialty = ['resvg', 'ruff', 'dot', 'biome', 'cc', 'llvm', 'wcc', 'typst']
/** What scripts/build-tools-job.mjs makes a job program of: no command itself. */
export const jobSources = ['js-job']
export const expectedFiles = [...starter, ...specialty, ...jobSources].map(name => name + '.wasm').concat('cc.lib.zip', 'dot.lib.zip', 'llvm.lib.zip', 'wcc.lib.zip', 'typst.lib.zip').sort()

/** @param {string} dir @param {string} filename */
function inspect(dir, filename) {
  const path = resolve(dir, filename)
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular file ' + filename)
  const bytes = readFileSync(path)
  if (filename.endsWith('.wasm')) {
    const mod = new WebAssembly.Module(loweredProgram(bytes))
    if (!WebAssembly.Module.exports(mod).some(e => e.name === '_start' && e.kind === 'function') ||
        WebAssembly.Module.imports(mod).some(i => !['wasi_snapshot_preview1', 'chronolog_proc'].includes(i.module) &&
          // the POSIX process calls the OS binds (libchronolog-posix: the shell's pipes and spawns), no other
          !(i.module === 'wasi_ext' && POSIX_WASI_EXT_IMPORTS.includes(i.name)))) {
      throw new Error('Unexpected command ABI in ' + filename)
    }
  }
  return { bytes, hash: createHash('sha256').update(bytes).digest('hex') }
}

/** @param {string} left @param {string} right @param {string} output */
export function verifyWasiBuilds(left, right, output) {
  for (const dir of [left, right]) {
    if (JSON.stringify(readdirSync(dir).sort()) !== JSON.stringify(expectedFiles)) {
      throw new Error('Unexpected or missing artifacts in ' + dir)
    }
  }
  /** @type {string[]} */
  const differences = []
  const lines = expectedFiles.map(filename => {
    const a = inspect(left, filename)
    const b = inspect(right, filename)
    if (!a.bytes.equals(b.bytes)) {
      const common = Math.min(a.bytes.length, b.bytes.length)
      let offset = 0
      while (offset < common && a.bytes[offset] === b.bytes[offset]) offset++
      differences.push(`Non-reproducible output ${filename} at byte offset ${offset}\n` +
        `  ${left}  ${a.bytes.length} bytes  sha256=${a.hash}\n` +
        `  ${right}  ${b.bytes.length} bytes  sha256=${b.hash}`)
    }
    return a.hash + '  ' + filename + '\n'
  })
  if (differences.length) throw new Error(differences.join('\n'))
  // Emit nothing on mismatch. A stale release directory cannot be reused.
  mkdirSync(output)
  for (const name of expectedFiles) copyFileSync(resolve(left, name), resolve(output, name))
  writeFileSync(resolve(output, 'SHA256SUMS'), lines.join(''))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 5) throw new Error('Usage: verify-wasi-builds.mjs first second output')
  const [left, right, output] = /** @type {[string, string, string]} */ (process.argv.slice(2))
  verifyWasiBuilds(left, right, output)
}
