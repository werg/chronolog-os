#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { check, parseConfig } from 'tla-ts'
import { processWakeup } from '../verification/tla/observations.ts'

// One model is checked against the real code: its expected result for every input is computed in
// the model, and what the code really answers is appended to the configuration.
const observations: Record<string, () => Promise<string>> = { ProcessWakeup: processWakeup }

const dir = new URL('../verification/tla/', import.meta.url)
const models = (await readdir(dir)).filter(f => f.endsWith('.tla')).map(f => f.slice(0, -4)).sort()
assert.ok(models.length > 0, 'no models')

function verifyBudget({ distinctStates, depth }: { distinctStates: number; depth: number }) {
  assert.ok(distinctStates <= 10_000 && depth <= 64, 'TLA+ exploration exceeded its budget')
}
async function explore(source: string, config: ReturnType<typeof parseConfig>) {
  const result = await check({
    source, config, workers: 1, seed: 0n, coverage: 1,
    onProgress(event) {
      if (event.kind === 'progress') verifyBudget(event.statistics)
      if (event.kind === 'constant-level-invariant') assert.fail('Skipped invariant ' + event.name)
    },
  })
  verifyBudget(result)
  return result
}

function detail(result: Awaited<ReturnType<typeof explore>>) {
  return result.failure?.message ?? JSON.stringify(result.violation ?? result.status,
    (_, value) => typeof value === 'bigint' ? String(value) : value, 2)
}

for (const name of models) {
  const [source, settings, observed] = await Promise.all([
    readFile(new URL(name + '.tla', dir), 'utf8'),
    readFile(new URL(name + '.cfg', dir), 'utf8'),
    observations[name]?.() ?? '',
  ])
  const config = parseConfig(settings + observed)
  assert.ok(config.checkDeadlock && config.invariants.length > 0, name + ' must check deadlock and invariants')
  const result = await explore(source, config)
  assert.equal(result.status, 'success', name + ' ' + detail(result))
  assert.equal(result.queuedStates, 0)
  assert.ok(result.coverage, name + ' ran without coverage')
  const actions = result.coverage.relations.filter(r => r.kind === 'next')
  assert.ok(actions.length > 0)
  for (const action of actions) assert.ok(action.generated > 0, 'Unreachable action ' + action.label)
  console.log(name + ' passed with ' + result.distinctStates + ' states and ' + config.invariants.length + ' invariants')
}
