// SPDX-License-Identifier: MIT
// fuzz.ts run <directory>: what fuzz-main.cc prints, from this Node's own engine; fuzz.ts compare <one output> <other>
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const [what, a, b] = process.argv.slice(2)
if (!a || (what === 'compare' && !b)) throw new Error('usage: fuzz.ts run <directory> | fuzz.ts compare <one output> <other>')
if (what === 'compare') {
  const read = (f: string): Map<string, string[]> => { const all = new Map<string, string[]>(); let at: string[] = []; for (const l of readFileSync(f, 'utf8').split('\n')) { const m = /^(\S+\.wasm)(.*)/.exec(l); if (m) all.set(m[1]!, at = [m[2]!.trim()]); else if (l.startsWith('  ')) at.push(l.trim()) } return all }
  const mine = read(a), its = read(b!), n = { same: 0, refused: 0, overflow: 0, calls: 0, differ: 0, missing: 0 }
  for (const [file, want] of its) {
    const got = mine.get(file)
    if (!got) { n.missing++; console.log(file, 'has no output'); continue }
    if (got[0]?.startsWith('refused')) { if (want[0]?.startsWith('refused')) n.same++; else { n.refused++; console.log(file, got[0]) } continue }
    const cut = Math.min(...[got, want].map((x) => { const i = x.findIndex((l) => l.includes('Maximum call stack') || l.includes('not instantiated')); return i < 0 ? 1e9 : i }))
    const i = want.findIndex((l, k) => k < cut && l !== got[k])
    if (cut < 1e9) n.overflow++
    if (i >= 0 || (cut === 1e9 && got.length !== want.length)) { n.differ++; console.log(file, `line ${i}: ${got[i]?.slice(0, 200)}   Node: ${want[i]?.slice(0, 200)}`) } else { n.same++; n.calls += Math.min(cut, want.length) - 1 }
  }
  console.log(JSON.stringify(n)); process.exit(n.differ + n.missing ? 1 : 0)
}
const u32 = new Uint32Array(2), f32 = new Float32Array(u32.buffer), f64 = new Float64Array(u32.buffer), u64 = new BigUint64Array(u32.buffer)
const show = (t: string, v: unknown): string => {
  if (t === 'i32') return (Number(v) >>> 0).toString(16)
  if (t === 'i64') return BigInt.asUintN(64, v as bigint).toString(16)
  if (t === 'f32') { if (Number.isNaN(v)) return 'nan'; f32[0] = Number(v); return u32[0]!.toString(16) }
  if (t === 'f64') { if (Number.isNaN(v)) return 'nan'; f64[0] = Number(v); return u64[0]!.toString(16) }
  return v === null ? 'null' : 'ref'
}
// The types of exports, which the JavaScript interface does not tell
interface Export { name: string, kind: number, type: string[][] | string | null }
function types(bytes: Uint8Array): Export[] {
  let p = 8; const uleb = (): number => { let v = 0, s = 0, c: number; do { c = bytes[p++]!; v += (c & 127) * 2 ** s; s += 7 } while (c & 128); return v }, names: Record<number, string> = { 0x7f: 'i32', 0x7e: 'i64', 0x7d: 'f32', 0x7c: 'f64', 0x7b: 'v128', 0x69: 'exnref' }
  const val = (): string => { const c = bytes[p++]!; if (c === 0x63 || c === 0x64) { const h = bytes[p]; uleb(); return h === 0x69 ? 'exnref' : 'ref' } return names[c] ?? 'ref' }, list = (): string[] => Array.from({ length: uleb() }, val)
  const ft: string[][][] = [], funcs: string[][][] = [], globals: string[] = [], exports: [string, number, number][] = []
  const skip = () => { for (;;) { const o = bytes[p++]!; if (o === 0x0b) return; if (o === 0x43) p += 4; else if (o === 0x44) p += 8; else if (o === 0xfd) { uleb(); p += 16 } else if ([0x41, 0x42, 0x23, 0xd0, 0xd2].includes(o)) uleb() } }
  while (p < bytes.length) {
    const id = bytes[p++], n = uleb(), end = p + n
    if (id === 1) { const n = uleb(); for (let i = 0; i < n; i++) { p++; ft.push([list(), list()]) } }
    if (id === 3) { const n = uleb(); for (let i = 0; i < n; i++) funcs.push(ft[uleb()]!) }
    if (id === 6) { const n = uleb(); for (let i = 0; i < n; i++) { globals.push(val()); p++; skip() } }
    if (id === 7) { const n = uleb(); for (let i = 0; i < n; i++) { const l = uleb(); const name = Buffer.from(bytes.subarray(p, p + l)).toString(); p += l; const kind = bytes[p++]!; exports.push([name, kind, uleb()]) } }
    p = end
  }
  return exports.map(([name, kind, i]) => ({ name, kind, type: kind === 0 ? funcs[i]! : kind === 3 ? globals[i]! : null }))
}
// The types of TypeScript's DOM library are from before exceptions
const { Exception } = WebAssembly as unknown as { Exception: abstract new () => object }
const why = (e: unknown): string => e instanceof Exception ? 'exception' : String((e as Error).message)
for (const file of readdirSync(a).filter((f) => f.endsWith('.wasm')).sort()) {
  const bytes = readFileSync(join(a, file)); let m: WebAssembly.Module, i: WebAssembly.Instance
  try { m = new WebAssembly.Module(bytes) } catch (e) { console.log(`${file} refused ${(e as Error).message}`); continue }
  try { i = new WebAssembly.Instance(m) } catch (e) { console.log(`${file} not instantiated: ${why(e)}`); continue }
  const lines = [file], x = types(bytes); let rnd = 12345; const next = (): number => (rnd = Number(BigInt(rnd) * 48271n % 2147483647n))
  for (let round = 0; round < 3; round++) x.forEach(({ name, kind, type }, k) => {
    if (kind !== 0) return
    const [takes, gives] = type as [string[], string[]]
    const args = takes.map((t) => { const v = next() % 7 ? next() % 100 : next(); return t === 'i64' ? BigInt(v) : t === 'ref' ? null : t === 'f32' ? Math.fround(v) : v })
    if ([...takes, ...gives].some((t) => t === 'v128' || t === 'exnref')) return
    let r: string
    try {
      const v: unknown = (i.exports[name] as (...args: unknown[]) => unknown)(...args)
      r = (gives.length > 1 ? [...v as Iterable<unknown>] : gives.length ? [v] : []).map((v, n) => ' ' + show(gives[n]!, v)).join('')
    } catch (e) { r = ' ' + why(e) }
    lines.push(`  ${k}:${r}`)
  })
  x.forEach(({ name, kind, type }, k) => {
    const e = i.exports[name]
    if (kind === 2) { const w = new Uint32Array((e as WebAssembly.Memory).buffer); let h = 1; for (let n = 0; n < w.length; n++) { h = Math.imul(h ^ w[n]!, 16777619); h ^= h >>> 15 } lines.push(`  ${k}: memory ${w.byteLength} ${(h >>> 0).toString(16)}`) }
    if (kind === 1) lines.push(`  ${k}: table ${(e as WebAssembly.Table).length}`)
    if (kind === 3 && type !== 'v128' && type !== 'exnref') lines.push(`  ${k}: global ${show(type as string, (e as WebAssembly.Global).value)}`)
  })
  console.log(lines.join('\n'))
}
