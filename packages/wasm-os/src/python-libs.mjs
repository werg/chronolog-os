// SPDX-License-Identifier: MIT
// The installer opens only immutable files from this checked-in dependency set.
// It never executes a Python installer, build backend or setup script.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'
import pins from './python-libs.json' with { type: 'json' }

/** @import { ContentAddressedStore } from '@chronolog/peer-session/kernel' */
/** @typedef {typeof pins[number] & { source?: string }} PythonPin */
/** @typedef {Record<string, Buffer>} FileBytes Files of an unpacked library, by path. */
/** @typedef {{ name: string, version: string, files: FileBytes, sha256: string }} Wheel */

export const pythonPackages = Object.freeze(Object.fromEntries(pins.map(({ name, version }) => [name, 'python-lib:' + version])))

// Validate the whole archive before compiling sources or writing any CAS nodes.
function wheelExtensions(/** @type {FileBytes} */ files) {
  const paths = []
  for (const [path, data] of Object.entries(files)) {
    if (!/\.(so|pyd|dll|dylib)$/iu.test(path)) continue
    if (!path.endsWith('.so') || data.toString('latin1', 0, 4) !== '\0asm' || !WebAssembly.validate(/** @type {Uint8Array<ArrayBuffer>} */ (data))) { // the cast: never a SharedArrayBuffer view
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

/** @param {ContentAddressedStore} cas @param {Wheel} wheel */
export function putWheelFiles(cas, wheel) {
  return storeWheel(cas, wheel, wheelExtensions(wheel.files))
}

/** @param {ContentAddressedStore} cas @param {Wheel} wheel @param {string[]} paths its Wasm side modules */
async function storeWheel(cas, { name, version, files, sha256 }, paths) {
  const tree = await putTreeDag(cas, files, 'public')
  // Use the canonical blob references already linked from the wheel tree.
  const extensions = paths.length ? { wasmExtensions: paths.map(path => ({
    path, ref: tree.tree.entries[path], sha256: createHash('sha256').update(files[path]).digest('hex'),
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

/** @param {Buffer} bytes @param {PythonPin & { source: string }} pin */
async function pureSource(bytes, pin) {
  const [{ extract }, { validMember }] = await Promise.all([import('tar-stream'), import('./imports.mjs')])
  const archive = extract()
  archive.end(gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 }))
  /** @type {FileBytes} */
  const files = Object.create(null)
  const base = pin.name + '-' + pin.version + '/'
  const prefix = base + pin.source + '/'
  for await (const entry of archive) {
    const { name, type } = entry.header
    if (type !== 'file' || !(name === base + 'LICENSE' || name === base + 'LICENSE.txt' ||
        (name.startsWith(prefix) && name.endsWith('.py')))) {
      entry.resume()
      continue
    }
    const key = name.startsWith(prefix) ? name.slice(prefix.length - /** @type {string} */ (pin.source.split('/').at(-1)).length - 1) : name.slice(base.length)
    if (!validMember(key) || Object.hasOwn(files, key)) throw new Error('PYTHON_SOURCE_PATH')
    /** @type {Buffer[]} */
    const parts = []
    for await (const part of entry) parts.push(/** @type {Buffer} */ (part))
    files[key] = Buffer.concat(parts)
  }
  if (!files[pin.source.split('/').at(-1) + '/__init__.py']) throw new Error('PYTHON_SOURCE_EMPTY')
  return files
}

const compile = String.raw`
import base64, importlib.util as util, json, marshal, struct, sys
if sys.implementation.name != "cpython" or sys.version_info[:2] != (3, 13):
    raise RuntimeError("expected CPython 3.13")
data = json.load(sys.stdin)
files = {}
for path, encoded in sorted(data["files"].items()):
    raw = base64.b64decode(encoded)
    code = compile(raw, "/pkg/" + data["name"] + "/lib/" + path, "exec", dont_inherit=True)
    header = util.MAGIC_NUMBER + struct.pack("<I", 1) + util.source_hash(raw)
    files[util.cache_from_source(path)] = base64.b64encode(header + marshal.dumps(code)).decode()
json.dump({"compiler": sys.version.split()[0], "files": files}, sys.stdout)
`

/**
 * The bytecode of Python sources as the package `name` mounts them below /pkg/<name>/lib: one
 * hash-based, unchecked .pyc each, by path, compiled by the builder's python3.13.
 * @param {string} name
 * @param {Record<string, Uint8Array>} sources by path below lib/
 */
export function pythonBytecode(name, sources) {
  const child = spawnSync('python3.13', ['-I', '-S', '-B', '-c', compile], {
    input: JSON.stringify({ name, files: Object.fromEntries(Object.entries(sources).map(([path, data]) => [path, Buffer.from(data).toString('base64')])) }),
    maxBuffer: 64 * 1024 * 1024, timeout: 120_000,
  })
  if (child.status !== 0) throw new Error('PYTHON_PRECOMPILE_FAILED:' + name + ':' + (child.error?.message ?? child.stderr.toString()))
  const made = /** @type {{ compiler: string, files: Record<string, string> }} */ (JSON.parse(child.stdout.toString()))
  return { compiler: made.compiler, files: Object.fromEntries(Object.entries(made.files).map(([path, data]) => [path, Buffer.from(data, 'base64')])) }
}

/**
 * The files of a pinned library as it is mounted at /pkg/<name>/lib: the wheel's (or the pinned
 * source's) files, checked against the pinned digest, and with `precompile` their bytecode.
 * @param {string} name
 * @param {string} spec `python-lib:<version>`
 * @param {typeof fetch} fetchFn
 * @param {boolean} [precompile]
 */
export async function pythonLibraryFiles(name, spec, fetchFn, precompile) {
  const [{ extractZipEntries }, { download }] = await Promise.all([
    import('./env.mjs'),
    import('./imports.mjs'),
  ])
  const pin = /** @type {PythonPin[]} */ (pins).find(x => x.name === name && spec === 'python-lib:' + x.version)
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
    const source = files[path].toString()
    if (!source.includes('from ctypes import c_long, sizeof') || !source.includes('sizeof(c_long)')) {
      throw new Error('SYMPY_WASI_PATCH_MISMATCH')
    }
    files[path] = Buffer.from(source.replace('from ctypes import c_long, sizeof', 'from struct import calcsize')
      .replace('sizeof(c_long)', "calcsize('@l')"))
  }
  let compiler = null
  if (precompile) {
    const made = pythonBytecode(name, Object.fromEntries(Object.entries(files)
      .filter(([path]) => path.endsWith('.py') && !path.split('/').includes('tests') && !path.split('/').at(-1)?.startsWith('test_'))))
    compiler = made.compiler
    Object.assign(files, made.files)
  }
  return { pin, files, paths, compiler }
}

/**
 * @param {ContentAddressedStore} cas
 * @param {string} name
 * @param {string} spec
 * @param {typeof fetch} fetchFn
 * @param {boolean} [precompile]
 */
export async function putPythonLibrary(cas, name, spec, fetchFn, precompile) {
  const { importLibraryTreeToCas } = await import('./env.mjs')
  const { pin, files, paths, compiler } = await pythonLibraryFiles(name, spec, fetchFn, precompile)
  const { version, url, sha256 } = pin
  const processed = pin.source || precompile || name === 'sympy'
  /** @type {{ ref: string, wasmExtensions?: { path: string, ref: string, sha256: string }[] }} */
  const { ref, wasmExtensions } = processed && !paths.length
    ? await importLibraryTreeToCas(cas, { name, version, files })
    : await storeWheel(cas, { name, version, files, sha256 }, paths)
  return { ref, source: spec, version, url, sha256,
    ...(processed && { compiler }), ...(wasmExtensions && { wasmExtensions }) }
}
