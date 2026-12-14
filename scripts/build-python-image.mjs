#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// The image's Python: /pkg/python3 and the pinned IPython libraries, written to
// packages/nix-autoport/artifacts/ with their index, python.json (pythonImagePackages reads it).
//
//   node scripts/build-python-image.mjs                  the pinned CPython WASI release
//   node scripts/build-python-image.mjs --from <dir>     an interpreter image (nix-autoport python/image.mjs)
//   ... --check                                          rebuild and compare with the committed files
//
// The slot, artifacts/python3/, holds bin/python3.wasm, lib/python3.13/ and LICENSE. The release
// fills it from CPYTHON_WASI_ZIP (its pinned digest is checked). An image from `mkImage` has the
// same layout and fills it with no other change: the interpreter, its standard library and
// site-packages (numpy, ...) are copied as they are. Either way the Chronolog modules
// (chronolog.py, chronolog_ipython.py, chronolog_kernel.py) are added to lib/python3.13, libc
// `raise` is exported (a job delivers Ctrl-C through it) and custom sections are stripped. The
// libraries (artifacts/python-libs/<name>/lib) come from the wheels python-libs.json pins, from
// CHRONOLOG_WHEEL_CACHE when set. Bytecode is compiled by the builder's python3.13 (named in the
// index), with hash-based .pyc files, so a rebuild gives the same bytes.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { CPYTHON_WASI, cpythonLib, cpythonWasm, exportNamedFunction, PYTHON_DRIVERS, stripCustomSections } from '../packages/wasm-os/src/cpython.mjs'
import { IPYTHON_LIBS } from '../packages/wasm-os/src/jobs.mjs'
import { PYTHON_IMAGE_FORMAT } from '../packages/wasm-os/src/preinstalled.mjs'
import { pythonLibraryFiles, pythonPackages } from '../packages/wasm-os/src/python-libs.mjs'

const root = resolve(import.meta.dirname, '../packages/nix-autoport')
export const PYTHON_DIR = 'python3'
export const LIBRARIES_DIR = 'python-libs'
const INTERPRETER_IMAGE_FORMAT = 'chronolog-python-image/v1'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const under = (prefix, files) => Object.fromEntries(Object.entries(files).map(([path, bytes]) => [prefix + path, bytes]))
const sorted = files => Object.fromEntries(Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
function walk(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(path))
    else if (entry.isFile()) out.push(path)
    else throw new Error(`PYTHON_IMAGE_NOT_A_FILE:${path}`)
  }
  return out
}

/** The interpreter Ctrl-C reaches: `raise` exported, custom sections stripped. */
function shippedWasm(wasm) {
  const out = stripCustomSections(exportNamedFunction(wasm, 'raise'))
  if (!WebAssembly.Module.exports(new WebAssembly.Module(out)).some(e => e.name === 'raise' && e.kind === 'function')) {
    throw new Error('PYTHON_IMAGE_NO_RAISE: export libc raise (link with -Wl,--export=raise, or keep the name section)')
  }
  return out
}

/** The slot from the pinned CPython WASI release. */
export function releaseSlot(archive) {
  const { lib, compiler, license } = cpythonLib(archive, { precompile: true })
  return {
    version: CPYTHON_WASI.version, exceptions: null,
    source: { kind: 'cpython-wasi-release', version: CPYTHON_WASI.version, url: CPYTHON_WASI.url, sha256: CPYTHON_WASI.sha256, compiler },
    files: { 'bin/python3.wasm': cpythonWasm(archive), LICENSE: license, ...under('lib/', lib) },
  }
}

/** The slot from an interpreter image directory (bin/python3.wasm, lib/python3.13/, python-image.json). */
export function imageSlot(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, 'python-image.json'), 'utf8'))
  if (manifest.format !== INTERPRETER_IMAGE_FORMAT || manifest.prefix !== '/pkg/python3') throw new Error('PYTHON_IMAGE_MANIFEST_INVALID')
  const files = { 'bin/python3.wasm': shippedWasm(readFileSync(join(dir, 'bin/python3.wasm'))) }
  for (const path of walk(join(dir, 'lib'))) files[relative(dir, path)] = readFileSync(path)
  if (existsSync(join(dir, 'LICENSE'))) files.LICENSE = readFileSync(join(dir, 'LICENSE'))
  Object.assign(files, under('lib/', PYTHON_DRIVERS))
  return {
    version: manifest.python, exceptions: manifest.exceptions ?? null,
    source: { kind: 'python-image', name: manifest.name, wasmSha256: manifest.wasm?.sha256 ?? null,
      packages: (manifest.packages ?? []).map(p => `${p.pname}@${p.version}`) },
    files,
  }
}

async function libraries(names) {
  const cache = process.env.CHRONOLOG_WHEEL_CACHE
  const fetchFn = cache ? async url => new Response(readFileSync(join(cache, basename(new URL(url).pathname)))) : fetch
  const out = []
  for (const name of names) {
    const { pin, files, paths, compiler } = await pythonLibraryFiles(name, pythonPackages[name], fetchFn, true)
    if (paths.length) throw new Error(`PYTHON_IMAGE_LIBRARY_NOT_PURE:${name}`)
    out.push({ name, version: pin.version, wheel: { url: pin.url, sha256: pin.sha256 }, compiler, files: under('lib/', files) })
  }
  return out
}

/** The index and every file (path below artifacts/ -> bytes). */
export async function buildPythonImage({ from = null, archive = null, libraryNames = IPYTHON_LIBS } = {}) {
  const slot = from ? imageSlot(from) : releaseSlot(archive)
  const libs = await libraries(libraryNames)
  const files = new Map()
  const listed = (dir, entries) => Object.fromEntries(Object.entries(sorted(entries)).map(([path, bytes]) => {
    files.set(`${dir}/${path}`, bytes)
    return [path, sha256(bytes)]
  }))
  const index = {
    format: PYTHON_IMAGE_FORMAT,
    python: { dir: PYTHON_DIR, version: slot.version, exceptions: slot.exceptions, source: slot.source, files: listed(PYTHON_DIR, slot.files) },
    libraries: libs.map(lib => {
      const dir = `${LIBRARIES_DIR}/${lib.name}`
      return { name: lib.name, version: lib.version, dir, wheel: lib.wheel, compiler: lib.compiler, files: listed(dir, lib.files) }
    }),
  }
  return { index, files }
}

async function main() {
  const { values } = parseArgs({ options: { from: { type: 'string' }, check: { type: 'boolean', default: false } } })
  let archive = null
  if (!values.from) {
    if (!process.env.CPYTHON_WASI_ZIP) throw new Error('PYTHON_IMAGE_SOURCE_MISSING: set CPYTHON_WASI_ZIP to the pinned CPython WASI release archive, or pass --from <image>')
    archive = readFileSync(process.env.CPYTHON_WASI_ZIP)
  }
  const started = Date.now()
  const { index, files } = await buildPythonImage({ from: values.from ? resolve(values.from) : null, archive })
  const bytes = [...files.values()].reduce((n, b) => n + b.length, 0)
  console.log(`python ${index.python.version} (${index.python.source.kind}) and ${index.libraries.length} libraries: ` +
    `${files.size} files, ${(bytes / 2 ** 20).toFixed(1)} MiB in ${Date.now() - started} ms`)
  const artifacts = join(root, 'artifacts')
  const text = JSON.stringify(index, null, 1) + '\n'
  if (values.check) {
    if (readFileSync(join(root, 'python.json'), 'utf8') !== text) throw new Error('PYTHON_IMAGE_INDEX_DRIFT')
    const committed = [PYTHON_DIR, LIBRARIES_DIR].flatMap(dir => walk(join(artifacts, dir))).map(path => relative(artifacts, path))
    const extra = committed.filter(path => !files.has(path))
    if (extra.length) throw new Error(`PYTHON_IMAGE_EXTRA_FILE:${extra[0]}`)
    for (const [path, data] of files) {
      if (!readFileSync(join(artifacts, path)).equals(Buffer.from(data))) throw new Error(`PYTHON_IMAGE_FILE_DRIFT:${path}`)
    }
    console.log('python image matches')
    return
  }
  for (const dir of [PYTHON_DIR, LIBRARIES_DIR]) rmSync(join(artifacts, dir), { recursive: true, force: true })
  for (const [path, data] of files) {
    mkdirSync(dirname(join(artifacts, path)), { recursive: true })
    writeFileSync(join(artifacts, path), data)
  }
  writeFileSync(join(root, 'python.json'), text)
}

if (process.argv[1] === import.meta.filename) await main()
