// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { listDueProcs } from '../packages/wasm-os/src/proc-tree.mjs'

test('only runnable work is scheduled at an exact clock boundary', async () => {
  const waiting = { status: 'waiting', nextDeadlineMs: 17, inbox: [] }
  /** @type {Record<string, any>} */
  const procs = {
    timer: waiting,
    gateway: { ...waiting, httpRequest: { id: 'pending' }, inbox: ['event'] },
    early: { ...waiting, nextDeadlineMs: 18 },
    message: { ...waiting, inbox: ['event'] },
    start: { status: 'running', step: 0 },
    active: { status: 'running', step: 1 },
    spawned: { status: 'ready' },
    preempted: { status: 'yielded' },
    killed: { ...waiting, status: 'killed' },
  }
  for (const [pid, proc] of Object.entries(procs)) proc.pid = pid
  const due = await listDueProcs({ query: async () => ({ procs }) }, { nowMs: 17 })
  assert.deepEqual(due.map(p => [p.pid, p.reason]).sort(),
    [['message', 'inbox'], ['preempted', 'yielded'], ['spawned', 'ready'], ['start', 'running'], ['timer', 'deadline']], 'runnable set')
})
