// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { ownedHttpWaits } from '../packages/wasm-os/src/http.mjs'
import { listDueProcs } from '../packages/wasm-os/src/proc-tree.mjs'

test('only runnable work is scheduled at an exact clock boundary', async () => {
  const waiting = { status: 'waiting', nextDeadlineMs: 17, inbox: [] }
  /** @type {Record<string, any>} */
  const procs = {
    timer: waiting,
    gateway: { ...waiting, waitReason: 'http:pending', httpRequest: { id: 'pending' }, inbox: ['event'] },
    // One process of the job sleeps while another waits for an answer
    beside: { ...waiting, waitReason: 'input', httpRequest: { id: 'pending' } },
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
    [['beside', 'deadline'], ['message', 'inbox'], ['preempted', 'yielded'], ['spawned', 'ready'], ['start', 'running'], ['timer', 'deadline']], 'runnable set')
})

test('a request is sent while others of its job go on or wait at a prompt, and never for a job that has ended', () => {
  const asks = { owner: 'alice', httpRequest: { id: 'r' }, pendingContinuation: /** @type {any} */ ({ stepId: 's' }) }
  /** @type {Record<string, any>} */
  const procs = {
    alone: { ...asks, status: 'waiting', waitReason: 'http:r' },
    prompt: { ...asks, status: 'waiting', waitReason: 'stdin' },
    busy: { ...asks, status: 'yielded', waitReason: 'quantum' },
    ended: { ...asks, status: 'killed' },
    another: { ...asks, status: 'waiting', waitReason: 'stdin', owner: 'bob' },
    quiet: { ...asks, status: 'waiting', waitReason: 'stdin', httpRequest: null },
  }
  for (const [pid, proc] of Object.entries(procs)) proc.pid = pid
  assert.deepEqual(ownedHttpWaits(procs, 'alice').map(p => p.pid), ['alone', 'prompt', 'busy'])
})
