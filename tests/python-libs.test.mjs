// SPDX-License-Identifier: MIT
// Python libraries lock their Wasm extension members by digest and refuse native binaries.
import test from 'node:test'
import assert from 'node:assert/strict'
import binaryen from 'binaryen'
import { createHash } from 'node:crypto'
import { ContentAddressedStore, MemoryBytesStore, decodePackageNode, decodeTreeNode, parseCasRef, readBlobDag } from '@chronolog/records'
import pins from '../packages/wasm-os/src/python-libs.json' with { type: 'json' }
import { putPythonLibrary } from '../packages/wasm-os/src/python-libs.mjs'
import { lockEnv, ENV_MANIFEST_FORMAT } from '../packages/wasm-os/src/env.mjs'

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

function wheel(path, bytes) {
  const files = [[path, bytes], ['demo-1.dist-info/WHEEL', Buffer.from('Root-Is-Purelib: false\n')]]
  const local = [], central = [], end = Buffer.alloc(22)
  let offset = 0
  for (const [member, data] of files) {
    const name = Buffer.from(member), header = Buffer.alloc(30), cd = Buffer.alloc(46)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(name.length, 26)
    cd.writeUInt32LE(0x02014b50)
    cd.writeUInt32LE(data.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(name.length, 28)
    cd.writeUInt32LE(offset, 42)
    local.push(header, name, data)
    central.push(cd, name)
    offset += header.length + name.length + data.length
  }
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(Buffer.concat(central).length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, ...central, end])
}

function elf(machine) {
  const bytes = Buffer.alloc(64)
  bytes.set([127, 69, 76, 70, 2, 1, 1])
  bytes.writeUInt16LE(machine, 18)
  return bytes
}

test('putPythonLibrary locks loadable Wasm PIC members and rejects native wheels', async () => {
  const store = new MemoryBytesStore()
  const cas = new ContentAddressedStore({ store })
  const path = 'demo/demo.cpython-313-wasm32-wasi.so'
  const digest = bytes => createHash('sha256').update(bytes).digest('hex')
  const pin = { name: 'demo', version: '1', url: 'https://example.test/demo.whl' }
  const spec = 'python-lib:1'
  const install = async (archive, precompile = false) => {
    pin.sha256 = digest(archive)
    return putPythonLibrary(cas, pin.name, spec, () => new Response(archive), precompile)
  }
  pins.push(pin)
  try {
    const archive = wheel(path, pic)
    const installed = await install(archive)
    const locked = await lockEnv({ format: ENV_MANIFEST_FORMAT, packages: { demo: spec } },
      { cas, fetchFn: () => new Response(archive) })
    assert.deepEqual(locked.packages.demo, installed)
    const cold = new ContentAddressedStore({ store })
    const pkg = decodePackageNode((await cold.get(parseCasRef(installed.ref))).bytes)
    const tree = decodeTreeNode((await cold.get(parseCasRef(pkg.tool.libRoot))).bytes)
    assert.deepEqual(installed.wasmExtensions, [{ path, ref: tree.entries[path], sha256: digest(pic) }])
    const metadata = await readBlobDag(cold, parseCasRef(pkg.files['manifest.json']), 'public')
    assert.deepEqual(JSON.parse(Buffer.from(metadata)).wasmExtensions, installed.wasmExtensions)
    for (const [member, data] of [[path, elf(243)], [path, Buffer.from('feedfacf', 'hex')],
      [path, Buffer.from('MZ')], [path, pic.slice(0, 5)], ['demo.pyd', Buffer.from('MZ')], ['demo.dll', pic]]) {
      await assert.rejects(install(wheel(member, data)), /PYPI_NATIVE_EXTENSION/, 'invalid wheel binary must be refused')
    }
    await assert.rejects(install(wheel(path, elf(243)), true), /PYPI_NATIVE_EXTENSION/)
    await assert.rejects(install(wheel('demo.py', Buffer.from('x=1'))), /PYPI_NOT_PURE/)
  } finally {
    pins.pop()
  }
})
