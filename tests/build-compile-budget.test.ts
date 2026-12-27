// SPDX-License-Identifier: MIT
// The image has no program that Chronolog would refuse to compile (`wasi:module_too_complex`): one with a function whose locals
// times blocks pass WASM_COMPILE_BUDGET. What a run compiles is checked, which may pass the budget where the program does not.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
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
  await assert.rejects(jobProgram(over, { what: 'bin/x' }), /^Error: PROGRAM_TOO_COMPLEX: bin\/x: function 0 has 5000 locals in /u)
  assert.doesNotThrow(() => { withinBudget(under, 'bin/x') })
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
