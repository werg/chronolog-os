// SPDX-License-Identifier: MIT
// calls.mjs <directory with api.wasm>: what a call costs in each direction
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
const m = new WebAssembly.Module(readFileSync(join(process.argv[2], 'api.wasm'))), env = { log () {}, twice: (x) => x * 2, pair: () => [1, 2.5], big: (x) => x, fail () {}, limit: 1, jstag: WebAssembly.JSTag }
const x = new WebAssembly.Instance(m, { env }).exports, o = {}, n = 20000
const time = (name, f) => { const t = performance.now(); for (let i = 0; i < n; i++) f(i); console.log(`${name}: ${((performance.now() - t) / n * 1000).toFixed(2)} us`) }
time('nothing', () => {}); time('a function of scripts', env.twice); time('a native function', () => process.umask()); time('Math.imul', (i) => Math.imul(i, 3)); time('add1', (i) => x.add1(i)); time('add1, no wrapper', x.add1)
time('call through the table to an import', (i) => x.call(1, i)); time('big, out and back', () => x.big(5n)); time('same(object, null)', () => x.same(o, null)); time('same(null, function)', () => x.same(null, x.add1)); time('pair', () => x.pair()); time('trap', () => { try { x.trap() } catch {} }); time('memory.buffer', () => x.memory.buffer)
