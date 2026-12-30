// SPDX-License-Identifier: MIT
// Feed observations from production code to the models as a TLC constant.
// An unobserved combination is an undefined function application and fails.
import assert from 'node:assert/strict'
import { listDueProcs } from '../../packages/wasm-os/src/proc-tree.ts'
import type { OsApp } from '../../packages/wasm-os/src/shapes.ts'

const value = (x: unknown): string => typeof x === 'boolean' ? String(x).toUpperCase() : JSON.stringify(x)
async function observe(
  domains: readonly (readonly (string | number | boolean)[])[],
  run: (...args: (string | number | boolean)[]) => Promise<string>,
): Promise<string> {
  const rows: (string | number | boolean)[][] = domains.reduce<(string | number | boolean)[][]>(
    (acc, domain) => acc.flatMap(row => domain.map(item => [...row, item])),
    [[]],
  )
  const lines = await Promise.all(rows.map(async args =>
    'Actual(' + args.map(value).join(', ') + ') = ' + value(await run(...args))))
  return '\nCONSTANTS\n' + lines.join('\n') + '\n'
}

export function processWakeup() {
  const deadlines: Record<string, number | null> = { none: null, before: 99, now: 100, after: 101 }
  return observe([
    ['ready', 'yielded', 'running', 'waiting', 'killed', 'exited'],
    [0, 1], [false, true], ['none', 'open'], Object.keys(deadlines),
  ], async (status, step, inbox, http, deadline) => {
    const proc = { pid: 'worker', status, step, inbox: inbox ? ['x'] : [],
      waitReason: 'input',
      exchanges: http === 'none' ? [] : [{ id: 1, method: 'GET', url: 'https://example.test/', n: 0, got: 0, taken: 0 }],
      nextDeadlineMs: deadlines[String(deadline)] }
    const due = await listDueProcs({ query: async () => ({ procs: { worker: proc } }) } as unknown as OsApp, { nowMs: 100 })
    if (!due.length) return 'idle'
    assert.equal(due.length, 1)
    const first = due[0]
    assert.ok(first)
    assert.equal(first.pid, proc.pid)
    assert.ok(['ready', 'yielded', 'running', 'inbox', 'deadline'].includes(first.reason))
    return first.reason
  })
}
