// SPDX-License-Identifier: MIT
// What the Python wheel build accepts as a side module of the dynamic interpreter
// (packages/nix-autoport/python/wheel.mjs), without Nix or a compiler.
//
// tests/nix-autoport-fixtures/pyext-side.so is a side module from pyext-cc in side mode: a C
// extension `spam` (PyInit_spam, setjmp/longjmp, long double arithmetic) linked -shared.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { mistyped, sideModuleInfo, unresolved } from './python-recipe.ts'

const sideFixture = new Uint8Array(readFileSync(new URL('./nix-autoport-fixtures/pyext-side.so', import.meta.url)))

/**
 * A minimal module with a dylink.0 section, one function import (of type `params -> results`, as
 * valtype bytes) and a `__wasm_call_ctors` export; with `define`, it also exports a function under
 * the imported name; with `stub`, its function is named as wasm-ld names a call through a mismatched
 * declaration of `stub`.
 */
function sideModuleImporting(module: string, name: string, { define = false, params = [], results = [], stub = null }: { define?: boolean, params?: number[], results?: number[], stub?: string | null } = {}) {
  const str = (t: string) => [t.length, ...Buffer.from(t)]
  const section = (id: number, body: number[]) => [id, body.length, ...body]
  const dylink = [...str('dylink.0'), 1, 4, 0, 0, 0, 0]
  const types = [2, 0x60, params.length, ...params, results.length, ...results, 0x60, 0, 0]
  const imports = [1, ...str(module), ...str(name), 0, 0]
  const names = stub === null ? [] : section(0, [...str('name'), ...section(1, [1, 1, ...str(`signature_mismatch:${stub}`)])])
  return new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(0, dylink), ...section(1, types), ...section(2, imports),
    ...section(3, [1, 1]),
    ...section(7, [1 + Number(define), ...str('__wasm_call_ctors'), 0, 1,
      ...(define ? [...str(name), 0, 1] : [])]), ...section(10, [1, 2, 0, 0x0b]), ...names])
}

test('a side module states what it imports from the interpreter; one with a WASI import or without its init function is refused', () => {
  const info = sideModuleInfo(sideFixture, { name: 'spam', init: 'PyInit_spam' })
  assert.equal(info.exceptions, 'wasm-eh-v1', 'setjmp imports the __c_longjmp tag')
  for (const n of ['PyLong_FromLong', 'PyModule_Create2', '__c_longjmp', '__wasm_setjmp']) assert.ok(info.needs.includes(n), n)
  assert.throws(() => sideModuleInfo(sideModuleImporting('wasi_snapshot_preview1', 'fd_write'), { name: 'x' }),
    /WHEEL_FOREIGN_IMPORT:x:wasi_snapshot_preview1.fd_write/u)
  assert.deepEqual(sideModuleInfo(sideModuleImporting('env', 'PyLong_FromLong')).needs, ['PyLong_FromLong'])
  assert.throws(() => sideModuleInfo(sideModuleImporting('env', '__chronolog_fuel'), { name: 'x' }), /WHEEL_HOST_NAME/u, 'a wheel cannot reach the fuel meter')
  assert.throws(() => sideModuleInfo(sideFixture, { name: 'spam', init: 'PyInit_eggs' }), /WHEEL_NO_INIT:spam:PyInit_eggs/u)
})

test('a global wheel provides names to the other wheels, not to itself', () => {
  assert.deepEqual(sideModuleInfo(sideFixture, { name: 'spam' }).provides, [])
  const blas = { file: 'blas.whl', global: true, provides: ['dgemm_', 'cblas_ddot'], needs: ['malloc', 'dgemm_'] }
  const scipy = { file: 'scipy.whl', needs: ['dgemm_', 'cblas_ddot', 'PyLong_FromLong'] }
  const lonely = { file: 'lonely.whl', needs: ['zgemm_'] }
  assert.deepEqual(unresolved([blas, scipy], ['malloc', 'PyLong_FromLong']), { 'blas.whl': ['dgemm_'] })
  assert.deepEqual(unresolved([{ ...blas, needs: ['malloc'] }, scipy, lonely], new Set(['malloc', 'PyLong_FromLong'])),
    { 'lonely.whl': ['zgemm_'] })
})

test('a wheel importing a function with another type than the global wheel exports is refused, as is a wasm-ld stub', () => {
  const getrf = sideModuleInfo(sideModuleImporting('env', 'dgetrf_', { params: [0x7f], results: [0x7f] }))
  assert.deepEqual(getrf.needTypes, { dgetrf_: '(i32)->(i32)' })
  const provider = sideModuleInfo(sideModuleImporting('env', 'malloc', { define: true }))
  assert.deepEqual(provider.provideTypes, { malloc: '()->()' })
  const blas = { file: 'blas.whl', global: true, provides: ['dgetrf_'], needs: [], modules: [], provideTypes: { dgetrf_: '(i32)->()' } }
  const numpy = (needTypes: Record<string, string>) => ({ file: 'numpy.whl', needs: ['dgetrf_'], modules: [{ path: 'numpy/linalg/_umath_linalg.so', needTypes }] })
  assert.deepEqual(mistyped([blas, numpy(getrf.needTypes)]),
    { 'numpy.whl': ['numpy/linalg/_umath_linalg.so: dgetrf_ (i32)->(i32), blas.whl has (i32)->()'] },
    'an import of another type than the global wheel exports is refused')
  const fixed = sideModuleInfo(sideModuleImporting('env', 'dgetrf_', { params: [0x7f] }))
  assert.deepEqual(mistyped([blas, numpy(fixed.needTypes)]), {})
  assert.deepEqual(mistyped([numpy(getrf.needTypes)]), {}, 'a name no global wheel provides is for unresolved()')
  assert.throws(() => sideModuleInfo(sideModuleImporting('env', 'f', { stub: 'saxpy_' }), { name: 'blas' }),
    /WHEEL_SIGNATURE_MISMATCH:blas:saxpy_/u, 'a module with a wasm-ld signature stub is refused')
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
