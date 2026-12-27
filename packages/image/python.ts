// SPDX-License-Identifier: MIT
// The image's Python (python.json, which pythonImagePackages of packages/wasm-os/src/preinstalled.ts reads), below artifacts/:
//   python3/             the interpreter, its standard library and C headers, from an interpreter image (packages/nix-autoport/python,
//                        `mkImage`), with Chronolog's modules in lib/python3.13. `python-image.json` there names the sources it was built from
//   python-libs/<name>/  the pinned pure libraries (python-libs.json), from $CHRONOLOG_WHEEL_CACHE when set
//   python-wheels/       the wheelhouse, mounted at /pkg/wheels: pip installs from it offline and before it asks PyPI
//   python-builds/, python-job-builds/   the interpreter and each extension module ready to load, by the key a run asks for them by
// The interpreter that ships compiles the bytecode, with hash-based .pyc files, so the same sources give the same bytes.
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { WASI_PROC_V3_BUILDER } from '@chronolog/materializer'
import { librariesPth, PYTHON_DRIVERS, PYTHON_LIBRARIES_PTH } from '../wasm-os/src/cpython.ts'
import { PYTHON_IMAGE_LIBS } from '../wasm-os/src/jobs.ts'
import { PYTHON_IMAGE_FORMAT, type PythonImageIndex } from '../wasm-os/src/preinstalled.ts'
import { PYTHON_LIMITS } from '../wasm-os/src/program-forms.ts'
import { compiledSources, pythonBytecode, pythonLibraryFiles, pythonPackages } from '../wasm-os/src/python-libs.ts'
import { shippedInterpreter } from '../wasm-os/src/python-wasm.ts'

const PYTHON_DIR = 'python3', LIBRARIES_DIR = 'python-libs', WHEELS_DIR = 'python-wheels'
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

/**
 * Refuse a slot file that is not bytes (`PYTHON_IMAGE_FILE_NOT_BYTES:<path>`): a string is written
 * to disk whole, but a reader that copies it into a Uint8Array gets nothing, so the module would
 * ship empty.
 */
function assertSlotBytes<T extends Record<string, unknown>>(files: T): T {
  for (const [path, bytes] of Object.entries(files)) {
    if (!(bytes instanceof Uint8Array)) throw new Error(`PYTHON_IMAGE_FILE_NOT_BYTES:${path}`)
  }
  return files
}

/** The slot from an interpreter image (bin/python3.wasm, lib/python3.13/, python-image.json, and include/python3.13/ when it has one). */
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
  const files: Record<string, Buffer> = { 'bin/python3.wasm': shippedInterpreter(readFileSync(join(dir, 'bin/python3.wasm'))) }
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

const WHEELHOUSE_FORMAT = 'chronolog-wheelhouse/v1'
const WHEEL_NAME = /^[A-Za-z0-9_.]+-[^/-]+(-[^/-]+)?-[^/-]+-[^/-]+-[^/-]+\.whl$/u

/**
 * A wheelhouse (`autoport.python.wheelhouse`), copied as it is: `wheelhouse.json` (its pins), each wheel and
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

/** `python.json` as it is written here: the interpreter's source is always recorded. */
type BuiltPythonIndex = PythonImageIndex & { python: { source: { wasmSha256: string } & Record<string, unknown> } }

/** The index, without the forms of the modules (`pythonForms`), and every file by its path below artifacts/. */
export async function buildPythonImage({ from, wheelhouse, libraryNames = PYTHON_IMAGE_LIBS, bytecode = false }: {
  from: string, wheelhouse?: string, libraryNames?: readonly string[], bytecode?: boolean }): Promise<{ index: BuiltPythonIndex, files: Map<string, Uint8Array> }> {
  const slot = imageSlot(from), house = wheelhouse === undefined ? null : readWheelhouse(wheelhouse)
  const { libs, driverBytecode } = await libraries(libraryNames, { home: from, wasm: slot.files['bin/python3.wasm']! }, slot.version, bytecode)
  if (bytecode) Object.assign(slot.files, under('lib/', driverBytecode))
  // site puts every library on the path, so each import and pip see it, from one place.
  slot.files['lib/' + PYTHON_LIBRARIES_PTH] = librariesPth(libraryNames)
  const files = new Map<string, Uint8Array>()
  const listed = (dir: string, entries: Record<string, Uint8Array>) => Object.fromEntries(Object.entries(sorted(entries)).map(([path, bytes]) => {
    files.set(`${dir}/${path}`, bytes)
    return [path, sha256(bytes)]
  }))
  const index = {
    format: PYTHON_IMAGE_FORMAT,
    python: { dir: PYTHON_DIR, version: slot.version, linking: slot.linking, source: slot.source, files: listed(PYTHON_DIR, slot.files) },
    libraries: libs.map(lib => {
      const dir = `${LIBRARIES_DIR}/${lib.name}`
      return { name: lib.name, version: lib.version, dir, wheel: lib.wheel, compiler: lib.compiler, files: listed(dir, lib.files) }
    }),
    ...(house ? { wheelhouse: { dir: WHEELS_DIR, source: house.source, files: listed(WHEELS_DIR, house.files) } } : {}),
  }
  return { index: index as BuiltPythonIndex, files }
}

type Form = { source: string, sourceSha256: string, root: string }

/**
 * Puts the forms prepare.ts made below `out`/artifacts/, and gives the `builds` and `jobBuilds` of python.json: of the interpreter
 * (`build`), and of the extension modules of each folder: a wheel's, or the interpreter's own. An interpreter package pins them by
 * key (`tool.builds`), so a first `import numpy` on any device takes the form instead of making it.
 */
export function pythonForms({ build, modules }: { build: string, modules: readonly { prepared: string, wheel?: string }[] }, out: string) {
  const read = <T>(...path: string[]) => JSON.parse(readFileSync(join(...path), 'utf8')) as T
  const part = <T>(dir: string) => {
    const programs: Record<string, T> = {}, files: Record<string, string> = {}
    mkdirSync(join(out, 'artifacts', dir), { recursive: true })
    return {
      add(key: string, program: T, from: Record<string, string>) {
        if (Object.hasOwn(programs, key)) return
        programs[key] = program
        for (const [name, path] of Object.entries(from)) {
          copyFileSync(path, join(out, 'artifacts', dir, name))
          files[name] = sha256(readFileSync(path))
        }
      },
      index: () => ({ programs: sorted(programs), files: sorted(files) }),
    }
  }
  const builds = part<Form & { lowering: string }>('python-builds'), jobBuilds = part<Form>('python-job-builds')
  for (const [key, { sourceHash, root }] of Object.entries(read<Record<string, { sourceHash: string, root: string }>>(build, 'json'))) {
    builds.add(key, { lowering: 'main', source: `${PYTHON_DIR}/bin/python3.wasm`, sourceSha256: sourceHash, root }, { [`${key}.wasm`]: join(build, 'wasm') })
  }
  for (const { prepared, wheel } of modules) {
    const file = wheel === undefined ? undefined : readdirSync(wheel).find(name => name.endsWith('.whl'))
    const place = file === undefined ? `${PYTHON_DIR}/lib/` : `${WHEELS_DIR}/${file}!`
    const made = read<{ builds: Record<string, Form>, jobBuilds: Record<string, Form> }>(prepared, 'index.json')
    for (const [key, form] of Object.entries(made.builds)) builds.add(key, { lowering: 'side', ...form, source: place + form.source }, { [`${key}.wasm`]: join(prepared, 'builds', `${key}.wasm`) })
    for (const [key, form] of Object.entries(made.jobBuilds)) {
      jobBuilds.add(key, { ...form, source: place + form.source }, Object.fromEntries(['wasm', 'json'].map(type => [`${key}.${type}`, join(prepared, 'job-builds', `${key}.${type}`)])))
    }
  }
  return {
    builds: { dir: 'python-builds', maxMemoryBytes: PYTHON_LIMITS.maxMemoryBytes, builder: WASI_PROC_V3_BUILDER, ...builds.index() },
    jobBuilds: { dir: 'python-job-builds', ...jobBuilds.index() },
  }
}
