// SPDX-License-Identifier: MIT
// Runs programs through the native engine (packages/wasi-jet) and the canonical one and compares exit, output, writes, reads and fuel.
//   node scripts/jet-difftest.mjs [--seed 1] [--programs 200] [--scripts 50] [--no-image]
// Prints each difference with the name or seed that repeats it (--seed N --programs 1), and fails if there is one.
import { parseArgs } from 'node:util'
import * as k from '@chronolog/peer-session/kernel'
import { compareEngines, compareProgram, generatedScript, imageOs, imageScripts, limitRuns, shellRun } from '../tests/fixtures/jet-differential.mjs'

const { values } = parseArgs({ options: { seed: { type: 'string', default: '1' }, programs: { type: 'string', default: '200' }, scripts: { type: 'string', default: '50' }, 'no-image': { type: 'boolean' } } })
const seed = Number(values.seed), programs = Number(values.programs), scripts = Number(values.scripts)
if (![seed, programs, scripts].every(Number.isSafeInteger)) throw new Error('--seed, --programs and --scripts take whole numbers')

/** @type {Record<string, number>} */
const count = {}
let differences = 0
/** @param {import('../tests/fixtures/jet-differential.mjs').Compared} result */
function report({ name, engine, difference, outcome }) {
  const key = `${engine}, ${outcome.replace(/^exit [1-9]\d*$/u, 'exit not 0')}`
  count[key] = (count[key] ?? 0) + 1
  if (difference === null) return
  differences++
  console.log(`DIFFERENT ${name}: ${difference}`)
}
if (!values['no-image']) {
  /** @type {(() => unknown)[]} */
  const closing = []
  try {
    const os = await imageOs({ after: close => closing.push(close) })
    for (const [name, script] of imageScripts(os.commands)) {
      const result = await compareEngines(name, shellRun(os, script))
      console.log(`${name}: ${result.engine}, ${result.outcome}`)
      report(result)
    }
    for (let i = 0; i < scripts; i++) report(await compareEngines(`script ${seed + i}`, shellRun(os, generatedScript(seed + i))))
  } finally { for (const close of closing) await close() }
}
const cas = new k.ContentAddressedStore({ store: new k.MemoryBytesStore() })
for (const [name, options] of await limitRuns(cas)) report(await compareEngines(name, options))
for (let i = 0; i < programs; i++) for (const result of await compareProgram(cas, seed + i)) report(result)
console.log(JSON.stringify(count))
console.log(`${differences} differences in ${Object.values(count).reduce((a, b) => a + b, 0)} runs from seed ${seed}`)
if (differences) process.exitCode = 1
