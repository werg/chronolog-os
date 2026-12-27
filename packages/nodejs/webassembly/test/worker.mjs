// SPDX-License-Identifier: MIT
// worker.mjs <directory with api.wasm>: api.mjs in two workers, one after the other, then a module and a shared memory in messages between threads
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
// (import "e" "m" (memory 1 3 shared)) (func (export "add") (param i32) (result i32) adds it to the number at 64, and gives what is there then)
const add = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 6, 1, 0x60, 1, 0x7f, 1, 0x7f, 2, 9, 1, 1, 0x65, 1, 0x6d, 2, 3, 1, 3, 3, 2, 1, 0, 7, 7, 1, 3, 0x61, 0x64, 0x64, 0, 0, 10, 16, 1, 14, 0, 0x41, 0xc0, 0, 0x20, 0, 0xfe, 0x1e, 2, 0, 0x20, 0, 0x6a, 0x0b])
if (isMainThread) {
  const end = (w) => new Promise((resolve, reject) => { w.on('error', reject); w.on('exit', resolve) })
  for (let i = 0; i < 2; i++) console.log('api.mjs in a worker ends with', await end(new Worker(new URL('./api.mjs', import.meta.url), { argv: process.argv.slice(2) })))
  const m = new WebAssembly.Memory({ initial: 1, maximum: 3, shared: true }), module = new WebAssembly.Module(add)
  const w = new Worker(fileURLToPath(import.meta.url), { workerData: { m, module, same: m } }), ended = end(w), had = m.buffer
  Atomics.wait(new Int32Array(had), 0, 0, 20000)
  console.log('the memory has', new Int32Array(had)[0], 'and', had.byteLength, m.buffer.byteLength, 'bytes, and further on', new Int32Array(m.buffer)[20000])
  console.log('the worker ends with', await ended)
  const twice = structuredClone({ m, module, list: [module] })
  console.log(twice.m !== m, twice.m instanceof WebAssembly.Memory, new Int32Array(twice.m.buffer)[0], twice.module === twice.list[0], new WebAssembly.Instance(twice.module, { e: { m: twice.m } }).exports.add(1))
  for (const v of [new WebAssembly.Memory({ initial: 1 }), new WebAssembly.Table({ initial: 1, element: 'anyfunc' })]) try { structuredClone(v); console.log('cloned') } catch (e) { console.log(e.name) }
} else {
  const { m, module, same } = workerData, x = new WebAssembly.Instance(module, { e: { m } }).exports
  console.log('one memory', m === same, 'adds', x.add(40), x.add(2), 'grows from', m.grow(1)); new Int32Array(m.buffer)[20000] = 7
  Atomics.store(new Int32Array(m.buffer), 0, 42); Atomics.notify(new Int32Array(m.buffer), 0); parentPort?.close()
}
