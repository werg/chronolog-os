// SPDX-License-Identifier: MIT
// Runs inside the Nix build of `autoport.python.image.<name>`: links CPython with a set of
// `python-extension` outputs into one interpreter, and lays out the files it imports.
//
//   bin/python3.wasm           the interpreter; every extension module is a built-in module,
//                              listed in the inittab under its dotted name
//   lib/python3.13/            the standard library and site-packages/, each .py with hash-based
//                              bytecode compiled for its guest path under /pkg/python3
//   python-image.json          chronolog-python-image/v1: modules, packages, sizes, exception profile
//
// The link line is CPython's own (from its sysconfigdata), with config.c regenerated and the
// extension objects and the C++ runtime added. `--entry` replaces python.o (main) with another
// object, e.g. a reactor entry; `--ldflag` adds linker arguments for it.
// Zero npm dependencies: Nix runs it with plain Node 24.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { walk } from './collect.mjs'

export const IMAGE_FORMAT = 'chronolog-python-image/v1'
export const GUEST_PREFIX = '/pkg/python3'
const PY = 'python3.13'
const CONFIG = `lib/${PY}/config-3.13-wasm32-wasi`
// Build inputs, not runtime files: headers, Cython and C sources, stubs, static libraries.
const BUILD_ONLY = /\.(?:h|hpp|c|cc|cpp|pxd|pyx|pxi|pyi|a|pc|cmake)$/u
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/** config.c with one inittab entry per module, sorted by name. */
export function inittab(configC, modules) {
  const sorted = [...modules].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  for (let i = 1; i < sorted.length; i++) if (sorted[i].name === sorted[i - 1].name) throw new Error(`IMAGE_DUPLICATE_MODULE:${sorted[i].name}`)
  const m1 = '/* -- ADDMODULE MARKER 1 -- */'
  const m2 = '/* -- ADDMODULE MARKER 2 -- */'
  if (configC.split(m1).length !== 2 || configC.split(m2).length !== 2) throw new Error('IMAGE_CONFIG_MARKERS')
  const decls = sorted.map(m => `extern PyObject* ${m.symbol}(void);\n`).join('')
  const entries = sorted.map(m => `    {${JSON.stringify(m.name)}, ${m.symbol}},\n`).join('')
  return configC.replace(m1, decls + m1).replace(m2, entries + m2)
}

/** Whether a linked module has a tag section (it throws or catches). */
export function hasTagSection(bytes) {
  for (let pos = 8; pos < bytes.length;) {
    const id = bytes[pos++]
    let size = 0, shift = 0, b
    do { b = bytes[pos++]; size += (b & 0x7f) * 2 ** shift; shift += 7 } while (b & 0x80)
    if (id === 13) return true
    pos += size
  }
  return false
}

const PRECOMPILE = String.raw`
import importlib.util as util, json, marshal, os, struct, sys
root, guest = sys.argv[1], sys.argv[2]
errors = []
for dirpath, dirnames, filenames in os.walk(root):
    dirnames.sort()
    for name in sorted(filenames):
        if not name.endswith('.py'):
            continue
        path = os.path.join(dirpath, name)
        rel = os.path.relpath(path, root)
        with open(path, 'rb') as f:
            data = f.read()
        try:
            code = compile(data, guest + '/' + rel, 'exec', dont_inherit=True)
        except (SyntaxError, ValueError) as e:
            errors.append(rel)
            continue
        out = util.cache_from_source(path)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with open(out, 'wb') as f:
            f.write(util.MAGIC_NUMBER + struct.pack('<I', 1) + util.source_hash(data) + marshal.dumps(code))
print(json.dumps(errors))
`

function linkVars(cpython) {
  const script = 'import json,sys; ns={}; exec(open(sys.argv[1]).read(), ns); v=ns["build_time_vars"]; ' +
    'print(json.dumps({k: v.get(k, "") for k in ["PY_CORE_LDFLAGS","LINKFORSHARED","LIBS","MODLIBS","SYSLIBS","VERSION"]}))'
  return JSON.parse(execFileSync('python3', ['-I', '-c', script, join(cpython, 'lib', 'cross', '_sysconfigdata__wasi_wasm32-wasi.py')], { encoding: 'utf8' }))
}
const words = s => s.split(/\s+/u).filter(Boolean)

export function buildImage({ cpython, sdk, exts, out, work, name, entry = null, ldflags = [], optimize = false }) {
  mkdirSync(work, { recursive: true })
  const pyexts = exts.map(dir => ({ dir, ...JSON.parse(readFileSync(join(dir, 'pyext.json'), 'utf8')) }))
  const modules = pyexts.flatMap(p => p.modules.map(m => ({ ...m, object: join(p.dir, m.object), package: p.pname })))
  const configDir = join(cpython, CONFIG)
  writeFileSync(join(work, 'config.c'), inittab(readFileSync(join(configDir, 'config.c'), 'utf8'), modules))
  execFileSync(join(sdk, 'bin', 'clang'), ['-O2', '-g0', '-I', join(cpython, 'include', PY), '-c', join(work, 'config.c'), '-o', join(work, 'config.o')], { stdio: 'inherit' })
  const libpython = join(work, 'libpython3.13.a')
  copyFileSync(join(cpython, 'lib', 'libpython3.13.a'), libpython)
  execFileSync('chmod', ['u+w', libpython])
  execFileSync(join(sdk, 'bin', 'llvm-ar'), ['d', libpython, 'config.o'], { stdio: 'inherit' })

  const v = linkVars(cpython)
  const wasm = join(work, 'python.wasm')
  const args = ['-fwasm-exceptions', ...words(v.PY_CORE_LDFLAGS), ...words(v.LINKFORSHARED), ...ldflags, '-o', wasm,
    entry ?? join(configDir, 'python.o'), join(work, 'config.o'), ...modules.map(m => m.object), libpython,
    ...words(v.LIBS), ...words(v.MODLIBS), ...words(v.SYSLIBS),
    '-lunwind', '-lsetjmp', '-lwasi-emulated-mman', '-lwasi-emulated-signal', '-lwasi-emulated-getpid',
    '-lwasi-emulated-process-clocks', '-lc-printscan-long-double', '-Wl,--strip-debug']
  writeFileSync(join(work, 'link.json'), JSON.stringify(args, null, 1))
  execFileSync(join(sdk, 'bin', 'clang++'), args, { cwd: configDir, stdio: 'inherit' })
  const expected = modules.some(m => m.exceptions) ? 'wasm-eh-v1' : null
  if (optimize) {
    const flags = ['-O2', '--strip-debug', '--strip-producers', '--enable-bulk-memory', '--enable-sign-ext',
      '--enable-nontrapping-float-to-int', '--enable-mutable-globals',
      ...(hasTagSection(readFileSync(wasm)) ? ['--enable-exception-handling', '--enable-reference-types'] : [])]
    execFileSync('wasm-opt', [...flags, wasm, '-o', wasm + '.opt'], { stdio: 'inherit' })
    rmSync(wasm)
    execFileSync('mv', [wasm + '.opt', wasm])
  }
  const wasmBytes = readFileSync(wasm)
  const exceptions = hasTagSection(wasmBytes) ? 'wasm-eh-v1' : null
  if (expected && !exceptions) throw new Error('IMAGE_EXCEPTIONS_EXPECTED')

  mkdirSync(join(out, 'bin'), { recursive: true })
  writeFileSync(join(out, 'bin', 'python3.wasm'), wasmBytes)
  const lib = join(out, 'lib', PY)
  const dropped = { buildOnly: 0 }
  const configRel = CONFIG.slice(`lib/${PY}/`.length)
  for (const f of walk(join(cpython, 'lib', PY))) {
    if (f.dir || f.rel.startsWith(configRel + '/')) continue
    const dest = join(lib, f.rel)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(cpython, 'lib', PY, f.rel), dest)
  }
  const site = join(lib, 'site-packages')
  for (const p of pyexts) {
    for (const f of walk(join(p.dir, 'site'))) {
      if (f.dir) continue
      if (BUILD_ONLY.test(f.rel)) { dropped.buildOnly++; continue }
      const dest = join(site, f.rel)
      if (existsSync(dest)) throw new Error(`IMAGE_DUPLICATE_FILE:${f.rel}`)
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(join(p.dir, 'site', f.rel), dest)
    }
  }
  const compileErrors = JSON.parse(execFileSync('python3', ['-c', PRECOMPILE, lib, `${GUEST_PREFIX}/lib/${PY}`],
    { encoding: 'utf8', env: { ...process.env, PYTHONHASHSEED: '0', PYTHONDONTWRITEBYTECODE: '1' } }))
  let files = 0, bytes = 0
  for (const f of walk(lib)) if (!f.dir) { files++; bytes += statSync(join(lib, f.rel)).size }
  const manifest = {
    format: IMAGE_FORMAT, name, python: v.VERSION, prefix: GUEST_PREFIX, exceptions,
    wasm: { bytes: wasmBytes.length, sha256: sha256(wasmBytes), optimized: optimize, entry: entry ? 'custom' : 'python.o' },
    lib: { files, bytes },
    packages: pyexts.map(p => ({ attr: p.attr, pname: p.pname, version: p.version, modules: p.modules.length,
      objectBytes: p.objectBytes, siteFiles: p.site.files, siteBytes: p.site.bytes, exceptions: p.exceptions })),
    modules: modules.map(m => ({ name: m.name, symbol: m.symbol, package: m.package, bytes: m.bytes, exceptions: m.exceptions }))
      .sort((a, b) => a.name < b.name ? -1 : 1),
    dropped, compileErrors,
  }
  writeFileSync(join(out, 'python-image.json'), JSON.stringify(manifest, null, 1) + '\n')
  return manifest
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { cpython: { type: 'string' }, sdk: { type: 'string' }, ext: { type: 'string', multiple: true, default: [] },
    out: { type: 'string' }, work: { type: 'string' }, name: { type: 'string' }, entry: { type: 'string' },
    ldflag: { type: 'string', multiple: true, default: [] }, optimize: { type: 'boolean', default: false } } })
  const m = buildImage({ ...values, exts: values.ext, ldflags: values.ldflag })
  process.stdout.write(`python image ${m.name}: ${m.modules.length} extension modules, python3.wasm ${(m.wasm.bytes / 2 ** 20).toFixed(1)} MiB, ` +
    `lib ${m.lib.files} files ${(m.lib.bytes / 2 ** 20).toFixed(1)} MiB, exceptions ${m.exceptions ?? 'none'}, ${m.compileErrors.length} compile errors\n`)
}
