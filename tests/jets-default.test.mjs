// SPDX-License-Identifier: MIT
//! Native jets are on by default in Node (`ensureDefaultJets`, called when the Node host APIs load)
//! and stay off when the operator opts out. Portable: an operator-configured jet module
//! (`CHRONOLOG_JET_MODULES`) stands in for a native addon.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { getDefaultJetRegistry, JetRegistry, setDefaultJetRegistry } from '@chronolog/peer-session/kernel'
import { createDefaultJetRegistry, ensureDefaultJets } from '../packages/wasm-os/src/jets.mjs'

function withEnv(t, values) {
  const prior = Object.fromEntries(Object.keys(values).map(k => [k, process.env[k]]))
  for (const [k, v] of Object.entries(values)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  t.after(() => { for (const [k, v] of Object.entries(prior)) if (v === undefined) delete process.env[k]; else process.env[k] = v })
}

test('default WASI jet registry respects explicit and environment opt-outs', async t => {
  withEnv(t, { CHRONOLOG_WASI_JET: undefined })
  assert.equal(await createDefaultJetRegistry({ enabled: false }), null)
  process.env.CHRONOLOG_WASI_JET = '0'
  assert.equal(await createDefaultJetRegistry({ enabled: true }), null)
})

test('jets are the process default unless CHRONOLOG_JETS=0', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'chronolog-jets-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const module = join(dir, 'probe-jet.mjs')
  writeFileSync(module, "export function registerJets(registry) { return [{ jetId: 'probe', version: '1.0.0' }] }\n")
  withEnv(t, { CHRONOLOG_JET_MODULES: module, CHRONOLOG_JETS: '0', CHRONOLOG_WASI_JET: '0', XDG_CACHE_HOME: dir })
  setDefaultJetRegistry(null)
  t.after(() => setDefaultJetRegistry(null))
  await ensureDefaultJets()
  assert.equal(getDefaultJetRegistry(), null, 'CHRONOLOG_JETS=0 leaves sessions on the canonical engines')
  delete process.env.CHRONOLOG_JETS
  const registry = await ensureDefaultJets()
  assert.ok(registry instanceof JetRegistry)
  assert.equal(getDefaultJetRegistry(), registry, 'the local jets become the default registry')
  // A default someone set is kept
  const mine = new JetRegistry()
  setDefaultJetRegistry(mine)
  assert.equal(await ensureDefaultJets(), mine)
})
