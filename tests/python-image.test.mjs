// SPDX-License-Identifier: MIT
// The python-extension and python-image conversion steps without Nix or a compiler: symbol edits on
// a real relocatable object, extension link planning, module naming and the generated inittab.
//
// tests/nix-autoport-fixtures/pyext-mod.o is `wasm-ld -r` of a C++ "module" (PyInit_mod, a weak
// inline function that throws std::runtime_error, a catch) and a static archive with `helper`,
// built with wasi-sdk 34: clang++ -O0 -fwasm-exceptions -mllvm -wasm-use-legacy-eh=false.
// tests/nix-autoport-fixtures/pyext-side.so is a side module from pyext-cc in side mode: a C
// extension `spam` (PyInit_spam, setjmp/longjmp, long double arithmetic) linked -shared.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FLAGS, definedGlobals, exceptionProfile, initSymbol, localizeExtension, readLinking, rewriteObject, symbols } from '../packages/nix-autoport/python/pyext-object.mjs'
import { expandResponseFiles, linkPlan } from '../packages/nix-autoport/python/pyext-link.mjs'
import { collect, extensionModule } from '../packages/nix-autoport/python/collect.mjs'
import { dynamicMainProblems, exportNames, inittab } from '../packages/nix-autoport/python/image.mjs'
import { missingExports, mistyped, sideModuleInfo, unresolved, wheelName } from '../packages/nix-autoport/python/wheel.mjs'

const fixture = new Uint8Array(readFileSync(new URL('./nix-autoport-fixtures/pyext-mod.o', import.meta.url)))
const defined = bytes => symbols(bytes).filter(s => !(s.flags & FLAGS.undefined) && s.name)
const binding = s => s.flags & (FLAGS.weak | FLAGS.local)

test('localizing an extension object leaves only its init function global and drops COMDAT groups', () => {
  assert.deepEqual(definedGlobals(fixture).map(s => s.name).sort(), ['PyInit_mod', '_Z13shared_inlinei', 'helper'])
  assert.ok(readLinking(fixture).subsections.some(s => s.type === 7), 'the weak inline function is in a COMDAT group')
  const { bytes, inits, localized } = localizeExtension(fixture)
  assert.deepEqual(inits, ['PyInit_mod'])
  assert.equal(localized, 2)
  assert.deepEqual(definedGlobals(bytes).map(s => s.name), ['PyInit_mod'])
  const byName = Object.fromEntries(defined(bytes).map(s => [s.name, s]))
  assert.equal(binding(byName.helper), FLAGS.local, 'a static library symbol stays private to the module')
  assert.equal(binding(byName._Z13shared_inlinei), FLAGS.local, 'weak becomes local, not weak and local')
  assert.equal(readLinking(bytes).subsections.some(s => s.type === 7), false, 'no COMDAT survives to dedupe across modules')
  // Undefined symbols, the exception tag among them, resolve at the interpreter link unchanged.
  const undef = s => s.filter(x => x.flags & FLAGS.undefined)
  assert.deepEqual(undef(symbols(bytes)), undef(symbols(fixture)))
  assert.ok(symbols(bytes).some(s => s.kind === 'tag' && (s.flags & FLAGS.undefined)))
  assert.equal(exceptionProfile(bytes), 'wasm-eh-v1')
  assert.ok(WebAssembly.validate(bytes))
  // The edit touches only the linking section: code, data and relocations are byte-identical.
  assert.equal(bytes.length - fixture.length, -(readLinking(fixture).subsections.find(s => s.type === 7).payload.length + 2))
})

test('renaming the init function and rejecting an edit that does not apply', () => {
  const symbol = initSymbol('pkg.sub._mod')
  const { bytes } = rewriteObject(localizeExtension(fixture).bytes, { rename: new Map([['PyInit_mod', symbol]]) })
  assert.deepEqual(definedGlobals(bytes), [{ kind: 'function', name: symbol, weak: false }])
  assert.throws(() => rewriteObject(fixture, { rename: new Map([['PyInit_other', 'x']]) }), /PYEXT_RENAME_MISSING:PyInit_other/)
  assert.throws(() => rewriteObject(fixture, { rename: new Map([['.L.str', 'x']]) }), /PYEXT_RENAME_KIND/)
  assert.throws(() => localizeExtension(fixture.subarray(0, 100)), /PYEXT_OBJECT/)
})

test('init symbols are distinct for distinct dotted names', () => {
  assert.equal(initSymbol('numpy._core._multiarray_umath'), 'PyInit_numpy_2e_5fcore_2e_5fmultiarray_5fumath')
  assert.notEqual(initSymbol('a_b.c'), initSymbol('a.b_c'))
  assert.match(initSymbol('pandas._libs.tslibs.np_datetime'), /^PyInit_[A-Za-z0-9_]+$/u)
})

test('an extension link keeps its objects and private archives and leaves system libraries', () => {
  const exists = p => ['/b/sub/libnpymath.a', '/sdk/share/wasi-sysroot/lib/wasm32-wasip1/libm.a', '/b/libfreetype.a'].includes(p)
  const plan = linkPlan(['-shared', '-fPIC', '-o', 'numpy/_core/_m.cpython-313-wasm32-wasi.so', 'a.o', '-Wl,--as-needed',
    '-Wl,--whole-archive', 'libcore.a', '-Wl,--no-whole-archive', '-L/b/sub', '-L', '/b', '-Lsdk-relative',
    '-lnpymath', '-L/sdk/share/wasi-sysroot/lib/wasm32-wasip1', '-lm', '-lfreetype', '-Wl,-soname,_m.so',
    '-Wl,--version-script=x.map', '-mllvm', '-wasm-enable-sjlj'], { sdk: '/sdk', exists, cwd: '/b' })
  assert.equal(plan.output, 'numpy/_core/_m.cpython-313-wasm32-wasi.so')
  assert.deepEqual(plan.inputs, [{ path: '/b/a.o', whole: false }, { path: '/b/libcore.a', whole: true },
    { path: '/b/sub/libnpymath.a', whole: false }, { path: '/b/libfreetype.a', whole: false }])
  assert.deepEqual(plan.systemLibs, ['m'])
  assert.deepEqual(plan.sources, [])
  // A probe that links straight from a source: compile it first with the line's compiler options.
  const probe = linkPlan(['-shared', '-fPIC', '-O2', '-I', 'inc', '-DX=1', 'probe.c', '-o', 'probe.so', '-lm', '-Wl,--no-undefined'], { cwd: '/b' })
  assert.deepEqual(probe.sources, ['/b/probe.c'])
  assert.deepEqual(probe.compileFlags, ['-fPIC', '-O2', '-I', 'inc', '-DX=1'])
  assert.deepEqual(probe.inputs, [])
  assert.throws(() => linkPlan(['-shared', '-o', 'x.so', 'libdep.so'], { cwd: '/b' }), /PYEXT_SHARED_INPUT/)
  assert.throws(() => linkPlan(['-shared', '-o', 'x.so', 'notes.txt'], { cwd: '/b' }), /PYEXT_LINK_INPUT/)
  assert.throws(() => linkPlan(['-shared', 'a.o'], { cwd: '/b' }), /PYEXT_LINK_NO_OUTPUT/)
  const files = { 'one.rsp': "a.o 'b c.o' @two.rsp", 'two.rsp': '-o "out.so"' }
  assert.deepEqual(expandResponseFiles(['-shared', '@one.rsp'], p => files[p]), ['-shared', 'a.o', 'b c.o', '-o', 'out.so'])
})

test('extension files map to dotted module names', () => {
  assert.equal(extensionModule('numpy/_core/_multiarray_umath.cpython-313-wasm32-wasi.so'), 'numpy._core._multiarray_umath')
  assert.equal(extensionModule('kiwisolver/_cext.abi3.so'), 'kiwisolver._cext')
  assert.equal(extensionModule('numpy/_core/lib/libnpymath.a'), null)
  assert.equal(extensionModule('pkg-1.0.data/x.cpython-313-wasm32-wasi.so'), null)
})

test('collecting a wheel: objects out, init renamed, tests and RECORD dropped, duplicates refused', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pyext-collect-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'wheel')
  const put = (rel, data) => { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), data) }
  put('pkg/__init__.py', 'from .mod import *\n')
  put('pkg/mod.cpython-313-wasm32-wasi.so', localizeExtension(fixture).bytes)
  put('pkg/tests/test_x.py', 'assert 0\n')
  put('pkg-1.0.dist-info/METADATA', 'Name: pkg\n')
  put('pkg-1.0.dist-info/RECORD', 'x\n')
  put('pkg-1.0.data/purelib/pkg_extra.py', 'x = 1\n')
  put('pkg-1.0.data/scripts/tool', '#!/bin/sh\n')
  const out = join(dir, 'out')
  const m = collect(root, out, { pname: 'pkg', version: '1.0', attr: 'pkg' })
  assert.deepEqual(m.modules.map(x => [x.name, x.symbol, x.object, x.exceptions]),
    [['pkg.mod', 'PyInit_pkg_2emod', 'ext/pkg.mod.o', 'wasm-eh-v1']])
  assert.deepEqual(definedGlobals(readFileSync(join(out, 'ext/pkg.mod.o'))).map(s => s.name), ['PyInit_pkg_2emod'])
  assert.deepEqual(m.dropped, [{ path: 'pkg-1.0.data/scripts', reason: 'outside the package tree' }, { path: 'pkg/tests', reason: 'tests' }])
  assert.equal(m.site.files, 3, '__init__.py, METADATA and the merged purelib module')
  assert.equal(m.exceptions, 'wasm-eh-v1')
  put('pkg/other.cpython-313-wasm32-wasi.so', localizeExtension(fixture).bytes)
  assert.throws(() => collect(root, join(dir, 'out2'), { pname: 'pkg', version: '1.0', attr: 'pkg' }), /PYEXT_INIT:pkg.other:PyInit_mod/)
})

test('the inittab lists every module once, sorted, before the upstream entries', () => {
  const configC = 'extern PyObject* PyInit_posix(void);\n/* -- ADDMODULE MARKER 1 -- */\nstruct _inittab _PyImport_Inittab[] = {\n{"posix", PyInit_posix},\n/* -- ADDMODULE MARKER 2 -- */\n{0, 0}\n};\n'
  const out = inittab(configC, [{ name: 'numpy.b', symbol: 'PyInit_b' }, { name: 'numpy.a', symbol: 'PyInit_a' }])
  assert.ok(out.indexOf('extern PyObject* PyInit_a(void);\nextern PyObject* PyInit_b(void);\n/* -- ADDMODULE MARKER 1') > 0)
  assert.ok(out.indexOf('    {"numpy.a", PyInit_a},\n    {"numpy.b", PyInit_b},\n/* -- ADDMODULE MARKER 2') > 0)
  assert.throws(() => inittab(configC, [{ name: 'x', symbol: 'A' }, { name: 'x', symbol: 'B' }]), /IMAGE_DUPLICATE_MODULE:x/)
  assert.throws(() => inittab('no markers', []), /IMAGE_CONFIG_MARKERS/)
})

const sideFixture = new Uint8Array(readFileSync(new URL('./nix-autoport-fixtures/pyext-side.so', import.meta.url)))

/**
 * A minimal module with a dylink.0 section, one function import (of type `params -> results`, as
 * valtype bytes) and a `__wasm_call_ctors` export; with `define`, it also exports a function under
 * the imported name; with `stub`, its function is named as wasm-ld names a call through a mismatched
 * declaration of `stub`.
 */
function sideModuleImporting(module, name, { ctors = true, tag = false, define = false, params = [], results = [], stub = null } = {}) {
  const str = t => [t.length, ...Buffer.from(t)]
  const section = (id, body) => [id, body.length, ...body]
  const dylink = [...str('dylink.0'), 1, 4, 0, 0, 0, 0]
  const types = [2, 0x60, params.length, ...params, results.length, ...results, 0x60, 0, 0]
  const imports = [1, ...str(module), ...str(name), 0, 0]
  const names = stub === null ? [] : section(0, [...str('name'), ...section(1, [1, 1, ...str(`signature_mismatch:${stub}`)])])
  return new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(0, dylink), ...section(1, types), ...section(2, imports),
    ...section(3, [1, 1]), ...(tag ? section(13, [1, 0, 0]) : []),
    ...section(7, [Number(ctors) + Number(define), ...(ctors ? [...str('__wasm_call_ctors'), 0, 1] : []),
      ...(define ? [...str(name), 0, 1] : [])]), ...section(10, [1, 2, 0, 0x0b]), ...names])
}

test('a side module states what it imports from the interpreter, and its exception profile', () => {
  const info = sideModuleInfo(sideFixture, { name: 'spam', init: 'PyInit_spam' })
  assert.equal(info.exceptions, 'wasm-eh-v1', 'setjmp imports the __c_longjmp tag')
  for (const n of ['PyLong_FromLong', 'PyModule_Create2', '__c_longjmp', '__wasm_setjmp', '__multf3']) assert.ok(info.needs.includes(n), n)
  for (const n of ['memory', '__indirect_function_table', '__stack_pointer', '__memory_base']) assert.ok(!info.needs.includes(n), n)
  assert.deepEqual(missingExports({ needs: info.needs }, new Set(info.needs)), [])
  assert.deepEqual(missingExports({ needs: info.needs }, new Set(info.needs.filter(n => n !== '__multf3'))), ['__multf3'])
})

test('a side module is refused without dylink.0, with a WASI import, or without its init function', () => {
  assert.throws(() => sideModuleInfo(fixture, { name: 'mod' }), /WHEEL_NOT_SIDE_MODULE:mod/u)
  assert.throws(() => sideModuleInfo(sideModuleImporting('wasi_snapshot_preview1', 'fd_write'), { name: 'x' }),
    /WHEEL_FOREIGN_IMPORT:x:wasi_snapshot_preview1.fd_write/u)
  assert.deepEqual(sideModuleInfo(sideModuleImporting('env', 'PyLong_FromLong')).needs, ['PyLong_FromLong'])
  assert.throws(() => sideModuleInfo(sideFixture, { name: 'spam', init: 'PyInit_eggs' }), /WHEEL_NO_INIT:spam:PyInit_eggs/u)
  assert.throws(() => sideModuleInfo(sideModuleImporting('env', 'f', { ctors: false }), { name: 'x' }), /WHEEL_NO_CTORS:x/u)
  assert.throws(() => sideModuleInfo(sideModuleImporting('env', 'f', { tag: true }), { name: 'x' }), /WHEEL_OWN_TAGS:x/u)
})

test('wheel file names give name, version and the guest tag', () => {
  assert.deepEqual(wheelName('/x/numpy-2.5.4-cp313-cp313-wasi_0_0_0_wasm32.whl'),
    { name: 'numpy', version: '2.5.4', tag: 'cp313-cp313-wasi_0_0_0_wasm32' })
  assert.deepEqual(wheelName('six-1.17.0-1-py2.py3-none-any.whl'), { name: 'six', version: '1.17.0', tag: 'py2.py3-none-any' })
  assert.throws(() => wheelName('numpy-2.5.4.tar.gz'), /WHEEL_NAME/u)
})

test('a dynamic interpreter exports whole archives except members its posix library replaces', () => {
  const lines = [
    '/sdk/libc.a:dup.c.obj: 00000001 T dup',
    '/sdk/libc.a:dup.c.obj: 00000002 T dup3',
    '/sdk/libc.a:strlen.c.obj: 00000001 T strlen',
    '/sdk/libc.a:__wasilibc_real.c.obj: 00000001 T __imported_wasi_snapshot_preview1_fd_read',
    '/sdk/libc.a:__wasilibc_real.c.obj: 00000002 T __wasi_fd_read',
    '/sdk/eh/libc++abi.a:cxa_exception.cpp.o: 00000001 T __cxa_throw',
    '/sdk/libclang_rt.builtins.a:multf3.c.obj: 00000001 W __multf3',
    '/posix/libchronolog-posix.a:process.o: 00000001 T dup',
    '/posix/libchronolog-posix.a:process.o: 00000002 T pipe',
    '/sdk/libc.a:__cabi_realloc_wrapper.S.obj: no symbols',
  ]
  const { names, dropped } = exportNames(lines, '/posix/libchronolog-posix.a')
  assert.deepEqual(dropped, ['/sdk/libc.a:dup.c.obj'])
  assert.deepEqual(names, ['__cxa_throw', '__multf3', '__wasi_fd_read', 'dup', 'pipe', 'strlen'])
})

test('a dynamic interpreter imports only the host dl calls from env and exports what the host needs', () => {
  const exports = ['memory', '__indirect_function_table', '__stack_pointer', '__heap_base', 'aligned_alloc', 'PyLong_FromLong']
  const imports = [{ module: 'env', name: 'dlopen' }, { module: 'env', name: 'dlsym' }, { module: 'wasi_snapshot_preview1', name: 'fd_write' }]
  assert.deepEqual(dynamicMainProblems(imports, exports), [])
  assert.deepEqual(dynamicMainProblems([...imports, { module: 'env', name: 'PyFoo' }], exports.filter(n => n !== 'aligned_alloc')),
    ['import:env.PyFoo', 'export:aligned_alloc'])
})

test('a global wheel provides names to the other wheels, not to itself', () => {
  assert.deepEqual(sideModuleInfo(sideFixture, { name: 'spam' }).provides, [])
  const blas = { file: 'blas.whl', global: true, provides: ['dgemm_', 'cblas_ddot'], needs: ['malloc', 'dgemm_'] }
  const scipy = { file: 'scipy.whl', needs: ['dgemm_', 'cblas_ddot', 'PyLong_FromLong'] }
  const lonely = { file: 'lonely.whl', needs: ['zgemm_'] }
  assert.deepEqual(unresolved([blas, scipy], ['malloc', 'PyLong_FromLong']), { 'blas.whl': ['dgemm_'] })
  assert.deepEqual(unresolved([{ ...blas, needs: ['malloc'] }, scipy, lonely], new Set(['malloc', 'PyLong_FromLong'])),
    { 'lonely.whl': ['zgemm_'] })
  assert.deepEqual(unresolved([scipy], ['PyLong_FromLong']), { 'scipy.whl': ['dgemm_', 'cblas_ddot'] })
})

test('a wheel importing a function with another type than the global wheel exports is refused, as is a wasm-ld stub', () => {
  const getrf = sideModuleInfo(sideModuleImporting('env', 'dgetrf_', { params: [0x7f], results: [0x7f] }))
  assert.deepEqual(getrf.needTypes, { dgetrf_: '(i32)->(i32)' })
  const provider = sideModuleInfo(sideModuleImporting('env', 'malloc', { define: true }))
  assert.deepEqual(provider.provideTypes, { malloc: '()->()' })
  const blas = { file: 'blas.whl', global: true, provides: ['dgetrf_'], needs: [], modules: [], provideTypes: { dgetrf_: '(i32)->()' } }
  const numpy = needTypes => ({ file: 'numpy.whl', needs: ['dgetrf_'], modules: [{ path: 'numpy/linalg/_umath_linalg.so', needTypes }] })
  assert.deepEqual(mistyped([blas, numpy(getrf.needTypes)]),
    { 'numpy.whl': ['numpy/linalg/_umath_linalg.so: dgetrf_ (i32)->(i32), blas.whl has (i32)->()'] },
    'an import of another type than the global wheel exports is refused')
  const fixed = sideModuleInfo(sideModuleImporting('env', 'dgetrf_', { params: [0x7f] }))
  assert.deepEqual(mistyped([blas, numpy(fixed.needTypes)]), {})
  assert.deepEqual(mistyped([numpy(getrf.needTypes)]), {}, 'a name no global wheel provides is for unresolved()')
  assert.throws(() => sideModuleInfo(sideModuleImporting('env', 'f', { stub: 'saxpy_' }), { name: 'blas' }),
    /WHEEL_SIGNATURE_MISMATCH:blas:saxpy_/u, 'a module with a wasm-ld signature stub is refused')
})

test('a side module calls the host dl calls directly; it may not take their address or import host names', () => {
  assert.deepEqual(sideModuleInfo(sideModuleImporting('env', 'dlopen')).needs, [], 'the host binds dlopen in a side module')
  assert.deepEqual(sideModuleInfo(sideModuleImporting('env', 'dlerror')).needs, [])
  assert.throws(() => sideModuleInfo(sideModuleImporting('GOT.func', 'dlsym'), { name: 'tk' }), /WHEEL_DL_ADDRESS:tk:dlsym/u)
  assert.throws(() => sideModuleInfo(sideModuleImporting('env', '__chronolog_fuel'), { name: 'x' }), /WHEEL_HOST_NAME:x:env.__chronolog_fuel/u)
  assert.throws(() => sideModuleInfo(sideModuleImporting('env', 'asyncify_start_unwind'), { name: 'x' }), /WHEEL_HOST_NAME/u)
})

test('a GOT entry for a symbol the module defines resolves to the module itself; an env function import does not', () => {
  // A vtable, typeinfo or address-taken function the module defines: no other module has to provide it.
  assert.deepEqual(sideModuleInfo(sideModuleImporting('GOT.mem', '_ZTVN8pybind1110cast_errorE', { define: true })).needs, [])
  assert.deepEqual(sideModuleInfo(sideModuleImporting('GOT.func', 'TT_RunIns', { define: true })).needs, [])
  assert.deepEqual(sideModuleInfo(sideModuleImporting('GOT.mem', '_ZTIFvvE')).needs, ['_ZTIFvvE'])
  // A weak function the module defines and also imports binds only to a module instantiated earlier.
  const weak = sideModuleInfo(sideModuleImporting('env', '_ZN8pybind1117error_already_setD0Ev', { define: true }))
  assert.deepEqual(weak.needs, ['_ZN8pybind1117error_already_setD0Ev'])
  assert.deepEqual(unresolved([{ file: 'c.whl', needs: weak.needs }], []), { 'c.whl': weak.needs })
})
