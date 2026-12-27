// SPDX-License-Identifier: MIT
// spec.ts <out dir> <directory of a json-from-wast suite>...: one file of commands for spec-main.cc with the modules beside it
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
// What wast2json writes, as far as it is read here
type Bits = 'i8' | 'i16' | 'i32' | 'i64' | 'f32' | 'f64'
type Value =
  | { type: 'either', values: Value[] }
  | { type: 'v128', lane_type: Bits, value: string[] }
  | { type: string, value?: string }
interface Action { type: string, module?: string, field: string, args?: Value[] }
interface Command {
  type: string, line: number, filename: string, binary_filename?: string, module_type?: string
  name?: string, instance?: string, module?: string, as: string, text?: string, action: Action, expected?: Value[]
}
const [out, ...suites] = process.argv.slice(2)
if (!out) throw new Error('usage: spec.ts <out dir> <directory of a json-from-wast suite>...')
const hex = (s: string): string => 'x' + Buffer.from(s, 'utf8').toString('hex')
const bits = { i8: 8, i16: 16, i32: 32, i64: 64, f32: 32, f64: 64 }
const one = (type: Bits, v: string): string => v.startsWith('nan:') ? (v === 'nan:canonical' ? 'nc' : 'na') : BigInt.asUintN(bits[type], BigInt(v)).toString(16)
const isBits = (type: string): type is Bits => Object.hasOwn(bits, type)
function value(v: Value): string {
  if ('values' in v) return v.values.map(value).join('/')
  if ('lane_type' in v) return `v128:${v.lane_type}:${v.value.map((x) => one(v.lane_type, x)).join(',')}`
  if (isBits(v.type) && v.value !== undefined) return `${v.type}:${one(v.type, v.value)}`
  return `${v.type}:${v.value === undefined ? 'any' : v.value}` // references
}
mkdirSync(out, { recursive: true })
const lines: string[] = []; let n = 0
for (const suite of suites) for (const name of readdirSync(suite).sort()) {
  const dir = join(suite, name); const { commands } = JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8')) as { commands: Command[] }
  lines.push(`file ${basename(suite)}/${name}`)
  const file = (c: Command): string => { const to = `${n++}.wasm`; copyFileSync(join(dir, c.binary_filename ?? c.filename), join(out, to)); return to }
  const text = (c: Command): boolean => (c.module_type ?? 'binary') === 'text' && !c.binary_filename
  const act = (a: Action): string => [a.type === 'get' ? 'get' : 'call', a.module ? hex(a.module) : '-', hex(a.field), ...(a.args ?? []).map(value)].join(' ')
  for (const c of commands) switch (c.type) {
    case 'module': lines.push(`module ${c.line} ${file(c)} ${c.name ? hex(c.name) : '-'}`); break
    case 'module_definition': lines.push(`define ${c.line} ${file(c)} ${c.name ? hex(c.name) : '-'}`); break
    case 'module_instance': lines.push(`instance ${c.line} ${c.instance ? hex(c.instance) : '-'} ${c.module ? hex(c.module) : '-'}`); break
    case 'register': lines.push(`register ${c.line} ${c.name ? hex(c.name) : '-'} ${hex(c.as)}`); break
    case 'action': lines.push(`action ${c.line} ${act(c.action)}`); break
    case 'assert_return': lines.push(`return ${c.line} ${act(c.action)} = ${(c.expected ?? []).map(value).join(' ')}`); break
    case 'assert_trap': case 'assert_exhaustion': case 'assert_exception':
      lines.push(`${c.type.slice(7)} ${c.line} ${hex(c.text ?? '')} ${act(c.action)}`); break
    case 'assert_unlinkable': case 'assert_uninstantiable': case 'assert_invalid': case 'assert_malformed':
      if (!text(c)) lines.push(`${c.type.slice(7)} ${c.line} ${file(c)} ${hex(c.text ?? '')}`); break
    default: lines.push(`skip ${c.line} ${c.type}`)
  }
}
writeFileSync(join(out, 'commands'), lines.join('\n') + '\n')
console.log(`${n} modules, ${lines.length} commands`)
