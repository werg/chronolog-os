// SPDX-License-Identifier: MIT
// The python-extension and python-image conversion steps without Nix or a compiler: symbol edits on
// a real relocatable object, extension link planning, module naming and the generated inittab.
//
// tests/nix-autoport-fixtures/pyext-mod.o is `wasm-ld -r` of a C++ "module" (PyInit_mod, a weak
// inline function that throws std::runtime_error, a catch) and a static archive with `helper`,
// built with wasi-sdk 34: clang++ -O0 -fwasm-exceptions -mllvm -wasm-use-legacy-eh=false.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FLAGS, definedGlobals, exceptionProfile, initSymbol, localizeExtension, readLinking, rewriteObject, symbols } from '../packages/nix-autoport/python/pyext-object.mjs'
import { expandResponseFiles, linkPlan } from '../packages/nix-autoport/python/pyext-link.mjs'
import { collect, extensionModule } from '../packages/nix-autoport/python/collect.mjs'
import { inittab } from '../packages/nix-autoport/python/image.mjs'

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
