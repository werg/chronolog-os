// SPDX-License-Identifier: MIT
// bench.mjs <bench.wasm> [divide] [only]: the functions of bench.c from JavaScript, in any engine; `divide` makes each that many times shorter, for a slow one
import { readFileSync } from 'node:fs'
const [file, divide = '1', only = ''] = process.argv.slice(2), x = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(file))).exports
for (const [name, n] of [['bench_hash', 150], ['bench_sort', 40], ['bench_matrix', 80], ['bench_calls', 32], ['bench_map', 400]]) {
  if (!name.includes(only)) continue
  const work = Math.max(1, Math.round(n / +divide)), run = x[name]
  for (let again = 0; again < 2; again++) { const t = performance.now(), r = run(work); console.log(`${name}(${work}) ${r >>> 0}: ${((performance.now() - t) * n / work).toFixed(1)} ms for ${n}`) }
}
