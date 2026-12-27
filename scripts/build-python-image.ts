#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// The image's Python: /pkg/python3 and the pinned IPython libraries and pip, written to
// packages/nix-autoport/artifacts/ with their index, python.json (pythonImagePackages reads it).
//
//   node scripts/build-python-image.ts --from <dir>     an interpreter image (.#autoport.python.image.dynamic)
//   ... --wheelhouse <dir>                               DX12's wheelhouse (.#autoport.python.wheelhouse; default <from>/wheels)
//   ... --check                                          rebuild and compare with the committed files
//   ... --no-builds                                      leave out the one-shot builds (below)
//   node scripts/build-python-image.ts --drivers [--sqlite3 <dir>]
//                                                        only the Chronolog modules (and `_sqlite3`, from
//                                                        .#autoport.python.sqlite3) into the committed image
//   node scripts/build-python-image.ts --builds         only the one-shot builds, anew from the image's own modules:
//                                                        after a Chronolog that makes or names them another way
//
// The slot, artifacts/python3/, holds bin/python3.wasm, lib/python3.13/, include/python3.13/ and
// LICENSE, copied from an interpreter image (nix-autoport python/default.nix `mkImage`): CPython
// built from its pinned source with our patches. The image's python-image.json names that source
// and the builds it links (`source`), and the index records it, with the interpreter's linking
// (`dynamic`: wheels' extension modules load into it, and it calls dlopen for ctypes). An image
// that names no source is refused. The Chronolog modules (chronolog, chronolog_ipython,
// chronolog_kernel, chronolog_pip, sitecustomize and mmap) are added to lib/python3.13, a .pth in
// its site-packages lists the library mounts, libc
// `raise` is exported (a job delivers Ctrl-C through it) and custom sections are stripped. The
// libraries (artifacts/python-libs/<name>/lib) come from the wheels python-libs.json pins, from
// CHRONOLOG_WHEEL_CACHE when set. The wheelhouse (artifacts/python-wheels/, mounted at /pkg/wheels)
// holds the image's wasm32-wasi builds and their pure dependencies as wheel files, which pip
// installs offline and before asking PyPI (chronolog_pip). The interpreter and every extension
// module must be within Chronolog's compile budget (PYTHON_IMAGE_TOO_COMPLEX otherwise). Bytecode is
// compiled by the interpreter being shipped (its version is named in the index), with hash-based
// .pyc files, so a rebuild gives the same bytes and needs no Python on the host. The one-shot builds of
// the interpreter and of every extension module (artifacts/python-builds/<key>.wasm: each lowered
// and metered as a run does it, `wasiProcV3Build`, for the memory a Python run has) are named in
// the index next to the digest of their source (`builds.programs`), so the interpreter package pins
// them (`tool.builds`) and a first start or `import numpy` on any device takes them instead of
// lowering; a device that verifies builds rebuilds them and compares. The builds a Python job takes
// of the extension modules (`jobBuilds`, scripts/build-python-job-builds.ts) stay as they are here:
// scripts/pack-os-image.ts brings them up to date.
import { createHash } from 'node:crypto'
import { WASI_PROC_V3_BUILDER, wasiProcV3Build, wasiProcV3BuildKey, wasiProcV3BuildSource } from '@chronolog/materializer'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { exportNamedFunction, librariesPth, PYTHON_DRIVERS, PYTHON_LIBRARIES_PTH, stripCustomSections } from '../packages/wasm-os/src/cpython.ts'
import { PYTHON_IMAGE_LIBS, PYTHON_LIMITS } from '../packages/wasm-os/src/jobs.ts'
import { computeBlobDagHash } from '@chronolog/records'
import { PYTHON_IMAGE_FORMAT } from '../packages/wasm-os/src/preinstalled.ts'
import { extractZipEntries } from '../packages/wasm-os/src/env.ts'
import { assertCompileBudget } from './build-job-programs.ts'
import { compiledSources, pythonBytecode, pythonLibraryFiles, pythonPackages } from '../packages/wasm-os/src/python-libs.ts'

const root = resolve(import.meta.dirname, '../packages/nix-autoport')
export const PYTHON_DIR = 'python3'
export const LIBRARIES_DIR = 'python-libs'
export const WHEELS_DIR = 'python-wheels'
export const BUILDS_DIR = 'python-builds'
const INTERPRETER_IMAGE_FORMAT = 'chronolog-python-image/v1'

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const under = <T>(prefix: string, files: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(files).map(([path, bytes]) => [prefix + path, bytes]))
const sorted = <T>(files: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(path))
    else if (entry.isFile()) out.push(path)
    else throw new Error(`PYTHON_IMAGE_NOT_A_FILE:${path}`)
  }
  return out
}

/** The interpreter Ctrl-C reaches: `raise` exported, custom sections stripped. */
function shippedWasm(wasm: Uint8Array) {
  const out = stripCustomSections(exportNamedFunction(Buffer.from(wasm), 'raise'))
  if (!WebAssembly.Module.exports(new WebAssembly.Module(new Uint8Array(out))).some(e => e.name === 'raise' && e.kind === 'function')) {
    throw new Error('PYTHON_IMAGE_NO_RAISE: export libc raise (link with -Wl,--export=raise, or keep the name section)')
  }
  return out
}

/** The slot from an interpreter image directory (bin/python3.wasm, lib/python3.13/, python-image.json, and include/python3.13/ when it has one). */
/**
 * Refuse a slot file that is not bytes (`PYTHON_IMAGE_FILE_NOT_BYTES:<path>`): a string is written
 * to disk whole, but a reader that copies it into a Uint8Array gets nothing, so the module would
 * ship empty.
 */
export function assertSlotBytes<T extends Record<string, unknown>>(files: T): T {
  for (const [path, bytes] of Object.entries(files)) {
    if (!(bytes instanceof Uint8Array)) throw new Error(`PYTHON_IMAGE_FILE_NOT_BYTES:${path}`)
  }
  return files
}

/**
 * The Chronolog modules below /pkg/python3, with their bytecode as the rest of the library has it:
 * every Python start runs sitecustomize, and compiling it took a quarter of the start.
 */
const driverFiles = (bytecode: Record<string, Uint8Array>) => ({ ...under('lib/', PYTHON_DRIVERS), ...under('lib/', bytecode) })

export function imageSlot(dir: string, { drivers = PYTHON_DRIVERS }: { drivers?: Record<string, Uint8Array | string> } = {}) {
  const manifest = JSON.parse(readFileSync(join(dir, 'python-image.json'), 'utf8')) as {
    format: string; prefix: string; name?: string; python: string; linking?: { mode?: string }
    wasm?: { sha256?: string }; packages?: { pname: string; version: string }[]
    source?: { kind?: string; cpython?: { version?: string } } & Record<string, unknown>
  }
  if (manifest.format !== INTERPRETER_IMAGE_FORMAT || manifest.prefix !== '/pkg/python3') throw new Error('PYTHON_IMAGE_MANIFEST_INVALID')
  const built = manifest.source
  if (built?.kind !== 'cpython-source-build' || typeof built.cpython?.version !== 'string' || !built.cpython.version.startsWith(manifest.python + '.')) {
    throw new Error('PYTHON_IMAGE_NO_PROVENANCE: python-image.json names no CPython source build; build the image with .#autoport.python.image.<name>')
  }
  const files: Record<string, Buffer> = { 'bin/python3.wasm': shippedWasm(readFileSync(join(dir, 'bin/python3.wasm'))) }
  for (const path of walk(join(dir, 'lib'))) files[relative(dir, path)] = readFileSync(path)
  // The dynamic image's C headers, for extension builds in the OS (/pkg/python3/include).
  if (existsSync(join(dir, 'include'))) for (const path of walk(join(dir, 'include'))) files[relative(dir, path)] = readFileSync(path)
  if (existsSync(join(dir, 'LICENSE'))) files.LICENSE = readFileSync(join(dir, 'LICENSE'))
  Object.assign(files, under('lib/', drivers))
  assertSlotBytes(files)
  return {
    version: built.cpython.version, linking: manifest.linking?.mode ?? 'static',
    source: { ...built, image: manifest.name, wasmSha256: manifest.wasm?.sha256 ?? null,
      packages: (manifest.packages ?? []).map(p => `${p.pname}@${p.version}`) },
    files,
  }
}

/**
 * The pinned libraries, each with its bytecode, and with `drivers` the Chronolog modules' own: one
 * run of `interpreter` compiles all of it.
 */
async function libraries(
  names: readonly string[],
  interpreter: Parameters<typeof pythonBytecode>[1],
  compiler: string,
  drivers: boolean,
) {
  const cache = process.env.CHRONOLOG_WHEEL_CACHE
  const fetchFn: typeof fetch = cache ? async url => new Response(readFileSync(join(cache, basename(new URL(String(url)).pathname)))) : fetch
  const fetched = await pythonLibraryFiles(names.map((name): [string, string] => {
    const spec = pythonPackages[name as keyof typeof pythonPackages]
    if (!spec) throw new Error(`PYTHON_IMAGE_UNKNOWN_LIBRARY:${name}`)
    return [name, spec]
  }), fetchFn)
  for (const { name, paths } of fetched) if (paths.length) throw new Error(`PYTHON_IMAGE_LIBRARY_NOT_PURE:${name}`)
  const made = await pythonBytecode({
    ...Object.fromEntries(fetched.map(({ name, files }) => [name, compiledSources(files)])),
    ...(drivers && { [PYTHON_DIR]: PYTHON_DRIVERS }),
  }, interpreter)
  return {
    driverBytecode: made[PYTHON_DIR] ?? {},
    libs: fetched.map(({ name, pin, files }) => ({ name, version: pin.version, wheel: { url: pin.url, sha256: pin.sha256 }, compiler,
      files: under('lib/', { ...files, ...made[name] }) })),
  }
}

/** The index and every file (path below artifacts/ -> bytes). */
export const WHEELHOUSE_FORMAT = 'chronolog-wheelhouse/v1'
const WHEEL_NAME = /^[A-Za-z0-9_.]+-[^/-]+(-[^/-]+)?-[^/-]+-[^/-]+-[^/-]+\.whl$/u

/**
 * A wheelhouse as DX12 builds it, copied as it is: `wheelhouse.json` (its pins), each wheel and
 * its PEP 658 `.whl.metadata`, and the PEP 503 `simple/` pages. Every wheel and metadata file must
 * match its pinned sha256 and size, and nothing unpinned may be in it. Returns `{ source, files }`.
 */
export function readWheelhouse(dir: string) {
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
  const wheelhouseJson = files['wheelhouse.json']
  if (!wheelhouseJson) throw new Error('PYTHON_IMAGE_WHEELHOUSE_INVALID')
  return { source: { format: pins.format, platform: pins.platform, sha256: sha256(wheelhouseJson) }, files }
}

/**
 * The interpreter and each extension module a run of it can load (a dynamic interpreter's side
 * modules, in the slot and in the wheels; a static one loads none), each with its lowering
 * (`main` or `static` for the interpreter, `side`) and the one-shot
 * build a run with `maxMemoryBytes` compiles of it: `source` is `<dir>/<path>`, or
 * `<wheel dir>/<wheel>!<path in it>`. A module that appears twice (by digest and lowering) is built
 * once.
 */
interface PythonModuleBuildEntry {
  source: string
  lowering: 'main' | 'static' | 'side'
  sourceSha256: string
  key: string
  maxMemoryBytes: number
  build: Uint8Array
}

export function pythonModuleBuilds(
  slot: { files: Record<string, Uint8Array>; linking: string },
  house: { files?: Record<string, Uint8Array> } | null,
  { maxMemoryBytes = PYTHON_LIMITS.maxMemoryBytes } = {},
): PythonModuleBuildEntry[] {
  const pythonWasm = slot.files['bin/python3.wasm']
  if (!pythonWasm) throw new Error('PYTHON_IMAGE_MISSING_INTERPRETER')
  const sources: [string, Uint8Array, 'main' | 'static' | 'side'][] = [[`${PYTHON_DIR}/bin/python3.wasm`, pythonWasm,
    slot.linking === 'dynamic' ? 'main' : 'static']]
  if (slot.linking === 'dynamic') {
    for (const path of Object.keys(slot.files).sort()) {
      const bytes = slot.files[path]
      if (path.endsWith('.so') && bytes) sources.push([`${PYTHON_DIR}/${path}`, bytes, 'side'])
    }
    for (const file of Object.keys(house?.files ?? {}).sort()) {
      const wheelBytes = house?.files?.[file]
      if (!file.endsWith('.whl') || !wheelBytes) continue
      // Only the extension modules are inflated: a wheel's Python and data need not fit in memory too.
      const modules = extractZipEntries(wheelBytes, { select: path => path.endsWith('.so') })
      for (const path of Object.keys(modules).sort()) {
        const modBytes = modules[path]
        if (modBytes) sources.push([`${WHEELS_DIR}/${file}!${path}`, modBytes, 'side'])
      }
    }
  }
  const made = new Map<string, Uint8Array>()
  return sources.map(([source, bytes, lowering]) => {
    const sourceSha256 = sha256(bytes)
    const id = `${lowering}:${sourceSha256}`
    if (!made.has(id)) {
      try {
        made.set(id, wasiProcV3Build(bytes, { maxMemoryBytes, lowering }))
      } catch (error) {
        throw new Error(`PYTHON_IMAGE_MODULE_REJECTED:${source}:${(error as Error).message}`, { cause: error })
      }
    }
    return { source, lowering, sourceSha256, key: wasiProcV3BuildKey(wasiProcV3BuildSource(bytes, lowering), { maxMemoryBytes, lowering }), maxMemoryBytes, build: made.get(id)! }
  })
}

/**
 * Refuse an image whose interpreter or any extension module a run can load has a function over
 * Chronolog's compile budget in what a run compiles (its one-shot build: lowered and metered, which
 * may have twice the blocks of the module): every run that loads it would be refused
 * (`wasi:module_too_complex`), so the build fails first and names the module.
 */
export function auditCompileBudget(builds: readonly Pick<PythonModuleBuildEntry, 'source' | 'build'>[]) {
  for (const { source, build } of builds) assertCompileBudget(build, 'PYTHON_IMAGE_TOO_COMPLEX', source)
}

/**
 * The one-shot builds to ship (from `pythonModuleBuilds`), by build key: the build's file and, in
 * `programs`, its lowering, its source, the source's sha256 and the build's blob root.
 */
export function pythonBuilds(modules: readonly PythonModuleBuildEntry[]) {
  const first = modules[0]
  if (!first) throw new Error('PYTHON_IMAGE_NO_MODULES')
  const { maxMemoryBytes } = first
  const programs: Record<string, { lowering: string; source: string; sourceSha256: string; root: string }> = {}
  const files: Record<string, Uint8Array> = {}
  for (const { source, lowering, sourceSha256, key, build } of modules) {
    if (Object.hasOwn(programs, key)) continue
    files[`${key}.wasm`] = build
    programs[key] = { lowering, source, sourceSha256, root: computeBlobDagHash(build) }
  }
  return { maxMemoryBytes, builder: WASI_PROC_V3_BUILDER, programs: sorted(programs), files }
}

export type PythonImageIndex = import('../packages/wasm-os/src/preinstalled.ts').PythonImageIndex
/** `python.json` as this script writes it: the interpreter's source is always recorded, and builds list their files. */
export type BuiltPythonIndex = PythonImageIndex & { python: { source: { wasmSha256: string } & Record<string, unknown> },
   builds?: { builder: string, files: Record<string, string> } }
export async function buildPythonImage({
  from,
  libraryNames = PYTHON_IMAGE_LIBS,
  wheelhouse = null,
  builds = false,
  bytecode = false,
  audited = false,
}: {
  from: string
  libraryNames?: readonly string[]
  wheelhouse?: string | null
  builds?: boolean
  bytecode?: boolean
  /** The modules' builds are made and checked elsewhere (packages/image). */
  audited?: boolean
}): Promise<{ index: BuiltPythonIndex, files: Map<string, Uint8Array> }> {
  const slot = imageSlot(from)
  wheelhouse ??= existsSync(join(from, 'wheels')) ? join(from, 'wheels') : null
  const house = wheelhouse ? readWheelhouse(wheelhouse) : null
  // What a run compiles, made once: audited, and shipped when `builds`
  const modules = audited ? [] : pythonModuleBuilds(slot, house)
  auditCompileBudget(modules)
  const pythonWasm = slot.files['bin/python3.wasm']
  if (!pythonWasm) throw new Error('PYTHON_IMAGE_MISSING_INTERPRETER')
  const { libs, driverBytecode } = await libraries(libraryNames, { home: from, wasm: pythonWasm }, slot.version, bytecode)
  if (bytecode) Object.assign(slot.files, driverFiles(driverBytecode))
  // site puts every library on the path, so each import and pip see it, from one place.
  slot.files['lib/' + PYTHON_LIBRARIES_PTH] = librariesPth(libraryNames)
  const made = builds ? pythonBuilds(modules) : null
  const files = new Map<string, Uint8Array>()
  const listed = (dir: string, entries: Record<string, Uint8Array>) => Object.fromEntries(Object.entries(sorted(entries)).map(([path, bytes]) => {
    files.set(`${dir}/${path}`, bytes)
    return [path, sha256(bytes)]
  }))
  const index = {
    format: PYTHON_IMAGE_FORMAT,
    python: { dir: PYTHON_DIR, version: slot.version, linking: slot.linking, source: slot.source,
      files: listed(PYTHON_DIR, slot.files) },
    libraries: libs.map(lib => {
      const dir = `${LIBRARIES_DIR}/${lib.name}`
      return { name: lib.name, version: lib.version, dir, wheel: lib.wheel, compiler: lib.compiler, files: listed(dir, lib.files) }
    }),
    ...(house ? { wheelhouse: { dir: WHEELS_DIR, source: house.source, files: listed(WHEELS_DIR, house.files) } } : {}),
    ...(made ? { builds: { dir: BUILDS_DIR, maxMemoryBytes: made.maxMemoryBytes, builder: made.builder, programs: made.programs,
      files: listed(BUILDS_DIR, made.files) } } : {}),
  }
  return { index: (index as BuiltPythonIndex), files }
}

/** The side modules of a `.#autoport.python.sqlite3` output, by path below lib/. */
export function sideModules(dir: string) {
  return Object.fromEntries(walk(join(dir, 'lib')).map(path => [relative(join(dir, 'lib'), path), readFileSync(path)]))
}

/**
 * Put the Chronolog modules as they are in the source, and the side `modules` (path below lib/ ->
 * bytes) with their one-shot builds, into the committed image and its index.
 */
async function refreshDrivers(modules: Record<string, Uint8Array> = {}) {
  const path = join(root, 'python.json')
  const index = JSON.parse(readFileSync(path, 'utf8'))
  const put = (entry: { dir: string; files: Record<string, string> }, name: string, bytes: Uint8Array) => {
    const file = join(root, 'artifacts', entry.dir, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, bytes)
    entry.files = sorted({ ...entry.files, [name]: sha256(bytes) })
  }
  const added = assertSlotBytes(under('lib/', modules))
  const compiled = (await pythonBytecode({ [PYTHON_DIR]: PYTHON_DRIVERS }))[PYTHON_DIR] ?? {}
  for (const [name, bytes] of Object.entries({ ...driverFiles(compiled), ...added })) put(index.python, name, bytes)
  const sides = Object.keys(added).filter(name => name.endsWith('.so'))
  if (index.builds && sides.length) {
    const { maxMemoryBytes } = index.builds
    for (const name of sides) {
      const modBytes = added[name]
      if (!modBytes) continue
      const source = `${index.python.dir}/${name}`
      const sourceSha256 = sha256(modBytes)
      const build = wasiProcV3Build(modBytes, { maxMemoryBytes, lowering: 'side' })
      assertCompileBudget(build, 'PYTHON_IMAGE_TOO_COMPLEX', source)
      const key = wasiProcV3BuildKey(wasiProcV3BuildSource(modBytes, 'side'), { maxMemoryBytes, lowering: 'side' })
      // A module that was here before under the same path takes its build with it.
      for (const [old, program] of Object.entries(index.builds.programs) as [string, { source: string }][]) {
        if (program.source !== source || old === key) continue
        delete index.builds.programs[old]
        delete index.builds.files[`${old}.wasm`]
        rmSync(join(root, 'artifacts', index.builds.dir, `${old}.wasm`), { force: true })
      }
      index.builds.programs = sorted({ ...index.builds.programs, [key]: { lowering: 'side', source, sourceSha256, root: computeBlobDagHash(build) } })
      put(index.builds, `${key}.wasm`, build)
    }
  }
  writeFileSync(path, JSON.stringify(index, null, 1) + '\n')
}

/** Make the one-shot builds anew from the modules the image holds, and name them in its index. */
function refreshBuilds() {
  const path = join(root, 'python.json')
  const index = JSON.parse(readFileSync(path, 'utf8'))
  const held = (entry: { dir: string; files: Record<string, string> }) => ({ files: Object.fromEntries(Object.keys(entry.files).filter(name => /\.(?:wasm|so|whl)$/u.test(name))
    .map(name => [name, readFileSync(join(root, 'artifacts', entry.dir, name))])) })
  const modules = pythonModuleBuilds({ ...held(index.python), linking: index.python.linking }, index.wheelhouse ? held(index.wheelhouse) : null)
  auditCompileBudget(modules)
  const { files, ...made } = pythonBuilds(modules)
  rmSync(join(root, 'artifacts', BUILDS_DIR), { recursive: true, force: true })
  mkdirSync(join(root, 'artifacts', BUILDS_DIR), { recursive: true })
  for (const [name, bytes] of Object.entries(files) as [string, Uint8Array][]) writeFileSync(join(root, 'artifacts', BUILDS_DIR, name), bytes)
  index.builds = { dir: BUILDS_DIR, ...made, files: Object.fromEntries(Object.entries(sorted(files)).map(([name, bytes]) => [name, sha256(bytes)])) }
  writeFileSync(path, JSON.stringify(index, null, 1) + '\n')
  console.log(`${Object.keys(files).length} one-shot builds`)
}

async function main() {
  const { values } = parseArgs({ options: { from: { type: 'string' }, wheelhouse: { type: 'string' }, check: { type: 'boolean', default: false },
    'no-builds': { type: 'boolean', default: false }, drivers: { type: 'boolean', default: false }, builds: { type: 'boolean', default: false },
    sqlite3: { type: 'string' } } })
  if (values.builds) return refreshBuilds()
  if (values.drivers) return refreshDrivers(values.sqlite3 ? sideModules(resolve(values.sqlite3)) : {})
  if (!values.from) throw new Error('PYTHON_IMAGE_SOURCE_MISSING: pass --from <image> (nix build .#autoport.python.image.dynamic)')
  const started = Date.now()
  const { index, files } = await buildPythonImage({ from: resolve(values.from),
    wheelhouse: values.wheelhouse ? resolve(values.wheelhouse) : null, builds: !values['no-builds'], bytecode: true })
  const bytes = [...files.values()].reduce((n, b) => n + b.length, 0)
  console.log(`python ${index.python.version} (${index.python.source.kind}, ${index.python.linking}) and ${index.libraries.length} libraries: ` +
    `${files.size} files, ${(bytes / 2 ** 20).toFixed(1)} MiB in ${Date.now() - started} ms` +
    (index.builds ? `, with ${Object.keys(index.builds.programs).length} one-shot builds` : ''))
  const artifacts = join(root, 'artifacts'), path = join(root, 'python.json')
  const { jobBuilds } = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  const text = JSON.stringify({ ...index, ...(jobBuilds && { jobBuilds }) }, null, 1) + '\n'
  if (values.check) {
    if (readFileSync(path, 'utf8') !== text) throw new Error('PYTHON_IMAGE_INDEX_DRIFT')
    const committed = [PYTHON_DIR, LIBRARIES_DIR, WHEELS_DIR, BUILDS_DIR].filter(dir => existsSync(join(artifacts, dir)))
      .flatMap(dir => walk(join(artifacts, dir))).map(path => relative(artifacts, path))
    const extra = committed.filter(path => !files.has(path))
    if (extra.length) throw new Error(`PYTHON_IMAGE_EXTRA_FILE:${extra[0]}`)
    for (const [path, data] of files) {
      if (!readFileSync(join(artifacts, path)).equals(Buffer.from(data))) throw new Error(`PYTHON_IMAGE_FILE_DRIFT:${path}`)
    }
    console.log('python image matches')
    return
  }
  for (const dir of [PYTHON_DIR, LIBRARIES_DIR, WHEELS_DIR, BUILDS_DIR]) rmSync(join(artifacts, dir), { recursive: true, force: true })
  for (const [path, data] of files) {
    mkdirSync(dirname(join(artifacts, path)), { recursive: true })
    writeFileSync(join(artifacts, path), data)
  }
  writeFileSync(path, text)
}

if (process.argv[1] === import.meta.filename) await main()
