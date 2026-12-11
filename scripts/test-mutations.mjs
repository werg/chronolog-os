// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { checkTests } from './test-strict.mjs'

const os = resolve(import.meta.dirname, '..')
const native = 'experiments/linux-reentry/kernel-'
const host = native + 'auto-host.mjs'
const topic = native + 'reentry-topic.mjs'
const receipt = native + 'reentry-receipt.mjs'
const scheduler = 'packages/wasm-os/src/proc-tree.mjs'
const sites = [
  ['native-replay', 'cold replay preserves bytes, work and ordered cuts, seed 7', host, [
    ['transition.initialFuel - fuel.value)', 'transition.initialFuel - fuel.value + 1n)', 'exact transition charge'],
    ['machineStats.transitions++', 'machineStats.transitions += 2', 'one transition per cut'],
    ["'userStops' : 'kernelStops'", "'userStops' : 'userStops'", 'one stop per cut'],
  ]],
  ['native-replay', 'a new manifest cannot relabel a checkpoint with a different snapshot digest',
    native + 'checkpoint-cas.mjs', [
      [' && digest(snapshot) === manifest.snapshotSha256', '', 'snapshot digest mismatch'],
    ]],
  ['native-reentry-reducer', 'a cancellation at the live cut fences stale workers and produces no completion', topic, [
    ['tx.payload?.predecessor !== requests[from].predecessor', 'false', 'late-cancel settlement'],
    ["status: 'cancelled'", "status: 'runnable'", 'cancellation did not fence worker'],
    ['through === maxTransitions', 'through <= maxTransitions', 'unfinished prefix emitted a receipt'],
  ]],
  ['native-reentry-reducer', 'a completed prefix has one settled receipt across retries, lost replies and a reopened device', topic, [
    ['stateRef: state.stateRef', 'stateRef: state.predecessor', 'receipt names wrong successor'],
  ]],
  ['native-receipt', 'only the exact completed prefix on the original log may release a receipt', receipt, [
    ['receipt.id !== input.arguments?.effectId', 'false', 'receipt id'],
    ['receipt.topic !== topic', 'false', 'receipt topic'],
    ['output.sequence > maxTransitions', 'false', 'terminated horizon'],
    ["output.status !== 'runnable'", 'false', 'cancelled receipt'],
    ...['logId', 'definition', 'predecessor', 'sequence', 'stateRef'].map(field => {
      const expected = ['logId', 'definition'].includes(field) ? field : 'output.' + field
      return ['receipt.payload.' + field + ' !== ' + expected, 'false', 'mismatched ' + field]
    }),
  ]],
  ['proc-schedule', 'only runnable work is scheduled at an exact clock boundary', scheduler, [
    ['if (p.httpRequest) continue', '', 'runnable set'],
    ['p.nextDeadlineMs <= nowMs) due.push', 'p.nextDeadlineMs < nowMs) due.push', 'runnable set'],
    ['p.step === 0', 'true', 'runnable set'],
  ]],
]

// Each run gets fresh Node subprocesses and a private copy of the source.
// Keeping the copy below the project lets it resolve the same locked modules.
const scratch = mkdtempSync(join(os, '.os-mutations-'))
let killed = 0
try {
  for (const path of ['experiments/linux-reentry', 'packages/os-runtime/src/bytes.mjs', scheduler,
    'tests/chaos/harness.mjs', 'tests/native-snapshot-fixture.mjs', ...new Set(sites.map(([suite]) => 'tests/' + suite + '.test.mjs'))]) {
    cpSync(join(os, path), join(scratch, path), { recursive: true })
  }
  for (const [suite, name, file, mutations] of sites) {
    const target = join(scratch, file)
    const source = readFileSync(target, 'utf8')
    const test = () => checkTests(['tests/' + suite + '.test.mjs'], {
      cwd: scratch, testNamePatterns: ['^' + name + '$'], quiet: true,
    })
    const clean = await test()
    assert.ok(clean.ok && clean.summary.counts.passed === 1, 'Baseline failed ' + name + ' ' + clean.failures[0]?.reason)
    for (const [from, to, witness] of mutations) {
      assert.ok(from !== to && source.split(from).length === 2, 'Missing or ambiguous mutation ' + from)
      writeFileSync(target, source.replace(from, () => to))
      const result = await test()
      writeFileSync(target, source)
      const [failure] = result.failures
      assert.ok(!result.ok && result.summary.counts.failed === 1 && result.failures.length === 1 &&
        failure.name === name && failure.reason.code === 'ERR_ASSERTION' && failure.reason.message.includes(witness),
      'Survived or failed for the wrong reason: ' + from + ' / ' + (failure?.reason?.stack ?? 'no failure'))
      console.log('Detected', ++killed, file, from, '→', witness)
    }
  }
  assert.equal(killed, 20, 'Review the expected mutation count')
} finally {
  rmSync(scratch, { force: true, recursive: true })
}
