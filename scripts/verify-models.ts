#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { check, parseConfig } from 'tla-ts'
import { processWakeup } from '../verification/tla/observations.ts'
import { runExecutor, runExecutorControls, type Control } from '../verification/tla/RunExecutor.observations.ts'

// Two models are checked against the real code: what it really answers is appended to the configuration.
// ProcessWakeup computes the expected result of every input itself. RunExecutor takes each of its steps from the code.
const observations: Record<string, () => Promise<string>> = { ProcessWakeup: processWakeup, RunExecutor: runExecutor }
// Variants of a model, each with one rule left out, that have to break the property they name.
const controls: Record<string, () => Promise<Control[]>> = { RunExecutor: runExecutorControls }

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
  for (const control of await controls[name]?.() ?? []) {
    const changed = control.config === undefined ? settings : settings.replace(...control.config)
    assert.equal(changed === settings, control.config === undefined, name + ': a control that changes nothing: ' + control.name)
    const { status, violation, failure } = await explore(source, parseConfig(changed + control.observed))
    const broken = violation === undefined ? [] : [violation.name, ...violation.properties ?? []]
    assert.ok(failure === undefined && status.endsWith('-violation') && broken.includes(control.breaks),
      `${name} has to break ${control.breaks} where ${control.name}, and gave ${status} ${broken.join(' ')} ${failure?.message ?? ''}`)
    console.log(`${name} breaks ${control.breaks} where ${control.name}`)
  }
}
