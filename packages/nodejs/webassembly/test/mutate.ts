// SPDX-License-Identifier: MIT
// mutate.ts <translate> <scratch dir> <count> <seed> <directory of modules>...: modules with a few bytes changed. The translator and this Node must agree
// which are valid, and what comes out must be valid too
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const [tool, dir, count, seed, ...from] = process.argv.slice(2)
if (!tool || !dir || !count || !seed) throw new Error('usage: mutate.ts <translate> <scratch dir> <count> <seed> <directory of modules>...')
let rnd = +seed + 1; const next = (n: number): number => (rnd = Number(BigInt(rnd) * 48271n % 2147483647n)) % n
const sources = from.flatMap((d) => readdirSync(d, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.wasm')).map((f) => join(d, f)))
rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
const files: string[] = [], all: Buffer<ArrayBuffer>[] = [], codes = [0, 1, 2, 3, 4, 5, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x1a, 0x1b, 0x1f, 0x20, 0x21, 0x22, 0x23, 0x28, 0x36, 0x41, 0x40, 0x6a, 0x70, 0x6f, 0x7b, 0x7e, 0x7f, 0x80, 0xd0, 0xd2, 0xfc, 0xfd, 0xfe, 0xff]
for (let i = 0; i < +count; i++) {
  const b = readFileSync(sources[next(sources.length)]!); if (b.length > 20000) continue
  for (let k = next(3); k >= 0; k--) {
    const at = 8 + next(Math.max(1, b.length - 8)), how = next(5)
    if (how === 0) b[at] = next(256); else if (how === 1) b[at] = codes[next(codes.length)]!; else if (how === 2) b[at] = b[at]! ^ (1 << next(8))
    else if (how === 3) { const to = 8 + next(b.length - 8); if (at < b.length && to < b.length) b[at] = b[to]! } else b[at] = b[at]! + 1
  }
  const f = join(dir, `${i}.wasm`); writeFileSync(f, b); files.push(f); all.push(b)
}
const run = spawnSync(tool, [], { input: files.join('\n') + '\n', maxBuffer: 1 << 28 }), lines = run.stdout.toString().trimEnd().split('\n'), n = { valid: 0, refused: 0, wrong: 0, stricter: 0, broken: 0 }
if (run.status !== 0 || lines.length !== files.length) { console.log('the translator died', run.signal, run.status, files[lines.length], run.stderr.toString().slice(0, 2000)); process.exit(1) }
files.forEach((f, i) => {
  const ours = lines[i] === 'ok'; let theirs: string | null = null; try { new WebAssembly.Module(all[i]!) } catch (e) { theirs = (e as Error).message }
  if (ours) { try { new WebAssembly.Module(readFileSync(f.replace('.wasm', '.so'))) } catch (e) { n.broken++; console.log(f, 'broken output:', (e as Error).message.slice(0, 300)) } }
  if (ours && theirs === null) n.valid++; else if (!ours && theirs !== null) n.refused++
  else if (ours) { n.wrong++; console.log(f, 'accepted, Node:', theirs?.slice(0, 300)) } else { n.stricter++; console.log(f, lines[i], '(Node takes it)') }
})
console.log(JSON.stringify(n))
