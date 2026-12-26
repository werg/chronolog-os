// SPDX-License-Identifier: MIT
// The installer opens only immutable files from this checked-in dependency set.
// It never executes a Python installer, build backend or setup script.
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'
import pins from './python-libs.json' with { type: 'json' }

import type { ContentAddressedStore } from '@chronolog/peer-session/kernel'
export type PythonPin = typeof pins[number] & { source?: string }
/** Files of an unpacked library, by path. */
export type FileBytes = Record<string, Buffer>
export type Wheel = { name: string, version: string, files: FileBytes, sha256: string }

export const pythonPackages = Object.freeze(Object.fromEntries(pins.map(({ name, version }) => [name, 'python-lib:' + version])))

// Validate the whole archive before compiling sources or writing any CAS nodes.
function wheelExtensions(files: FileBytes) {
  const paths: string[] = []
  for (const [path, data] of Object.entries(files)) {
    if (!/\.(so|pyd|dll|dylib)$/iu.test(path)) continue
    if (!path.endsWith('.so') || data.toString('latin1', 0, 4) !== '\0asm' || !WebAssembly.validate((data as Uint8Array<ArrayBuffer>))) { // the cast: never a SharedArrayBuffer view
      throw new Error('PYPI_NATIVE_EXTENSION')
    }
    paths.push(path)
  }
  for (const [path, data] of Object.entries(files)) {
    if (!path.endsWith('.dist-info/WHEEL')) continue
    const pure = /^Root-Is-Purelib: true\s*$/imu.test(data.toString())
    if (!pure && !(paths.length && /^Root-Is-Purelib: false\s*$/imu.test(data.toString()))) throw new Error('PYPI_NOT_PURE')
  }
  return paths.sort()
}

export function putWheelFiles(cas: ContentAddressedStore, wheel: Wheel) {
  return storeWheel(cas, wheel, wheelExtensions(wheel.files))
}

async function storeWheel(cas: ContentAddressedStore, { name, version, files, sha256 }: Wheel, paths: string[]) {
  const tree = await putTreeDag(cas, files, 'public')
  // Use the canonical blob references already linked from the wheel tree.
  const extensions = paths.length ? { wasmExtensions: paths.map(path => ({
    path, ref: tree.tree.entries[path], sha256: createHash('sha256').update(files[path] ?? '').digest('hex'),
  })) } : {}
  const metadata = { format: 'chronolog-pypi-wheel/v1', name, version, sha256, ...extensions }
  const kind = paths.length ? 'Wasm PIC' : 'Pure-Python'
  const pkg = await putPackageDag(cas, {
    name, version, runtime: 'wasi-proc-v3',
    files: { 'manifest.json': JSON.stringify(metadata) },
    tool: { libRoot: tree.ref, description: `${kind} PyPI wheel ${name}@${version} mounted at /pkg/${name}/lib` },
  }, 'public')
  return { ...pkg, libRoot: tree.ref, sha256, fileCount: Object.keys(files).length, ...extensions }
}

async function pureSource(bytes: Buffer, pin: PythonPin & { source: string }) {
  const [{ extract }, { validMember }] = await Promise.all([import('tar-stream'), import('./imports.ts')])
  const archive = extract()
  archive.end(gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 }))
  const files: FileBytes = Object.create(null)
  const base = pin.name + '-' + pin.version + '/'
  const prefix = base + pin.source + '/'
  for await (const entry of archive) {
    const { name, type } = entry.header
    if (type !== 'file' || !(name === base + 'LICENSE' || name === base + 'LICENSE.txt' ||
        (name.startsWith(prefix) && name.endsWith('.py')))) {
      entry.resume()
      continue
    }
    const key = name.startsWith(prefix) ? name.slice(prefix.length - (pin.source.split('/').at(-1) as string).length - 1) : name.slice(base.length)
    if (!validMember(key) || Object.hasOwn(files, key)) throw new Error('PYTHON_SOURCE_PATH')
    const parts: Buffer[] = []
    for await (const part of entry) parts.push((part as Buffer))
    files[key] = Buffer.concat(parts)
  }
  if (!files[pin.source.split('/').at(-1) + '/__init__.py']) throw new Error('PYTHON_SOURCE_EMPTY')
  return files
}

/**
 * The bytecode of the Python sources that packages mount below /pkg/<name>/lib: one hash-based,
 * unchecked .pyc each, by package and path, compiled by the image's CPython (`interpreter`: another).
 */
export async function pythonBytecode(packages: Record<string, Record<string, Uint8Array>>, interpreter?: import('./python-node.ts').PythonInterpreter): Promise<Record<string, FileBytes>> {
  const { compilePython } = await import('./python-node.ts')
  // __pycache__/<stem>.cpython-313.pyc beside the source, as the interpreter looks for it
  const cached = (path: string) => path.replace(/([^/]*)\.py$/u, '__pycache__/$1.cpython-313.pyc')
  const wanted = Object.entries(packages).flatMap(([name, sources]) =>
    Object.entries(sources).map(([path, source]) => ({ name, path, source, mounted: '/pkg/' + name + '/lib/' + path })))
  const made = await compilePython(Object.fromEntries(wanted.map(item => [item.mounted, item.source])), interpreter)
  const files: Record<string, FileBytes> = Object.fromEntries(Object.keys(packages).map(name => [name, {}]))
  for (const { name, path, mounted } of wanted) {
    const dir = files[name]
    const compiled = made[mounted]
    if (dir && compiled !== undefined) dir[cached(path)] = compiled
  }
  return files
}

/** The files of a library that get bytecode: its Python sources outside tests. */
export const compiledSources = (files: FileBytes) => Object.fromEntries(Object.entries(files)
  .filter(([path]) => path.endsWith('.py') && !path.split('/').includes('tests') && !path.split('/').at(-1)?.startsWith('test_')))

/**
 * The files of pinned libraries as each is mounted at /pkg/<name>/lib: the wheel's (or the pinned
 * source's) files, checked against the pinned digest.
 */
async function sourceFiles(name: string, spec: string, fetchFn: typeof fetch) {
  const [{ extractZipEntries }, { download }] = await Promise.all([
    import('./env.ts'),
    import('./imports.ts'),
  ])
  const pin = (pins as PythonPin[]).find(x => x.name === name && spec === 'python-lib:' + x.version)
  if (!pin) throw new Error('PYTHON_LIBRARY_UNKNOWN:' + name)
  const { url, sha256 } = pin
  const bytes = await download(url, fetchFn)
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('PYTHON_LIBRARY_HASH:' + name)
  const files = pin.source ? await pureSource(bytes, { ...pin, source: pin.source }) : extractZipEntries(bytes)
  const paths = pin.source ? [] : wheelExtensions(files)
  // CPython WASI has struct but no FFI. SymPy only needs the native C long
  // width to compute LONG_MAX in this module. Keep the upstream digest above.
  if (name === 'sympy') {
    const path = 'sympy/external/gmpy.py'
    const raw = files[path]
    if (raw === undefined) throw new Error('SYMPY_WASI_PATCH_MISMATCH')
    const source = raw.toString()
    if (!source.includes('from ctypes import c_long, sizeof') || !source.includes('sizeof(c_long)')) {
      throw new Error('SYMPY_WASI_PATCH_MISMATCH')
    }
    files[path] = Buffer.from(source.replace('from ctypes import c_long, sizeof', 'from struct import calcsize')
      .replace('sizeof(c_long)', "calcsize('@l')"))
  }
  return { pin, files, paths }
}

/**
 * Pinned libraries' files by name (see `sourceFiles`), and with `precompile` their bytecode, all
 * compiled in one run.
 */
export async function pythonLibraryFiles(libraries: [name: string, spec: string][], fetchFn: typeof fetch, precompile?: boolean) {
  const out: ({ name: string } & Awaited<ReturnType<typeof sourceFiles>>)[] = []
  for (const [name, spec] of libraries) out.push({ name, ...await sourceFiles(name, spec, fetchFn) })
  if (precompile) {
    const made = await pythonBytecode(Object.fromEntries(out.map(({ name, files }) => [name, compiledSources(files)])))
    for (const { name, files } of out) Object.assign(files, made[name])
  }
  return out
}

/**
 * Store pinned libraries, by name, as lock entries. With `precompile` each carries its bytecode and
 * names the compiler (the image's CPython version).
 */
export async function putPythonLibraries(cas: ContentAddressedStore, libraries: [name: string, spec: string][], fetchFn: typeof fetch, precompile?: boolean) {
  const { importLibraryTreeToCas } = await import('./env.ts')
  const compiler = precompile && libraries.length ? await pythonCompilerVersion() : null
  return Promise.all((await pythonLibraryFiles(libraries, fetchFn, precompile)).map(async ({ name, pin, files, paths }) => {
    const { version, url, sha256 } = pin
    const processed = pin.source || precompile || name === 'sympy'
    const { ref, wasmExtensions }: { ref: string, wasmExtensions?: { path: string, ref: string, sha256: string }[] } = processed && !paths.length
      ? await importLibraryTreeToCas(cas, { name, version, files })
      : await storeWheel(cas, { name, version, files, sha256 }, paths)
    return ([name, { ref, source: 'python-lib:' + version, version, url, sha256,
      ...(processed && { compiler }), ...(wasmExtensions && { wasmExtensions }) }] as const)
  })).then(Object.fromEntries)
}

async function pythonCompilerVersion() {
  const [{ PREINSTALLED_DIR }, { readFile }, { join }] = await Promise.all([import('./os.ts'), import('node:fs/promises'), import('node:path')])
  return (JSON.parse(await readFile(join(PREINSTALLED_DIR, 'python.json'), 'utf8')).python.version as string)
}
