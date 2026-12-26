// SPDX-License-Identifier: MIT
// Runs inside the Nix build of `autoport.python.image.<name>`: links CPython with a set of
// `python-extension` outputs into one interpreter, and lays out the files it imports.
//
//   bin/python3.wasm           the interpreter; every extension module is a built-in module,
//                              listed in the inittab under its dotted name
//   lib/python3.13/            the standard library and site-packages/, each .py with hash-based
//                              bytecode compiled for its guest path under /pkg/python3
//   python-image.json          chronolog-python-image/v1: modules, packages, sizes, exception profile, and
//                              with --provenance FILE its `source` (CPython's source and the builds it links)
//
// The link line is CPython's own (from its sysconfigdata), with config.c regenerated and the
// extension objects and the C++ runtime added. `--entry` replaces python.o (main) with another
// object, e.g. a reactor entry; `--ldflag` adds linker arguments for it.
//
// `--dynamic` links the interpreter that wheels' side modules load into (wheel.mjs), with no
// extension objects: it exports every symbol, its table grows, and it holds all of libpython, libc,
// libsetjmp, the C++ runtime with exceptions, compiler-rt and libchronolog-posix, whatever it uses
// itself, because a side module imports what it needs from it. python3.exports lists the names.
// It also carries what building an extension in the OS needs (chronolog_pip's source builds):
// include/python3.13/ (the headers, with the wasm32 pyconfig.h; /pkg/python3/include in the OS),
// and a sysconfig that names the OS's compiler (cc, c++, ar) instead of the build machine's.
// It follows docs/WASI_DYNAMIC_LINKING.md in Chronolog: an ordinary executable, without wasi-libc's
// libdl stubs, whose dlopen, dlsym, dlclose, dlerror and dl_param_counts are `env` imports the host provides.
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
const CONFIG = `lib/${PY}/config-3.13-wasm32-wasi-threads`
// Build inputs, not runtime files: headers, Cython and C sources, stubs, static libraries.
const BUILD_ONLY = /\.(?:h|hpp|c|cc|cpp|pxd|pyx|pxi|pyi|a|pc|cmake)$/u
/** What a dynamic interpreter asks the host about the functions of its libraries (patches/cpython-wasm.patch, `_PyWasm_ParamCounts`). */
const PARAM_COUNTS = `
extern int dl_param_counts(uintptr_t from, size_t count, unsigned char *out);
int _PyWasm_ParamCounts(uintptr_t from, size_t count, unsigned char *out) { return dl_param_counts(from, count, out); }
`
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

const SYSCONFIGDATA = '_sysconfigdata__wasi_wasm32-wasi-threads'

/** sysconfig data with the OS's compiler commands in place of wasi-sdk's paths on the build machine. */
export function guestCompiler(text, sdk) {
  const bin = `${sdk}/bin/`
  let out = text
  for (const [tool, command] of [['clang++', 'c++'], ['clang', 'cc'], ['llvm-ar', 'ar'], ['llvm-ranlib', 'ranlib']]) {
    out = out.split(`'${bin}${tool} `).join(`'${command} `).split(`'${bin}${tool}'`).join(`'${command}'`)
  }
  return out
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
  return JSON.parse(execFileSync('python3', ['-I', '-c', script, join(cpython, 'lib', 'cross', '_sysconfigdata__wasi_wasm32-wasi-threads.py')], { encoding: 'utf8' }))
}
const words = s => s.split(/\s+/u).filter(Boolean)

/** The static libraries a dynamic interpreter exports whole (see `exportNames`); zlib is CPython's. */
export function exportedArchives(sdk, posixLibDir, zlibDir = null) {
  const sysroot = join(sdk, 'share', 'wasi-sysroot', 'lib', 'wasm32-wasip1-threads')
  return [
    ...['libc.a', 'libsetjmp.a', 'libwasi-emulated-signal.a', 'libwasi-emulated-process-clocks.a'].map(a => join(sysroot, a)),
    ...['libc++.a', 'libc++abi.a', 'libunwind.a'].map(a => join(sysroot, 'eh', a)),
    join(sdk, 'lib', 'clang', CLANG_MAJOR, 'lib', 'wasm32-unknown-wasip1-threads', 'libclang_rt.builtins.a'),
    ...(zlibDir !== null ? [join(zlibDir, 'libz.a')] : []),
    join(posixLibDir, 'libchronolog-posix-base.a'),
  ]
}
const CLANG_MAJOR = '23'
/** The target of the interpreter and of all it links (wasi-sdk.nix `threads`). */
const THREADS = ['--target=wasm32-wasip1-threads', '-pthread']

/** The host's dl calls: undefined in a dynamic interpreter, imported from `env`. */
export const DL_IMPORTS = ['dlopen', 'dlsym', 'dlclose', 'dlerror', 'dl_param_counts']
/** What the host needs a dynamic interpreter to export, besides every exported archive's names. */
export const DYNAMIC_EXPORTS = ['memory', '__indirect_function_table', '__stack_pointer', '__heap_base', 'aligned_alloc']

/**
 * A dynamic interpreter's own problems: an `env` import other than its memory and the dl calls (an unresolved
 * name), or a missing export the host needs.
 */
export function dynamicMainProblems(imports, exportNames) {
  const have = new Set(exportNames)
  return [
    ...imports.filter(i => i.module === 'env' && i.name !== 'memory' && !DL_IMPORTS.includes(i.name)).map(i => `import:env.${i.name}`),
    ...DYNAMIC_EXPORTS.filter(n => !have.has(n)).map(n => `export:${n}`),
  ]
}

/**
 * The names to pull into a dynamic interpreter (`-u`), from `llvm-nm -A --defined-only -g` lines of
 * the exported archives. libchronolog-posix replaces some wasi-libc members (dup, fcntl, fstat,
 * ioctl, pipe, the emulated signal): a member that defines a name the replacement library defines
 * is left out whole, so no name is defined twice. wasi-libc's Preview 1 import shims, which
 * libchronolog-posix interposes, are not pulled either.
 */
export function exportNames(nmLines, replacementArchive) {
  const defs = []
  for (const line of nmLines) {
    const m = /^(.*\.a):([^:]+): (?:[0-9a-f]+ )?[A-Za-z] (\S+)$/u.exec(line.trim())
    if (m) defs.push({ archive: m[1], member: `${m[1]}:${m[2]}`, symbol: m[3] })
  }
  const replaced = new Set(defs.filter(d => d.archive === replacementArchive).map(d => d.symbol))
  const dropped = new Set(defs.filter(d => d.archive !== replacementArchive && replaced.has(d.symbol)).map(d => d.member))
  const names = new Set()
  for (const d of defs) {
    if (dropped.has(d.member) || d.symbol.startsWith('__imported_wasi_')) continue
    names.add(d.symbol)
  }
  return { names: [...names].sort(), dropped: [...dropped].sort() }
}

/**
 * @typedef {object} BuildImageOptions
 * @property {any} [cpython]
 * @property {any} [sdk]
 * @property {any} [exts]
 * @property {any} [out]
 * @property {any} [work]
 * @property {any} [name]
 * @property {any} [entry]
 * @property {any[]} [ldflags]
 * @property {boolean} [optimize]
 * @property {boolean} [dynamic]
 * @property {any} [provenance]
 */
export function buildImage(/** @type {BuildImageOptions} */ { cpython, sdk, exts, out, work, name, entry = null, ldflags = [], optimize = false, dynamic = false, provenance = null }) {
  mkdirSync(work, { recursive: true })
  if (dynamic && exts.length) throw new Error('IMAGE_DYNAMIC_EXTS: a dynamic interpreter loads extensions from wheels')
  const pyexts = exts.map(dir => ({ dir, ...JSON.parse(readFileSync(join(dir, 'pyext.json'), 'utf8')) }))
  const modules = pyexts.flatMap(p => p.modules.map(m => ({ ...m, object: join(p.dir, m.object), package: p.pname })))
  const configDir = join(cpython, CONFIG)
  writeFileSync(join(work, 'config.c'), inittab(readFileSync(join(configDir, 'config.c'), 'utf8'), modules) + (dynamic ? PARAM_COUNTS : ''))
  execFileSync(join(sdk, 'bin', 'clang'), [...THREADS, '-O2', '-g0', '-I', join(cpython, 'include', PY), '-c', join(work, 'config.c'), '-o', join(work, 'config.o')], { stdio: 'inherit' })
  const libpython = join(work, 'libpython3.13.a')
  copyFileSync(join(cpython, 'lib', 'libpython3.13.a'), libpython)
  execFileSync('chmod', ['u+w', libpython])
  execFileSync(join(sdk, 'bin', 'llvm-ar'), ['d', libpython, 'config.o'], { stdio: 'inherit' })

  const v = linkVars(cpython)
  const wasm = join(work, 'python.wasm')
  let exported = null
  if (dynamic) {
    const posixLibDir = words(v.LIBS).filter(w => w.startsWith('-L')).map(w => w.slice(2))
      .find(d => existsSync(join(d, 'libchronolog-posix-base.a')))
    if (posixLibDir === undefined) throw new Error('IMAGE_NO_POSIX_LIB')
    const zlibDir = words(v.MODLIBS).filter(w => w.startsWith('-L')).map(w => w.slice(2))
      .find(d => existsSync(join(d, 'libz.a'))) ?? null
    const archives = exportedArchives(sdk, posixLibDir, zlibDir)
    const nm = archives.flatMap(a => execFileSync(join(sdk, 'bin', 'llvm-nm'), ['-A', '--defined-only', '-g', a],
      { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n'))
    exported = exportNames(nm, archives.at(-1))
    writeFileSync(join(work, 'exports.rsp'), exported.names.map(n => `-u ${n}`).join('\n') + '\n')
    writeFileSync(join(work, 'chronolog-dl.syms'), DL_IMPORTS.join('\n') + '\n')
  }
  // wasi-libc's libdl.a defines weak dl stubs, which would replace the host's imports.
  const libs = [...words(v.LIBS), ...words(v.MODLIBS), ...words(v.SYSLIBS)].filter(w => !(dynamic && w === '-ldl'))
  const args = [...THREADS, '-fwasm-exceptions', ...words(v.PY_CORE_LDFLAGS), ...words(v.LINKFORSHARED), ...ldflags, '-o', wasm,
    entry ?? join(configDir, 'python.o'), join(work, 'config.o'), ...modules.map(m => m.object),
    ...(dynamic ? ['-Wl,--whole-archive', libpython, '-Wl,--no-whole-archive', `-Wl,@${join(work, 'exports.rsp')}`,
      '-Wl,--export-all', '-Wl,--growable-table', '-Wl,--export-table',
      `-Wl,--allow-undefined-file=${join(work, 'chronolog-dl.syms')}`] : [libpython]),
    ...libs,
    '-lunwind', '-lsetjmp', '-lwasi-emulated-signal',
    '-lwasi-emulated-process-clocks', '-lc-printscan-long-double', '-Wl,--export=raise', '-Wl,--strip-debug', '-Wl,--lto-O3']
  writeFileSync(join(work, 'link.json'), JSON.stringify(args, null, 1))
  execFileSync(join(sdk, 'bin', 'clang++'), args, { cwd: configDir, stdio: 'inherit' })
  const expected = modules.some(m => m.exceptions) ? 'wasm-eh-v1' : null
  if (optimize) {
    const flags = ['-O2', '--strip-debug', '--strip-producers', '--enable-bulk-memory', '--enable-threads', '--enable-sign-ext',
      '--enable-nontrapping-float-to-int', '--enable-mutable-globals',
      ...(hasTagSection(readFileSync(wasm)) ? ['--enable-exception-handling', '--enable-reference-types'] : [])]
    execFileSync('wasm-opt', [...flags, wasm, '-o', wasm + '.opt'], { stdio: 'inherit' })
    rmSync(wasm)
    execFileSync('mv', [wasm + '.opt', wasm])
  }
  const wasmBytes = readFileSync(wasm)
  const exceptions = hasTagSection(wasmBytes) ? 'wasm-eh-v1' : null
  if (expected && !exceptions) throw new Error('IMAGE_EXCEPTIONS_EXPECTED')
  let exportCount = null
  if (exported) {
    const module = new WebAssembly.Module(wasmBytes)
    const names = WebAssembly.Module.exports(module).map(e => e.name).sort()
    const problems = dynamicMainProblems(WebAssembly.Module.imports(module), names)
    if (problems.length) throw new Error(`IMAGE_DYNAMIC_MAIN:${problems.join(',')}`)
    const have = new Set(names)
    const missing = exported.names.filter(n => !have.has(n))
    if (missing.length) throw new Error(`IMAGE_NOT_EXPORTED:${missing.slice(0, 20).join(',')}`)
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, 'python3.exports'), names.join('\n') + '\n')
    exportCount = names.length
  }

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
  if (dynamic) {
    for (const f of walk(join(cpython, 'include', PY))) {
      if (f.dir) continue
      const dest = join(out, 'include', PY, f.rel)
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(join(cpython, 'include', PY, f.rel), dest)
    }
    // The copy keeps the store's read-only mode: replace the file rather than write into it.
    const data = join(lib, `${SYSCONFIGDATA}.py`)
    const text = guestCompiler(readFileSync(data, 'utf8'), sdk)
    rmSync(data)
    writeFileSync(data, text)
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
    // Where it comes from: the nix recipe's pins (default.nix mkImage), as given.
    ...(provenance !== null ? { source: JSON.parse(readFileSync(provenance, 'utf8')) } : {}),
    linking: exported ? { mode: 'dynamic', exports: exportCount, droppedMembers: exported.dropped } : { mode: 'static' },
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
    ldflag: { type: 'string', multiple: true, default: [] }, optimize: { type: 'boolean', default: false },
    dynamic: { type: 'boolean', default: false }, provenance: { type: 'string' } } })
  const m = buildImage({ ...values, exts: values.ext, ldflags: values.ldflag })
  process.stdout.write(`python image ${m.name}: ${m.modules.length} extension modules, python3.wasm ${(m.wasm.bytes / 2 ** 20).toFixed(1)} MiB, ` +
    `lib ${m.lib.files} files ${(m.lib.bytes / 2 ** 20).toFixed(1)} MiB, exceptions ${m.exceptions ?? 'none'}, ${m.compileErrors.length} compile errors\n`)
}
