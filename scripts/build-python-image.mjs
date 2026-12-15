#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// The image's Python: /pkg/python3 and the pinned IPython libraries and pip, written to
// packages/nix-autoport/artifacts/ with their index, python.json (pythonImagePackages reads it).
//
//   node scripts/build-python-image.mjs                  the pinned CPython WASI release
//   node scripts/build-python-image.mjs --from <dir>     an interpreter image (nix-autoport python/image.mjs)
//   ... --wheelhouse <dir>                               DX12's wheelhouse (.#autoport.python.wheelhouse; default <from>/wheels)
//   ... --check                                          rebuild and compare with the committed files
//
// The slot, artifacts/python3/, holds bin/python3.wasm, lib/python3.13/ and LICENSE. The release
// fills it from CPYTHON_WASI_ZIP (its pinned digest is checked). An image from `mkImage` has the
// same layout and fills it with no other change: the interpreter, its standard library and
// site-packages (numpy, ...) are copied as they are. Either way the Chronolog modules
// (chronolog, chronolog_ipython, chronolog_kernel, chronolog_pip, sitecustomize and mmap; and
// zlib for the release, which leaves it out) are added to lib/python3.13, a .pth in its
// site-packages lists the library mounts, libc
// `raise` is exported (a job delivers Ctrl-C through it) and custom sections are stripped. The
// libraries (artifacts/python-libs/<name>/lib) come from the wheels python-libs.json pins, from
// CHRONOLOG_WHEEL_CACHE when set. The wheelhouse (artifacts/python-wheels/, mounted at /pkg/wheels)
// holds the image's wasm32-wasi builds and their pure dependencies as wheel files, which pip
// installs offline and before asking PyPI (chronolog_pip). The interpreter and every extension
// module must be within Chronolog's compile budget (PYTHON_IMAGE_TOO_COMPLEX otherwise). Bytecode is compiled by the builder's python3.13 (named in the
// index), with hash-based .pyc files, so a rebuild gives the same bytes.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { CPYTHON_WASI, cpythonLib, cpythonWasm, exportNamedFunction, librariesPth, PYTHON_DRIVERS, PYTHON_LIBRARIES_PTH, stripCustomSections } from '../packages/wasm-os/src/cpython.mjs'
import { PYTHON_IMAGE_LIBS } from '../packages/wasm-os/src/jobs.mjs'
import { PYTHON_IMAGE_FORMAT } from '../packages/wasm-os/src/preinstalled.mjs'
import { extractZipEntries } from '../packages/wasm-os/src/env.mjs'
import { assertCompileBudget } from './build-job-programs.mjs'
import { pythonLibraryFiles, pythonPackages } from '../packages/wasm-os/src/python-libs.mjs'

const root = resolve(import.meta.dirname, '../packages/nix-autoport')
export const PYTHON_DIR = 'python3'
export const LIBRARIES_DIR = 'python-libs'
export const WHEELS_DIR = 'python-wheels'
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

/** The slot from an interpreter image directory (bin/python3.wasm, lib/python3.13/, python-image.json, and include/python3.13/ when it has one). */
export function imageSlot(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, 'python-image.json'), 'utf8'))
  if (manifest.format !== INTERPRETER_IMAGE_FORMAT || manifest.prefix !== '/pkg/python3') throw new Error('PYTHON_IMAGE_MANIFEST_INVALID')
  const files = { 'bin/python3.wasm': shippedWasm(readFileSync(join(dir, 'bin/python3.wasm'))) }
  for (const path of walk(join(dir, 'lib'))) files[relative(dir, path)] = readFileSync(path)
  // The dynamic image's C headers, for extension builds in the OS (/pkg/python3/include).
  if (existsSync(join(dir, 'include'))) for (const path of walk(join(dir, 'include'))) files[relative(dir, path)] = readFileSync(path)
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
export const WHEELHOUSE_FORMAT = 'chronolog-wheelhouse/v1'
const WHEEL_NAME = /^[A-Za-z0-9_.]+-[^/-]+(-[^/-]+)?-[^/-]+-[^/-]+-[^/-]+\.whl$/u

/**
 * A wheelhouse as DX12 builds it, copied as it is: `wheelhouse.json` (its pins), each wheel and
 * its PEP 658 `.whl.metadata`, and the PEP 503 `simple/` pages. Every wheel and metadata file must
 * match its pinned sha256 and size, and nothing unpinned may be in it. Returns `{ source, files }`.
 */
export function readWheelhouse(dir) {
  const files = Object.fromEntries(walk(dir).map(path => [relative(dir, path), readFileSync(path)]))
  const pins = JSON.parse(String(files['wheelhouse.json'] ?? '{}'))
  if (pins.format !== WHEELHOUSE_FORMAT || pins.python !== '3.13' || !Array.isArray(pins.wheels)) throw new Error('PYTHON_IMAGE_WHEELHOUSE_INVALID')
  const known = new Set(['wheelhouse.json'])
  for (const wheel of pins.wheels) {
    if (typeof wheel?.file !== 'string' || !WHEEL_NAME.test(wheel.file)) throw new Error(`PYTHON_IMAGE_NOT_A_WHEEL:${wheel?.file}`)
    const bytes = files[wheel.file]
    if (!bytes || sha256(bytes) !== wheel.sha256 || bytes.length !== wheel.bytes) throw new Error(`PYTHON_IMAGE_WHEEL_MISMATCH:${wheel.file}`)
    const metadata = files[`${wheel.file}.metadata`]
    if (!metadata || sha256(metadata) !== wheel.metadataSha256) throw new Error(`PYTHON_IMAGE_WHEEL_MISMATCH:${wheel.file}.metadata`)
    known.add(wheel.file).add(`${wheel.file}.metadata`)
  }
  for (const path of Object.keys(files)) {
    if (!known.has(path) && !/^simple\/(?:[a-z0-9-]+\/)?index\.html$/u.test(path)) throw new Error(`PYTHON_IMAGE_WHEELHOUSE_EXTRA:${path}`)
  }
  return { source: { format: pins.format, platform: pins.platform, sha256: sha256(files['wheelhouse.json']) }, files }
}

/**
 * Refuse an image whose interpreter or any extension module (in the slot or in a wheel) has a
 * function over Chronolog's compile budget: every run that loads it would be refused
 * (`wasi:module_too_complex`), so the build fails first and names the file.
 */
export function auditCompileBudget(slot, house) {
  for (const [path, bytes] of Object.entries(slot.files)) {
    if (path.endsWith('.wasm') || path.endsWith('.so')) assertCompileBudget(bytes, 'PYTHON_IMAGE_TOO_COMPLEX', path)
  }
  for (const [file, bytes] of Object.entries(house?.files ?? {})) {
    if (!file.endsWith('.whl')) continue
    for (const [path, data] of Object.entries(extractZipEntries(bytes))) {
      if (path.endsWith('.so')) assertCompileBudget(data, 'PYTHON_IMAGE_TOO_COMPLEX', `${file}/${path}`)
    }
  }
}

export async function buildPythonImage({ from = null, archive = null, libraryNames = PYTHON_IMAGE_LIBS, wheelhouse = null } = {}) {
  const slot = from ? imageSlot(from) : releaseSlot(archive)
  wheelhouse ??= from && existsSync(join(from, 'wheels')) ? join(from, 'wheels') : null
  const house = wheelhouse ? readWheelhouse(wheelhouse) : null
  auditCompileBudget(slot, house)
  const libs = await libraries(libraryNames)
  // site puts every library on the path, so each import and pip see it, from one place.
  slot.files['lib/' + PYTHON_LIBRARIES_PTH] = librariesPth(libraryNames)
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
    ...(house ? { wheelhouse: { dir: WHEELS_DIR, source: house.source, files: listed(WHEELS_DIR, house.files) } } : {}),
  }
  return { index, files }
}

async function main() {
  const { values } = parseArgs({ options: { from: { type: 'string' }, wheelhouse: { type: 'string' }, check: { type: 'boolean', default: false } } })
  let archive = null
  if (!values.from) {
    if (!process.env.CPYTHON_WASI_ZIP) throw new Error('PYTHON_IMAGE_SOURCE_MISSING: set CPYTHON_WASI_ZIP to the pinned CPython WASI release archive, or pass --from <image>')
    archive = readFileSync(process.env.CPYTHON_WASI_ZIP)
  }
  const started = Date.now()
  const { index, files } = await buildPythonImage({ from: values.from ? resolve(values.from) : null, archive,
    wheelhouse: values.wheelhouse ? resolve(values.wheelhouse) : null })
  const bytes = [...files.values()].reduce((n, b) => n + b.length, 0)
  console.log(`python ${index.python.version} (${index.python.source.kind}) and ${index.libraries.length} libraries: ` +
    `${files.size} files, ${(bytes / 2 ** 20).toFixed(1)} MiB in ${Date.now() - started} ms`)
  const artifacts = join(root, 'artifacts')
  const text = JSON.stringify(index, null, 1) + '\n'
  if (values.check) {
    if (readFileSync(join(root, 'python.json'), 'utf8') !== text) throw new Error('PYTHON_IMAGE_INDEX_DRIFT')
    const committed = [PYTHON_DIR, LIBRARIES_DIR, WHEELS_DIR].filter(dir => existsSync(join(artifacts, dir)))
      .flatMap(dir => walk(join(artifacts, dir))).map(path => relative(artifacts, path))
    const extra = committed.filter(path => !files.has(path))
    if (extra.length) throw new Error(`PYTHON_IMAGE_EXTRA_FILE:${extra[0]}`)
    for (const [path, data] of files) {
      if (!readFileSync(join(artifacts, path)).equals(Buffer.from(data))) throw new Error(`PYTHON_IMAGE_FILE_DRIFT:${path}`)
    }
    console.log('python image matches')
    return
  }
  for (const dir of [PYTHON_DIR, LIBRARIES_DIR, WHEELS_DIR]) rmSync(join(artifacts, dir), { recursive: true, force: true })
  for (const [path, data] of files) {
    mkdirSync(dirname(join(artifacts, path)), { recursive: true })
    writeFileSync(join(artifacts, path), data)
  }
  writeFileSync(join(root, 'python.json'), text)
}

if (process.argv[1] === import.meta.filename) await main()
