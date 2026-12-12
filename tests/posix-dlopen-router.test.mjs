import test from 'node:test'
import assert from 'node:assert/strict'
import binaryen from 'binaryen'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { createDynamicLinker, createPageVfs, RTLD_GLOBAL, RTLD_LOCAL, RTLD_NOW } from '../packages/wasm-os/src/posix.mjs'
import { installWasmWheelExtension, loadCpythonExtension } from '../packages/wasm-os/src/cpython.mjs'
import { inspectBinaryFormat, resolveExecutionBackend, createUnifiedLauncher, lockEnv, ENV_MANIFEST_FORMAT } from '../packages/wasm-os/src/env.mjs'

function compile(wat, layout) {
  const mod = binaryen.parseText(wat)
  try {
    if (layout) mod.addCustomSection('dylink.0', Uint8Array.of(1, 4, ...layout))
    return mod.emitBinary()
  } finally { mod.dispose() }
}
const pic = compile(`(module
  (import "env" "memory" (memory 1))
  (import "env" "__indirect_function_table" (table 1 funcref))
  (import "env" "__stack_pointer" (global $sp (mut i32)))
  (import "env" "__memory_base" (global $base i32))
  (import "env" "__table_base" (global $table i32))
  (func (export "__wasm_apply_data_relocs") (i32.store (global.get $base) (global.get $table)))
  (func (export "__wasm_call_ctors")
    (i32.store (global.get $base) (i32.add (i32.load (global.get $base)) (i32.const 41))))
  (func $answer (export "answer") (result i32) (i32.load (global.get $base)))
  (elem (global.get $table) $answer)
  (func (export "PyInit_demo") (result i32) (global.get $base))
  (func (export "stack") (result i32) (global.get $sp)))`, [12, 4, 1, 0])
const dependent = compile(`(module
  (import "env" "answer" (func $answer (result i32)))
  (func (export "call") (result i32) (call $answer)))`)
function linker() {
  const vfs = createPageVfs({ 'demo.so': pic, 'other.wasm': pic, 'consumer.so': dependent })
  const memory = new WebAssembly.Memory({ initial: 1 })
  const table = new WebAssembly.Table({ initial: 1, element: 'anyfunc' })
  return { table, memory, ld: createDynamicLinker({ vfs, memory, table }) }
}

test('real dylink.0 PIC relocates memory and functions, respects visibility and refcounts', () => {
  function run() {
    const { ld, table, memory } = linker()
    const handle = ld.dlopen('demo.so', RTLD_LOCAL | RTLD_NOW)
    assert.equal(handle, 1)
    assert.equal(ld.dlsym(handle, 'answer')(), 42)
    assert.equal(table.get(1)(), 42)
    assert.equal(ld.dlsym(handle, 'stack')(), 65536)
    assert.equal(ld.dlopen('consumer.so'), null, 'local symbols must stay private')
    assert.match(ld.dlerror(), /ENOEXEC/)
    assert.equal(ld.dlerror(), null)
    assert.equal(ld.dlopen('demo.so', RTLD_GLOBAL | RTLD_NOW), handle)
    const other = ld.dlopen('other.wasm')
    assert.equal(ld.dlsym(other, 'PyInit_demo')(), 65552)
    assert.equal(table.get(2)(), 43)
    assert.equal(ld.dlsym(ld.dlopen('consumer.so'), 'call')(), 42)
    assert.equal(ld.dlclose(handle), 0)
    assert.equal(ld.dlsym(0, 'answer')(), 42)
    assert.equal(ld.dlclose(handle), 0)
    assert.equal(ld.dlsym(0, 'answer'), null)
    assert.equal(ld.dlsym(handle, 'answer'), null)
    assert.equal(ld.dlclose(handle), null)
    assert.equal(ld.dlerror(), 'invalid handle')
    return { handle, other, bytes: Buffer.from(memory.buffer), slots: table.length }
  }
  assert.deepEqual(run(), run())
})

// A stored wheel member, read through the same bounded ZIP reader as pure wheels.
function wheel(path, bytes) {
  const name = Buffer.from(path), header = Buffer.alloc(30), cd = Buffer.alloc(46), end = Buffer.alloc(22)
  header.writeUInt32LE(0x04034b50)
  header.writeUInt16LE(name.length, 26)
  cd.writeUInt32LE(0x02014b50)
  cd.writeUInt32LE(bytes.length, 20)
  cd.writeUInt32LE(bytes.length, 24)
  cd.writeUInt16LE(name.length, 28)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(cd.length + name.length, 12)
  end.writeUInt32LE(header.length + name.length + bytes.length, 16)
  return Buffer.concat([header, name, bytes, cd, name, end])
}

test('CPython loads a pinned Wasm wheel member from reopened CAS, never a native .so', async () => {
  const store = new MemoryBytesStore()
  const cas = new ContentAddressedStore({ store })
  const path = 'lib/demo.cpython-313-wasm32-wasi.so'
  const installed = await installWasmWheelExtension(cas, { path, wheelBytes: wheel(path, pic) })
  assert.equal((await installWasmWheelExtension(cas, { path: 'demo.wasm', bytes: pic })).ref, installed.ref)
  const cold = new ContentAddressedStore({ store })
  const { ld } = linker()
  const { handle, module } = await loadCpythonExtension(cold, ld, installed)
  assert.equal(module, 65536)
  assert.equal(ld.dlsym(handle, 'answer')(), 42)
  assert.equal(ld.dlclose(handle), 0)
  await assert.rejects(loadCpythonExtension(cold, ld, { ...installed, sha256: 'changed' }), /EFAULT/)
  await assert.rejects(loadCpythonExtension(cold, ld, { ...installed, path: 'missing.so' }), /ENOEXEC/)
  await assert.rejects(installWasmWheelExtension(cas, { path, bytes: elf(243) }), /ENOEXEC/)
  await assert.rejects(installWasmWheelExtension(cas, { path, bytes: pic, expectedSha256: 'wrong' }), /EFAULT/)
})

function elf(machine) {
  const bytes = Buffer.alloc(64)
  bytes.set([127, 69, 76, 70, 2, 1, 1])
  bytes.writeUInt16LE(machine, 18)
  return bytes
}

test('execution policy admits supported ELF64 and Wasm targets only', async () => {
  assert.deepEqual(inspectBinaryFormat(elf(243)), { format: 'elf', arch: 'rv64' })
  assert.deepEqual(inspectBinaryFormat(elf(183)), { format: 'elf', arch: 'arm64' })
  assert.throws(() => inspectBinaryFormat(elf(62)), /ENOEXEC/)
  assert.throws(() => inspectBinaryFormat(elf(183).slice(0, 10)), /ENOEXEC/)
  assert.throws(() => inspectBinaryFormat(Buffer.from('text')), /ENOEXEC/)
  assert.deepEqual(resolveExecutionBackend({ bytes: pic }), { backend: 'wasi-proc-v3', reason: 'native-wasi' })
  assert.deepEqual(resolveExecutionBackend({ bytes: pic, requiresKernel: true, kernelArch: 'arm64' }),
    { backend: 'linux-arm64', reason: 'kernel-required' })
  assert.equal(resolveExecutionBackend({ bytes: pic, policy: 'linux-rv64' }).backend, 'linux-rv64')
  assert.throws(() => resolveExecutionBackend({ bytes: elf(243), policy: 'linux-arm64' }), /ENOEXEC/)
  assert.throws(() => resolveExecutionBackend({ bytes: elf(243), policy: 'wasm-only' }), /EACCES/, 'no kernel via wasm-only')
  assert.throws(() => resolveExecutionBackend({ bytes: pic, policy: 'wasm-only', requiresKernel: true }), /EACCES/)
  await assert.rejects(lockEnv({ format: ENV_MANIFEST_FORMAT, executionBackend: 'remote' }), /EINVAL/)
})

test('launcher follows shebang PATH, applies locked policy and passes stable clock and ID to the VM', async () => {
  const { runOnMachine } = await import('../packages/vm/src/machines.mjs')
  const vfs = createPageVfs({ '/bin/python': pic, '/bin/rv': elf(243), '/bin/arm': elf(183),
    '/script': Buffer.from('#!/usr/bin/env python -B\n'), '/cycle': Buffer.from('#!/cycle'),
    '/elfscript': Buffer.from('#!/bin/rv') })
  const calls = []
  const result = { stdout: 'done', stderr: '', exitCode: 0 }
  const app = { session: { authorCommand: async command => { calls.push(command); return {} } },
    sync: async () => {}, query: async () => ({ result }) }
  const runOnOs = async (_, options) => { calls.push(options); return { result } }
  const launch = createUnifiedLauncher({ app, vfs, runOnOs, runOnMachine })
  const options = { operationId: 'launch-1', authorTimeMs: 42, argv: ['/script', 'file'] }
  const first = await launch(options)
  assert.equal(first.backend, 'wasi-proc-v3')
  assert.deepEqual(calls[0].argv, ['/bin/python', '-B', '/script', 'file'])
  assert.deepEqual(await launch(options), first)
  assert.deepEqual(calls[0], calls[1])
  assert.equal((await launch({ ...options, operationId: 'launch-2', argv: ['arm'] })).backend, 'linux-arm64')
  assert.equal(calls[2].topic, 'vm/linux-arm64')
  assert.equal(calls[2].authorTimeMs, 42)
  assert.equal(calls[2].commandId, 'launch-2')
  const rv = await launch({ ...options, operationId: 'launch-3', argv: ['/elfscript'] })
  assert.equal(rv.backend, 'linux-rv64')
  assert.equal(rv.reason, 'elf')
  assert.deepEqual(rv.receipt.result, result)
  assert.deepEqual(calls[3].input.command.argv, ['/bin/rv', '/elfscript'])
  await assert.rejects(launch({ ...options, argv: ['/cycle'] }), /ELOOP/)
  await assert.rejects(launch({ ...options, argv: ['missing'] }), /ENOENT/)
  const lock = await lockEnv({ format: ENV_MANIFEST_FORMAT, executionBackend: 'wasm-only' })
  const restricted = createUnifiedLauncher({ app, vfs, runOnOs, runOnMachine, env: lock.policy.env })
  await assert.rejects(restricted({ ...options, argv: ['/elfscript'] }), /EACCES/)
  assert.equal(calls.length, 4)
})


test('PATH selects an available native variant or the matching Linux workload', async () => {
  const vfs = createPageVfs({ '/rv/app': elf(243), '/arm/app': elf(183), '/wasm/app': pic })
  const run = async (_, { argv }) => ({ result: { stdout: argv[0], stderr: '', exitCode: 0 } })
  const launch = createUnifiedLauncher({ vfs, runOnOs: run, runOnMachine: run,
    env: { PATH: '/rv:/arm:/wasm' }, kernelArch: 'arm64' })
  const request = { argv: ['app'], operationId: 'native', authorTimeMs: 1 }
  assert.equal((await launch(request)).stdout, '/wasm/app')
  assert.equal((await launch({ ...request, operationId: 'kernel', requiresKernel: true })).stdout, '/arm/app')
  assert.equal((await launch({ ...request, operationId: 'rv', argv: ['/rv/app'] })).stdout, '/rv/app')
})
