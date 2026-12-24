// SPDX-License-Identifier: MIT
// The native engine answers what the canonical one does: `scripts/jet-difftest.mjs`, a little of it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import * as k from '@chronolog/peer-session/kernel'
import { compareEngines, compareProgram, generatedScript, imageOs, imageScripts, limitRuns, shellRun } from './fixtures/jet-differential.mjs'

const native = new URL('../packages/wasi-jet/wasmtime-' + process.platform + '-' + process.arch + '.node', import.meta.url)
const skip = !existsSync(native) && 'Run npm run build --prefix packages/wasi-jet first'
const store = () => new k.ContentAddressedStore({ store: new k.MemoryBytesStore() })

test('programs at the limits of depth, processes and memory end alike in both engines', { skip, timeout: 300_000 }, async () => {
  const results = []
  for (const [name, options] of await limitRuns(store())) results.push(await compareEngines(name, options))
  assert.deepEqual(results.map(({ engine, difference, outcome }) => [engine, difference, outcome]), [
    ['native', null, 'exit 0'], ['native', null, 'exit 0'], ['native', null, 'exit 0'], ['native', null, 'exit 1'], ['native', null, 'exit 2'],
  ])
})

test('generated programs agree, with enough fuel and at the edge of it', { skip, timeout: 600_000 }, async () => {
  const cas = store(), results = []
  for (let seed = 1; seed <= 25; seed++) results.push(...await compareProgram(cas, seed))
  assert.deepEqual(results.filter(r => r.difference !== null), [])
  // A trap, or fuel that ran out exactly, is the canonical engine's to report; these the native one answered
  for (const outcome of ['wasi:fuel_exhausted', 'wasi:stack_exhausted']) assert.ok(results.some(r => r.engine === 'native' && r.outcome === outcome), outcome)
})

test('commands of the image agree in output, files, reads and fuel', { skip, timeout: 900_000 }, async t => {
  const os = await imageOs(t)
  const scripts = imageScripts(os.commands).filter(([name]) => /^(?:gawk|sqlite|gnumake|jq|zstd|xz|bc|shell|js|python|failures)/u.test(name))
  assert.ok(scripts.length > 15)
  for (let seed = 1; seed <= 10; seed++) scripts.push([`script ${seed}`, generatedScript(seed)])
  for (const [name, script] of scripts) {
    const { engine, difference } = await compareEngines(name, shellRun(os, script))
    assert.deepEqual([name, difference], [name, null])
    // Deep calls may be more than this engine's stack holds on some processors: the canonical one answers then
    if (!name.includes('recursion')) assert.equal(engine, 'native', name)
  }
})
