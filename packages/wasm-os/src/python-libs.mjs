// SPDX-License-Identifier: MIT
// The installer opens only immutable files from this checked-in dependency set.
// It never executes a Python installer, build backend or setup script.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import pins from './python-libs.json' with { type: 'json' }

export const pythonPackages = Object.freeze(Object.fromEntries(pins.map(({ name, version }) => [name, 'python-lib:' + version])))

async function pureSource(bytes, pin) {
  const [{ extract }, { validMember }] = await Promise.all([import('tar-stream'), import('./imports.mjs')])
  const archive = extract()
  archive.end(gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 }))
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
    const key = name.startsWith(prefix) ? name.slice(prefix.length - pin.source.split('/').at(-1).length - 1) : name.slice(base.length)
    if (!validMember(key) || Object.hasOwn(files, key)) throw new Error('PYTHON_SOURCE_PATH')
    const parts = []
    for await (const part of entry) parts.push(part)
    files[key] = Buffer.concat(parts)
  }
  if (!files[pin.source.split('/').at(-1) + '/__init__.py']) throw new Error('PYTHON_SOURCE_EMPTY')
  return files
}

const compile = String.raw`
import base64, importlib.util as util, io, json, marshal, struct, sys, zipfile
if sys.implementation.name != "cpython" or sys.version_info[:2] != (3, 13):
    raise RuntimeError("expected CPython 3.13")
data = json.load(sys.stdin)
out = io.BytesIO()
with zipfile.ZipFile(out, "w") as dest:
    for path, encoded in sorted(data["files"].items()):
        raw = base64.b64decode(encoded)
        code = compile(raw, "/pkg/" + data["name"] + "/lib/" + path, "exec", dont_inherit=True)
        header = util.MAGIC_NUMBER + struct.pack("<I", 1) + util.source_hash(raw)
        dest.writestr(util.cache_from_source(path), header + marshal.dumps(code))
    dest.writestr("compiler", sys.version.split()[0])
sys.stdout.buffer.write(out.getvalue())
`

export async function putPythonLibrary(cas, name, spec, fetchFn, precompile) {
  const [{ extractZipEntries, importLibraryTreeToCas, importPyPiWheelToCas }, { download }] = await Promise.all([
    import('./env.mjs'),
    import('./imports.mjs'),
  ])
  const pin = pins.find(x => x.name === name && spec === 'python-lib:' + x.version)
  if (!pin) throw new Error('PYTHON_LIBRARY_UNKNOWN:' + name)
  const { version, url, sha256 } = pin
  const bytes = await download(url, fetchFn)
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('PYTHON_LIBRARY_HASH:' + name)
  if (!pin.source && !precompile && name !== 'sympy') {
    const { ref } = await importPyPiWheelToCas(cas, { name, version, wheelBytes: bytes, expectedSha256: sha256 })
    return { ref, source: spec, version, url, sha256 }
  }
  const files = pin.source ? await pureSource(bytes, pin) : extractZipEntries(bytes)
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
    const sources = Object.entries(files)
      .filter(([path]) => path.endsWith('.py') && !path.split('/').includes('tests') && !path.split('/').at(-1).startsWith('test_'))
      .map(([path, data]) => [path, data.toString('base64')])
    const child = spawnSync('python3.13', ['-I', '-S', '-B', '-c', compile], {
      input: JSON.stringify({ name, files: Object.fromEntries(sources) }), maxBuffer: 64 * 1024 * 1024, timeout: 120_000,
    })
    if (child.status !== 0) throw new Error('PYTHON_PRECOMPILE_FAILED:' + name + ':' + (child.error?.message ?? child.stderr.toString()))
    const pyc = extractZipEntries(child.stdout)
    compiler = pyc.compiler.toString()
    delete pyc.compiler
    Object.assign(files, pyc)
  }
  const { ref } = await importLibraryTreeToCas(cas, { name, version, files })
  return { ref, source: spec, version, url, sha256, compiler }
}
