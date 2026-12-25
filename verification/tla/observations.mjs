// SPDX-License-Identifier: MIT
// Feed observations from production code to the models as a TLC constant.
// An unobserved combination is an undefined function application and fails.
import assert from 'node:assert/strict'
import { listDueProcs } from '../../packages/wasm-os/src/proc-tree.mjs'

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
    [0, 1], [false, true], ['none', 'beside', 'only'], Object.keys(deadlines),
  ], async (status, step, inbox, http, deadline) => {
    const proc = { pid: 'worker', status, step, inbox: inbox ? ['x'] : [],
      waitReason: http === 'only' ? 'http:req' : 'stdin',
      httpRequest: http === 'none' ? null : { id: 'req' }, nextDeadlineMs: deadlines[deadline] }
    const due = await listDueProcs({ query: async () => ({ procs: { worker: proc } }) }, { nowMs: 100 })
    if (!due.length) return 'idle'
    assert.equal(due.length, 1)
    assert.equal(due[0].pid, proc.pid)
    assert.ok(['ready', 'yielded', 'running', 'inbox', 'deadline'].includes(due[0].reason))
    return due[0].reason
  })
}
