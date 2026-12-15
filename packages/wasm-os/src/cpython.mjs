// SPDX-License-Identifier: MIT
// Host-side builder. No network, toolchain or native imports enter the guest.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { extractZipEntries } from './env.mjs'

export const CPYTHON_WASI = Object.freeze({
  version: '3.13.17',
  url: 'https://github.com/brettcannon/cpython-wasi-build/releases/download/v3.13.17/python-3.13.17-wasi_sdk-24.zip',
  sha256: 'ceec2512d4bf2d2377a4791603e9879329c9b6aa0e7514a19ef827cdefe3b274',
})

// The SDK build includes over 20 MiB of DWARF. Strip custom sections at packaging
// time, before hashing or chunking. The regular WASI instrumenter drops them too.
export function stripCustomSections(wasm) {
  const parts = [wasm.subarray(0, 8)]
  for (let pos = 8; pos < wasm.length;) {
    const start = pos
    const id = wasm[pos++]
    let size = 0
    for (let shift = 0; ; shift += 7) {
      if (shift > 28 || pos === wasm.length) throw new Error('CPYTHON_WASM_SECTION')
      const b = wasm[pos++]
      size += (b & 127) * 2 ** shift
      if ((b & 128) === 0) break
    }
    pos += size
    if (pos > wasm.length) throw new Error('CPYTHON_WASM_SECTION')
    if (id !== 0) parts.push(wasm.subarray(start, pos))
  }
  const result = Buffer.concat(parts)
  if (!WebAssembly.validate(result)) throw new Error('CPYTHON_WASM_INVALID')
  return result
}

const leb = (bytes, pos) => {
  let value = 0
  for (let shift = 0; ; shift += 7) {
    if (shift > 28 || pos >= bytes.length) throw new Error('CPYTHON_WASM_SECTION')
    const b = bytes[pos++]
    value += (b & 127) * 2 ** shift
    if ((b & 128) === 0) return [value, pos]
  }
}
const uleb = n => { const out = []; do { let b = n & 127; n = Math.floor(n / 128); if (n) b |= 128; out.push(b) } while (n); return out }

/**
 * Export the function the name section calls `name` as `exportName` (unchanged when it is already
 * exported or has no such function). CPython's libc `raise` is exported this way so that a job
 * delivers SIGINT to its handler (`WASM_CONTINUATION_SIGNAL_EXPORT` of Chronolog's resumable compiler).
 */
export function exportNamedFunction(wasm, name, exportName = name) {
  const sections = []
  let index = null
  for (let pos = 8; pos < wasm.length;) {
    const start = pos
    const id = wasm[pos++]
    const [size, body] = leb(wasm, pos)
    pos = body + size
    if (pos > wasm.length) throw new Error('CPYTHON_WASM_SECTION')
    sections.push({ id, start, body, end: pos })
    if (id !== 0) continue
    const [nameLen, at] = leb(wasm, body)
    if (Buffer.from(wasm.subarray(at, at + nameLen)).toString('utf8') !== 'name') continue
    for (let sub = at + nameLen; sub < pos;) {
      const kind = wasm[sub++]
      const [len, data] = leb(wasm, sub)
      sub = data + len
      if (kind !== 1) continue
      let [count, p] = leb(wasm, data)
      for (; count > 0; count--) {
        let idx, n
        ;[idx, p] = leb(wasm, p)
        ;[n, p] = leb(wasm, p)
        if (Buffer.from(wasm.subarray(p, p + n)).toString('utf8') === name) index ??= idx
        p += n
      }
    }
  }
  if (index === null) return wasm
  const exports = sections.find(s => s.id === 7)
  if (!exports) throw new Error('CPYTHON_WASM_EXPORTS')
  let [count, p] = leb(wasm, exports.body)
  const entries = p
  for (let i = 0; i < count; i++) {
    let n
    ;[n, p] = leb(wasm, p)
    if (Buffer.from(wasm.subarray(p, p + n)).toString('utf8') === exportName) return wasm
    p += n + 1
    ;[, p] = leb(wasm, p)
  }
  const label = Buffer.from(exportName, 'utf8')
  const body = Buffer.concat([Buffer.from(uleb(count + 1)), wasm.subarray(entries, exports.end),
    Buffer.from(uleb(label.length)), label, Buffer.from([0, ...uleb(index)])])
  const result = Buffer.concat([wasm.subarray(0, exports.start), Buffer.from([7, ...uleb(body.length)]), body, wasm.subarray(exports.end)])
  if (!WebAssembly.validate(result)) throw new Error('CPYTHON_WASM_INVALID')
  return result
}

// The build interpreter only compiles the pinned upstream library. Hash-based
// bytecode and fixed guest paths exclude the builder's timestamps and paths.
const precompileScript = String.raw`
import importlib.util as util, io, marshal, struct, sys, zipfile
if sys.implementation.name != 'cpython' or sys.version_info[:2] != (3, 13):
    raise RuntimeError("expected CPython 3.13")
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as source:
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w') as dest:
        def write(name, data):
            dest.writestr(zipfile.ZipInfo(name), data, compress_type=zipfile.ZIP_DEFLATED)
        if len(sys.argv) > 1:
            write('LICENSE', source.read('LICENSE'))
            write('python3.13/chronolog.py', sys.argv[1])
            for name in sorted(source.namelist()):
                if name.startswith('lib/') and not name.endswith('/'):
                    write(name[4:], source.read(name))
        else:
            write('compiler', sys.version.split()[0])
        for path in sorted(source.namelist()):
            if not path.startswith('lib/python3.13/') or not path.endswith('.py'):
                continue
            data = source.read(path)
            code = compile(data, '/pkg/python3/' + path, 'exec', dont_inherit=True)
            header = util.MAGIC_NUMBER + struct.pack('<I', 1) + util.source_hash(data)
            write(util.cache_from_source(path[4:]), header + marshal.dumps(code))
    sys.stdout.buffer.write(out.getvalue())
`

function compileStdlib(archive, oci = false) {
  const child = spawnSync('python3.13', ['-I', '-S', '-B', '-c', precompileScript, ...(oci ? [bridge] : [])], {
    input: archive, maxBuffer: 32 * 1024 * 1024, timeout: 120_000,
  })
  if (child.status !== 0) throw new Error('CPYTHON_PRECOMPILE_FAILED: ' + (child.error?.message ?? child.stderr.toString()))
  if (oci) return child.stdout
  const files = extractZipEntries(child.stdout)
  const compiler = files.compiler.toString('utf8')
  delete files.compiler
  return { compiler, files }
}

const bridge = `"""Chronolog from Python: files, SQL, log queries and HTTP.

sql, execute, query, http and link go through /dev/chronolog, which any program can use: open it
read-write, write one JSON request {"call", "topic", "request"} and a newline, and read the
answer to the end: {"value": ...} or {"error": code} and a newline (for http, the line and
then the response bytes). Each call opens the device anew. The calls are charged and
permitted as the chronolog_proc imports are.
"""
import os

DEVICE = '/dev/chronolog'


class ChronologError(RuntimeError):
    """A refused call; args[0] is its code (for example db:invalid_topic or http:denied)."""


def _exchange(payload):
    """Write one request to a newly opened device and read its whole answer."""
    import json
    data = json.dumps(payload, separators=(',', ':')).encode('utf-8') + b'\\n'
    fd = os.open(DEVICE, os.O_RDWR)
    try:
        view = memoryview(data)
        while view:
            view = view[os.write(fd, view):]
        parts = []
        while True:
            try:
                part = os.read(fd, 1 << 20)
            except BlockingIOError:
                # An http answer before its receipt: the process waits here and reads again.
                continue
            if not part:
                break
            parts.append(part)
    finally:
        os.close(fd)
    return b''.join(parts)


def _value(line):
    import json
    reply = json.loads(line)
    if not isinstance(reply, dict) or ('error' in reply) == ('value' in reply):
        raise ChronologError('chronolog:invalid_answer')
    if 'error' in reply:
        raise ChronologError(reply['error'])
    return reply['value']


def call(name, topic, request=None):
    """One call, as its import makes it: the answer's value, or ChronologError(code)."""
    return _value(_exchange({'call': name, 'topic': topic, 'request': request}))


class Response:
    """An HTTP response from the receipt the owner's device recorded."""

    def __init__(self, status, headers, content):
        self.status, self.headers, self.content = status, headers, content

    def __repr__(self):
        return f'<chronolog.Response {self.status} {len(self.content)} bytes>'


def http(url, method='GET', body=None):
    """Fetch through the owner's HTTP egress: the owner approves the origin once, and the
    receipt makes every replica read the same bytes. Only https, at most 8 MiB. A process
    waits for the receipt; a one-shot run cannot (chronolog:unavailable). Raises
    ChronologError('http:<code>') when the request was denied or failed."""
    request = {'method': method, 'url': url}
    if body is not None:
        request['body'] = body
    raw = _exchange({'call': 'http', 'request': request})
    head, newline, content = raw.partition(b'\\n')
    value = _value(head)
    if not newline or not isinstance(value, dict) or len(content) != value.get('length'):
        raise ChronologError('http:truncated')
    return Response(value['status'], value.get('headers') or {}, content)


def link(source, target):
    """Make every file below the package directory source (/pkg/<package>/<dir>) a file below
    the drive directory target (/mnt/<dir>) without copying it: the drive names each file's
    blob, and the step stages them as one command. A later write of the same path wins. Only a
    process can (chronolog:unavailable in a one-shot run). Returns the number of files."""
    return call('link', None, {'from': source, 'to': target})['files']


def sql(query, params=(), topic='db'):
    """Read: the result of one SQL query, {"columns": [...], "rows": [[...], ...]}."""
    return call('sql_query', topic, {'sql': query, 'params': list(params)})


def execute(query, params=(), topic='db'):
    """Write: stage one SQL statement; it applies with the command's fact."""
    call('sql_exec', topic, {'statements': [{'sql': query, 'params': list(params)}]})
    return True


def query(topic, request=None):
    """A query of any topic, as the topic answers it."""
    return call('log_query', topic, request)


def read_file(path):
    with open(path, 'rb') as source:
        return source.read()


def write_file(path, data):
    if isinstance(data, str):
        data = data.encode('utf-8')
    with open(path, 'wb') as target:
        return target.write(data)


def sha256(data):
    import hashlib
    return hashlib.sha256(data.encode('utf-8') if isinstance(data, str) else data).hexdigest()


listdir = os.listdir
exists = os.path.exists
`

// The IPython session driver imports IPython only when used. Mount the pinned
// IPython libraries (the python preset does) to run `python3 -m chronolog_ipython`.
const ipythonDriver = readFileSync(new URL('./chronolog_ipython.py', import.meta.url))
// The notebook kernel (`python3 -m chronolog_kernel`, notebook-kernel.mjs) uses
// IPython when it is mounted and the standard library otherwise.
const kernelDriver = readFileSync(new URL('./chronolog_kernel.py', import.meta.url))
// The release is built without zlib, which pip needs for wheels and compressed responses. An
// interpreter image that builds zlib in (nix-autoport/python/cpython.nix) needs no fallback.
const zlibFallback = readFileSync(new URL('./python-zlib.py', import.meta.url))

function openCPythonArchive(archive) {
  if (!(archive instanceof Uint8Array) || createHash('sha256').update(archive).digest('hex') !== CPYTHON_WASI.sha256) {
    throw new Error('CPYTHON_ARCHIVE_DIGEST_MISMATCH')
  }
  return extractZipEntries(archive)
}

/**
 * The interpreter of the pinned release as /pkg/python3 ships it, and a job build's source: libc
 * `raise` exported (for Ctrl-C), then custom sections stripped.
 */
export function cpythonWasm(archive) {
  return stripCustomSections(exportNamedFunction(openCPythonArchive(archive)['python.wasm'], 'raise'))
}

const source = name => readFileSync(new URL(name, import.meta.url))

/**
 * The Chronolog modules every /pkg/python3 adds to its standard library, by path below lib/: the
 * chronolog module, the IPython and kernel drivers, pip's adapter, the site hook that loads it
 * (and fills in os.getuid), and mmap, which WASI builds leave out.
 */
export const PYTHON_DRIVERS = Object.freeze({
  'python3.13/chronolog.py': bridge, 'python3.13/chronolog_ipython.py': ipythonDriver, 'python3.13/chronolog_kernel.py': kernelDriver,
  'python3.13/chronolog_pip.py': source('./chronolog_pip.py'), 'python3.13/sitecustomize.py': source('./sitecustomize.py'),
  'python3.13/mmap.py': source('./python-mmap.py'),
})

/** Where site finds the image's libraries: one `.pth` in /pkg/python3's site-packages. */
export const PYTHON_LIBRARIES_PTH = 'python3.13/site-packages/chronolog-image.pth'

/**
 * The `.pth` that puts each library mount (/pkg/<name>/lib) on every Python's path, after the
 * standard library and the user site (where pip installs), so importlib.metadata and pip see the
 * libraries' dist-info as installed.
 */
export function librariesPth(names) {
  return Buffer.from(['# The image\'s Python libraries, each mounted at /pkg/<name>/lib.',
    ...[...new Set(names)].sort().map(name => `/pkg/${name}/lib`), ''].join('\n'))
}

/**
 * The library of the pinned release as /pkg/python3/lib holds it: the standard library, with
 * `precompile` its bytecode (from the builder's python3.13, named in `compiler`), the drivers,
 * and a pure-Python zlib in place of the one the release leaves out.
 */
export function cpythonLib(archive, { precompile = false } = {}) {
  const files = openCPythonArchive(archive)
  const lib = Object.fromEntries(Object.entries(files)
    .filter(([path]) => path.startsWith('lib/'))
    .map(([path, bytes]) => [path.slice(4), bytes]))
  const compiled = precompile ? compileStdlib(archive) : null
  if (compiled) Object.assign(lib, compiled.files)
  Object.assign(lib, PYTHON_DRIVERS, { 'python3.13/zlib.py': zlibFallback })
  return { lib, compiler: compiled?.compiler ?? null, license: files.LICENSE }
}

/** The OCI mirror serves the same stripped command with a standalone library and license. */
export function buildCPythonOciLayers(archive) {
  const files = openCPythonArchive(archive)
  return { wasm: stripCustomSections(files['python.wasm']), library: compileStdlib(archive, true) }
}

/**
 * Turn a pinned CPython WASI release ZIP into an immutable /pkg/python3 package.
 * Mount the returned ref as python3. Libraries are names of additional /pkg mounts.
 * Set precompile explicitly on builders with python3.13 to cache pure stdlib bytecode.
 */
export async function putCPythonWasiPackage(cas, { archive, libraries = [], precompile = false, name = 'python3' } = {}) {
  if (!['python3', 'cpython'].includes(name)) throw new Error('CPYTHON_MOUNT_INVALID')
  const files = openCPythonArchive(archive)
  if (!Array.isArray(libraries) || libraries.some(name => typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(name))) {
    throw new Error('CPYTHON_LIBRARY_NAME')
  }
  const wasm = cpythonWasm(archive)
  const { lib, compiler } = cpythonLib(archive, { precompile })
  if (libraries.length > 0) lib[PYTHON_LIBRARIES_PTH] = librariesPth(libraries)
  const tree = await putTreeDag(cas, lib, 'public')
  const entry = 'bin/python3.wasm'
  const runtime = 'wasi-proc-v3'
  const pkg = await putPackageDag(cas, {
    name, version: CPYTHON_WASI.version, runtime,
    files: {
      [entry]: wasm, LICENSE: files.LICENSE,
      'source.json': JSON.stringify({ ...CPYTHON_WASI, compiler }),
    },
    wasm: { entry, abi: runtime },
    tool: {
      bin: { python3: entry, py: entry, [name]: entry },
      libRoot: tree.ref,
      description: 'CPython 3.13 WASI with immutable standard library and Chronolog file helpers',
      env: {
        ...(libraries.includes('pytest') ? { PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1', PYTEST_ADDOPTS: '-p no:faulthandler -p no:cacheprovider --capture=sys' } : {}),
        PYTHONHOME: '/pkg/python3',
        PYTHONPATH: ['/pkg/python3/lib/python3.13', ...new Set(libraries.map(name => '/pkg/' + name + '/lib'))].join(':'),
        PYTHONDONTWRITEBYTECODE: '1', PYTHONHASHSEED: '0', PYTHONUTF8: '1', PYTHONNOUSERSITE: '1',
      },
    },
  }, 'public')
  return { ...pkg, libRoot: tree.ref, wasmBytes: wasm.byteLength, compiler }
}
