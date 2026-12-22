// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import binaryen from 'binaryen'
import { casRef, computeCasHash, ContentAddressedStore, MemoryBytesStore, parseCasRef } from '@chronolog/peer-session/kernel'
import {
  captureWarmWasiSnapshot, compileWarmWasiModule, instantiateWarmWasiSnapshot, runWarmWasiSnapshot,
} from './wizer-snapshot-fixture.mjs'
import { present } from './present.mjs'

function compile(wat) {
  const mod = binaryen.parseText(wat)
  try { return /** @type {Uint8Array<ArrayBuffer>} */ (mod.emitBinary()) } finally { mod.dispose() }
}

const wasmBytes = compile(`(module
  (import "wasi_snapshot_preview1" "observe" (func $observe (param i32)))
  (memory (export "memory") 1 32)
  (data (i32.const 8192) "x")
  (global $n (export "n") (mut i64) (i64.const 0))
  (global $private (mut i32) (i32.const 0))
  (global (export "constant") i32 (i32.const 99))
  (func (export "_initialize")
    (call $observe (i32.const -1))
    (drop (memory.grow (i32.const 16)))
    (i32.store8 (i32.const 8192) (i32.const 0))
    (i32.store (i32.const 4095) (i32.const 123456))
    (i32.store (i32.const 1048576) (i32.const 83))
    (global.set $private (i32.const 7))
    (global.set $n (i64.const 9007199254740993)))
  (func (export "_start") (result i32)
    (global.set $n (i64.add (global.get $n) (i64.const 1)))
    (call $observe (i32.add (global.get $private) (i32.load (i32.const 4095))))
    (i32.store (i32.const 4095) (i32.const 0))
    (i32.store (i32.const 1048576) (i32.wrap_i64 (global.get $n)))
    (global.get $private)))`)

const host = output => ({ wasi_snapshot_preview1: { observe: n => output.push(n) } })
const open = store => new ContentAddressedStore({ store })
const encode = value => Buffer.from(JSON.stringify(value))

// Derive the root directly from cold guest bytes, independently of capture.
function coldRoot(memory) {
  const bytes = Buffer.from(memory.buffer), groups = []
  for (let at = 0; at < bytes.length; at += 1024 * 1024) {
    const pages = []
    for (let i = at; i < Math.min(bytes.length, at + 1024 * 1024); i += 4096) {
      const page = bytes.subarray(i, i + 4096)
      pages.push(page.some(Boolean) ? computeCasHash(page) : null)
    }
    groups.push(computeCasHash(encode(pages), /** @type {string[]} */ (pages.filter(Boolean))))
  }
  return computeCasHash(encode({ pageCount: bytes.length / 4096, groups }), groups)
}

test('cold and reopened warm reactors agree on output, globals, growth and every memory byte', async () => {
  const store = new MemoryBytesStore(), log = [], coldLog = []
  const cold = /** @type {Record<string, any>} */ (new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), host(coldLog)).exports)
  cold._initialize()
  const snapshot = await captureWarmWasiSnapshot(open(store), { wasmBytes, imports: host(log) })
  assert.deepEqual(log, [-1])
  assert.equal(snapshot.pageCount, 272)
  assert.equal(snapshot.memoryRoot, coldRoot(cold.memory))
  assert.deepEqual(snapshot.globals, [['n', '9007199254740993'], ['__wizer_3_1', 7]])
  assert.deepEqual(await captureWarmWasiSnapshot(open(store), { wasmBytes, imports: host([]) }), snapshot)
  const compiledModule = compileWarmWasiModule(wasmBytes)
  assert.equal(compileWarmWasiModule(wasmBytes), compiledModule)
  const options = { imports: host(log), compiledModule }
  const warm = await instantiateWarmWasiSnapshot(open(store), snapshot.snapshotRef, options)
  assert.ok(warm instanceof WebAssembly.Instance)
  const compare = () => {
    assert.deepEqual(log, coldLog)
    assert.equal(warm.exports.n.value, cold.n.value)
    assert.deepEqual(new Uint8Array(warm.exports.memory.buffer), new Uint8Array(cold.memory.buffer))
  }
  compare()
  assert.equal(cold._start(), 7)
  assert.equal(warm.exports._start(), 7)
  compare()
  assert.deepEqual(log, [-1, 123463])
  // Reopen with an empty module cache as well as an empty CAS read cache.
  const reopened = './wizer-snapshot-fixture.mjs?reopened'
  const fresh = await import(reopened)
  for (const run of [fresh.runWarmWasiSnapshot, runWarmWasiSnapshot]) {
    const output = []
    const result = await run(open(store), snapshot.snapshotRef, { imports: host(output) })
    assert.deepEqual(output, [123463])
    assert.deepEqual(result, { exitCode: 7, memoryRoot: coldRoot(cold.memory), changedPages: [0, 1, 256] })
  }
})

test('warm admission rejects corrupted leaves and mismatched code before entry', async () => {
  const store = new MemoryBytesStore(), output = []
  const { snapshotRef } = await captureWarmWasiSnapshot(open(store), { wasmBytes, imports: host([]) })
  const options = { imports: host(output), compiledModule: compileWarmWasiModule(wasmBytes) }
  const cas = open(store)
  const corrupt = { async get(hash) {
    const node = present(await cas.get(hash))
    if (node.bytes.length === 4096) node.bytes[0] ^= 1
    return node
  } }
  await assert.rejects(runWarmWasiSnapshot(corrupt, snapshotRef, options), /WIZER_PAGE_DIGEST/, 'corrupted page must not execute')
  const node = present(await cas.get(parseCasRef(snapshotRef)))
  const manifest = JSON.parse(Buffer.from(node.bytes).toString())
  assert.equal(manifest.format, 'chronolog-wizer-snapshot/v1')
  const forged = casRef(await cas.put(encode({ ...manifest, wasmHash: '0'.repeat(64) }), node.links))
  await assert.rejects(runWarmWasiSnapshot(cas, forged, options), /WIZER_WASM_HASH/, 'snapshot must agree with the compiled wasm hash')
  await assert.rejects(runWarmWasiSnapshot(cas, forged, { imports: host(output) }), /WIZER_WASM_HASH/)
  await assert.rejects(runWarmWasiSnapshot(cas, snapshotRef, { ...options, compiledModule: new WebAssembly.Module(wasmBytes) }), /WIZER_WASM_HASH/)
  assert.deepEqual(output, [])
})

test('initialization is metered and implicit starts cannot run during admission', async () => {
  const cas = open(new MemoryBytesStore())
  const bulk = compile(`(module (memory (export "memory") 16)
    (func (export "_initialize") (memory.fill (i32.const 0) (i32.const 0) (i32.const 1048576))))`)
  await assert.rejects(captureWarmWasiSnapshot(cas, { wasmBytes: bulk, maxFuel: 1 }), /WIZER_FUEL_EXHAUSTED/,
    'init cannot overspend its fuel')
  assert.equal((await captureWarmWasiSnapshot(cas, { wasmBytes: bulk, maxFuel: 2 })).pageCount, 256)
  const implicit = compile(`(module (memory (export "memory") 1)
    (func $init (export "_initialize") (unreachable)) (start $init))`)
  await assert.rejects(captureWarmWasiSnapshot(cas, { wasmBytes: implicit }), /start_function/)
})

test('custom reactor exports resume before a WASI proc_exit, including zero-filled growth', async () => {
  const cas = open(new MemoryBytesStore())
  const wasmBytes = compile(`(module
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "heap") 0 1)
    (func (export "setup"))
    (func (export "run") (drop (memory.grow (i32.const 1))) (call $exit (i32.const 12)) (unreachable)))`)
  const snap = await captureWarmWasiSnapshot(cas, { wasmBytes, initExport: 'setup', memoryExport: 'heap' })
  const result = await runWarmWasiSnapshot(cas, snap.snapshotRef, { entryExport: 'run' })
  assert.equal(result.exitCode, 12)
  assert.deepEqual(result.changedPages, Array.from({ length: 16 }, (_, i) => i))
  assert.equal(result.memoryRoot, coldRoot(new WebAssembly.Memory({ initial: 1 })))
})

test('capture rejects shared memory and init changes outside the restorable state', async () => {
  const cas = open(new MemoryBytesStore())
  const shared = compile(`(module (memory (export "memory") 1 1 shared) (func (export "_initialize")))`)
  await assert.rejects(captureWarmWasiSnapshot(cas, { wasmBytes: shared }), /shared_memory/)
  const table = compile(`(module (memory (export "memory") 1)
    (table $t 1 funcref) (func $f) (elem (i32.const 0) $f)
    (func (export "_initialize") (table.set $t (i32.const 0) (ref.null func))))`)
  await assert.rejects(captureWarmWasiSnapshot(cas, { wasmBytes: table }), /WIZER_TABLE_CHANGED/,
    'table contents cannot be silently lost')
})
