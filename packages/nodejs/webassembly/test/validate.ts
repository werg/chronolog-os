// validate.ts <translate> <directories made by json-from-wast>...: what the translator accepts and refuses against what the
// standard's tests say, and whether the engine accepts what it wrote
import { readFileSync, readdirSync, existsSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, basename } from 'node:path'
interface Command { type: string, line: number, filename?: string, text?: string }
interface Count { ok: number, refused: number, broken: number, let: number, stopped: number }
const [tool, ...dirs] = process.argv.slice(2), all: Record<string, Count> = {}
if (!tool) throw new Error('usage: validate.ts <translate> <directories made by json-from-wast>...')
for (const dir of dirs) for (const name of readdirSync(dir)) {
  const file = join(dir, name, `${name}.json`)
  if (!existsSync(file)) continue
  const count: Count = all[name] = { ok: 0, refused: 0, broken: 0, let: 0, stopped: 0 }
  for (const c of (JSON.parse(readFileSync(file, 'utf8')) as { commands: Command[] }).commands) {
    if (!c.filename || c.filename.endsWith('.wat')) continue
    const wasm = join(dir, name, c.filename), out = `/tmp/.cw-${process.pid}.so`
    rmSync(out, { force: true })
    const run = spawnSync(tool, [wasm, out], { encoding: 'utf8' }), said = run.stderr.trim()
    if (c.type === 'assert_invalid' || c.type === 'assert_malformed') {
      if (run.status === 2) count.stopped++
      else { count.let++; console.log(`${name}:${c.line} let through ${c.filename}: ${c.text}`) }
    } else if (run.status === 2) { count.refused++; if (!/not supported/.test(said)) console.log(`${name}:${c.line} ${c.filename} ${said}`) }
    else if (run.status !== 0) { count.broken++; console.log(`${name}:${c.line} ${c.filename} crashed ${run.signal}`) }
    else {
      try { new WebAssembly.Module(readFileSync(out)); count.ok++ } catch (e) { count.broken++; console.log(`${name}:${c.line} ${c.filename} ${String(e).slice(0, 200)}`) }
    }
  }
}
const sum: Count = { ok: 0, refused: 0, broken: 0, let: 0, stopped: 0 }
for (const c of Object.values(all)) for (const k of Object.keys(sum) as (keyof Count)[]) sum[k] += c[k]
console.log(sum)
for (const [name, c] of Object.entries(all)) if (c.refused) console.log(name, c.refused, 'refused of', c.refused + c.ok)
