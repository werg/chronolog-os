// SPDX-License-Identifier: MIT
// shared.mjs <directory with shared.wasm, of fixtures/shared.wat>: an instance uses what another thread added to its memory, without a look at `buffer` in between
import { Worker, isMainThread, workerData } from 'node:worker_threads'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
if (isMainThread) {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 8, shared: true }), module = new WebAssembly.Module(readFileSync(join(process.argv[2], 'shared.wasm')))
  const x = new WebAssembly.Instance(module, { e: { memory } }).exports, cell = new Int32Array(memory.buffer)
  const trap = (f) => { try { return f() } catch (e) { return `${e.name}: ${e.message}` } }
  const w = new Worker(new URL(import.meta.url), { workerData: { memory, module } }), ended = new Promise((resolve) => w.on('exit', resolve))
  console.log('before', trap(() => x.load(70000)), trap(() => x.fill(65536, 1, 4)), x.size())
  Atomics.wait(cell, 0, 0, 20000)
  console.log('after', x.load(70000), x.load8(131071), x.fill(65536, 1, 4), x.load(65536), x.add(131064, 5), x.add(131064, 5), x.size(), memory.buffer.byteLength)
  console.log('further', trap(() => x.load(131069)), trap(() => x.load(-1)), trap(() => x.fill(131070, 1, 4)), trap(() => x.add(131072, 1)))
  console.log(await ended)
} else {
  const { memory, module } = workerData, x = new WebAssembly.Instance(module, { e: { memory } }).exports
  x.grow(1); x.store(70000, 42); x.store(131068, 0x07000000); x.store(0, 1); Atomics.notify(new Int32Array(memory.buffer), 0)
}
