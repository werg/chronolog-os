// SPDX-License-Identifier: MIT
// The image has no program that Chronolog would refuse to compile (`wasi:module_too_complex`): one with a function whose locals
// times blocks pass WASM_COMPILE_BUDGET. What a run compiles is checked, not the program as it was built.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { WASM_CONTINUATION_COMPILER } from '@chronolog/materializer'
import { WASM_COMPILE_BUDGET, wasmCompileCost } from '@chronolog/peer-session/kernel'
import { forms } from '../packages/image/prepare.ts'
import { jobProgram, withinBudget } from '../packages/image/program.ts'
import { tempDir } from './temp-dir.ts'

const LOCALS = 5000

const leb = (n: number) => { const out: number[] = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b) } while (n); return out }
const section = (id: number, body: number[]) => [id, ...leb(body.length), ...body]

/** A module whose one function has LOCALS i32 locals and `blocks` empty blocks, or loops if `loops`; a side module (with dylink.0) if `side`. */
function module(blocks: number, { side = false, loops = false } = {}) {
  const body = [1, ...leb(LOCALS), 0x7f]
  for (let i = 0; i < blocks; i++) body.push(loops ? 0x03 : 0x02, 0x40, 0x0b)
  body.push(0x0b)
  const dylink = side ? section(0, [8, ...Buffer.from('dylink.0'), 1, 4, 0, 0, 0, 0]) : []
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...dylink,
    ...section(1, [1, 0x60, 0, 0]), ...section(3, [1, 0]), ...section(10, [1, ...leb(body.length), ...body])])
}
const over = module(Math.ceil(WASM_COMPILE_BUDGET / LOCALS) + 1)
const under = module(Math.floor(WASM_COMPILE_BUDGET / LOCALS))
// Under the budget as it is, and over it once built: a loop asks whether to stop, which takes blocks around it
const half = (blocks: number) => Math.floor(WASM_COMPILE_BUDGET / LOCALS / blocks)
const builtOver = module(half(2), { loops: true }), builtOverSide = module(half(2), { side: true, loops: true })
const builtUnder = module(half(4)), builtUnderSide = module(half(4), { side: true })

test('a program over the budget is not made a job, and one under it is', async () => {
  await assert.rejects(async () => { await jobProgram(over) }, /compile_cost: function \d+ has 500\d locals/u)
  assert.doesNotThrow(() => { withinBudget(under, 'bin/x') })
})

test('a program with atomic instructions becomes a job and a tool: they are gone in what a run compiles', async t => {
  // (memory 1 1 shared) (func (drop (i32.atomic.rmw.add (i32.const 0) (i32.const 1))) (atomic.fence)), with locals and blocks enough to be counted
  const body = [1, ...leb(LOCALS), 0x7f, 0x41, 0, 0x41, 1, 0xfe, 0x1e, 2, 0, 0x1a, 0xfe, 3, 0, ...Array.from({ length: half(4) }, () => [0x02, 0x40, 0x0b]).flat(), ...Array.from({ length: half(1) }, () => [0x01, 0x01]).flat(), 0x0b]
  const atomic = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...section(1, [1, 0x60, 0, 0]), ...section(3, [1, 0]), ...section(5, [1, 3, 1, 1]),
    ...section(10, [1, ...leb(body.length), ...body])])
  assert.ok(WebAssembly.validate(atomic))
  assert.equal(wasmCompileCost((await jobProgram(atomic)).bytes), null)
  const dir = tempDir(t, 'compile-budget-')
  writeFileSync(join(dir, 'atomic.wasm'), atomic)
  await forms.tool(join(dir, 'atomic.wasm'), 'command', join(dir, 'tool'))
  assert.equal(wasmCompileCost(readFileSync(join(dir, 'tool/wasm'))), null)
})

test('nor does the image take a program, or an extension module, whose build is over it', async t => {
  assert.equal(wasmCompileCost(builtOver), null, 'the module itself is under the budget')
  const dir = tempDir(t, 'compile-budget-'), put = (path: string, bytes: Uint8Array | string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), bytes) }
  put('under.wasm', builtUnder); put('over.wasm', builtOver)
  await forms.tool(join(dir, 'under.wasm'), 'command', join(dir, 'tool'))
  await assert.rejects(forms.tool(join(dir, 'over.wasm'), 'command', join(dir, 'none')), /^Error: PROGRAM_TOO_COMPLEX: .*over\.wasm as a run makes it: function 0/u)
  put('job.json', JSON.stringify({ maxMemoryBytes: 64 << 20, stackMemoryBytes: 1 << 20, maxCounterBytes: 32, profile: { compiler: WASM_CONTINUATION_COMPILER, polls: 'io+fuel' } }))
  put('good/demo/_x.so', builtUnderSide); put('bad/demo/_x.so', builtOverSide)
  await forms.modules(join(dir, 'good'), join(dir, 'job.json'), join(dir, 'modules'))
  assert.equal(readdirSync(join(dir, 'modules/builds')).length, 1)
  await assert.rejects(forms.modules(join(dir, 'bad'), join(dir, 'job.json'), join(dir, 'none')), /compile_cost/u)
})
