// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildCPythonOciLayers, CPYTHON_WASI, putCPythonWasiPackage } from '../wasm-os/src/cpython.mjs'
import { extractZipEntries, importLibraryTreeToCas } from '../wasm-os/src/env.mjs'
import { download } from '../wasm-os/src/imports.mjs'
import sources from './python-sources.json' with { type: 'json' }

export const pythonLibraries = Object.freeze(Object.keys(sources).sort())

// Only release builders fetch archives. Every archive is pinned, including the
// two source-only fallbacks, and no upstream packaging hook is executed.
export async function preparePython(dir, { fetchFn = fetch } = {}) {
  await mkdir(dir, { recursive: true })
  for (const pin of [CPYTHON_WASI, ...Object.values(sources)]) {
    const file = join(dir, pin.url.split('/').at(-1))
    let bytes
    try { bytes = await readFile(file) } catch (err) {
      if (err.code !== 'ENOENT') throw err
      bytes = await download(pin.url, (url, opts) => fetchFn(url, {
        ...opts, redirect: pin === CPYTHON_WASI ? 'follow' : 'error', signal: AbortSignal.timeout(120000),
      }))
    }
    if (createHash('sha256').update(bytes).digest('hex') !== pin.sha256) throw new Error('CORE_DIGEST_MISMATCH:' + file)
    await writeFile(file, bytes)
    if (pin === CPYTHON_WASI) {
      const { wasm, library } = buildCPythonOciLayers(bytes)
      await writeFile(join(dir, 'cpython.wasm'), wasm)
      await writeFile(join(dir, 'cpython.lib.zip'), library)
    }
  }
  execFileSync('python3.13', ['-I', '-S', join(import.meta.dirname, 'prepare-python.py'), dir, dir])
}

export async function buildPython(cas, dir) {
  const archive = await readFile(join(dir, CPYTHON_WASI.url.split('/').at(-1)))
  const python = await putCPythonWasiPackage(cas, {
    archive, libraries: pythonLibraries, precompile: true, name: 'cpython',
  })
  const packages = { cpython: { ref: python.ref, version: CPYTHON_WASI.version } }
  for (const name of pythonLibraries) {
    const files = extractZipEntries(await readFile(join(dir, name + '.lib.zip')))
    const { version } = sources[name]
    const { ref } = await importLibraryTreeToCas(cas, { name, version, files, description: 'Python library ' + name })
    packages[name] = { ref, version }
  }
  return packages
}

if (import.meta.main) await preparePython(process.argv[2])
