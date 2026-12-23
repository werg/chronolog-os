// SPDX-License-Identifier: MIT
// Feed observations from production code to the models as a TLC constant.
// An unobserved combination is an undefined function application and fails.
import assert from 'node:assert/strict'
import { listDueProcs } from '../../packages/wasm-os/src/proc-tree.mjs'
import receipts from '../../experiments/linux-reentry/kernel-reentry-receipt.mjs'

const value = x => typeof x === 'boolean' ? String(x).toUpperCase() : JSON.stringify(x)
async function observe(domains, run) {
  const rows = domains.reduce((rows, domain) => rows.flatMap(row => domain.map(item => [...row, item])), [[]])
  const lines = await Promise.all(rows.map(async args =>
    'Actual(' + args.map(value).join(', ') + ') = ' + value(await run(...args))))
  return '\nCONSTANTS\n' + lines.join('\n') + '\n'
}

export function processWakeup() {
  const deadlines = { none: null, before: 99, now: 100, after: 101 }
  return observe([
    ['ready', 'yielded', 'running', 'waiting', 'killed', 'exited'],
    [0, 1], [false, true], [false, true], Object.keys(deadlines),
  ], async (status, step, inbox, http, deadline) => {
    const proc = { pid: 'worker', status, step, inbox: inbox ? ['x'] : [],
      httpRequest: http ? { id: 'req' } : null, nextDeadlineMs: deadlines[deadline] }
    const due = await listDueProcs({ query: async () => ({ procs: { worker: proc } }) }, { nowMs: 100 })
    if (!due.length) return 'idle'
    assert.equal(due.length, 1)
    assert.equal(due[0].pid, proc.pid)
    assert.ok(['ready', 'yielded', 'running', 'inbox', 'deadline'].includes(due[0].reason))
    return due[0].reason
  })
}

export function receiptProjection() {
  return observe([
    ['runnable', 'cancelled', 'terminated'], [1, 2, 3, 4],
    ['none', 'log', 'id', 'topic', 'definition', 'payloadLog',
      'payloadDefinition', 'payloadSequence', 'predecessor', 'stateRef'],
  ], (status, sequence, mismatch) => {
    const config = { logId: 'log', topic: 'native-reentry', definition: 'fn', maxTransitions: 3 }
    const output = { status, sequence, definition: config.definition, predecessor: 'prior', stateRef: 'state' }
    const payload = { logId: config.logId, definition: config.definition, sequence,
      predecessor: output.predecessor, stateRef: output.stateRef }
    const completion = { id: 'effect', topic: config.topic, payload }
    output.completion = completion
    const ctx = { config, logId: config.logId, topic: name => name === config.topic ? output : null }
    switch (mismatch) {
      case 'log': ctx.logId = 'sibling'; break
      case 'id': completion.id = 'other'; break
      case 'topic': completion.topic = 'other'; break
      case 'definition': output.definition = 'other'; break
      case 'payloadLog': payload.logId = 'sibling'; break
      case 'payloadDefinition': payload.definition = 'other'; break
      case 'payloadSequence': payload.sequence++; break
      case 'predecessor': payload.predecessor = 'other'; break
      case 'stateRef': payload.stateRef = 'other'; break
    }
    const result = receipts.query(null, { query: 'intention', arguments: { effectId: 'effect' } }, ctx)
    if (result === null) return 'deny'
    assert.deepEqual(result, completion)
    return 'allow'
  })
}
