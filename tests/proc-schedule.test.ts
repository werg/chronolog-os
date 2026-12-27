// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { ownedHttpWaits } from '../packages/wasm-os/src/http.ts'
import { listDueProcs } from '../packages/wasm-os/src/proc-tree.ts'

import type { OsApp, ProcMap, ProcView } from '../packages/wasm-os/src/shapes.ts'

test('only runnable work is scheduled at an exact clock boundary', async () => {
  const waiting: ProcView = { status: 'waiting', nextDeadlineMs: 17, inbox: [] }
  const procs: Record<string, ProcView> = {
    timer: { ...waiting },
    gateway: { ...waiting, waitReason: 'http:pending', httpRequest: { id: 'pending' }, inbox: [{ kind: 'message', data: 'event' }] },
    // One process of the job sleeps while another waits for an answer
    beside: { ...waiting, waitReason: 'input', httpRequest: { id: 'pending' } },
    early: { ...waiting, nextDeadlineMs: 18 },
    message: { ...waiting, inbox: [{ kind: 'message', data: 'event' }] },
    start: { status: 'running', step: 0 },
    active: { status: 'running', step: 1 },
    spawned: { status: 'ready' },
    preempted: { status: 'yielded' },
    killed: { ...waiting, status: 'killed' },
  }
  for (const [pid, proc] of Object.entries(procs)) proc.pid = pid
  const due = await listDueProcs({ query: async () => ({ procs }) } as unknown as OsApp, { nowMs: 17 })
  assert.deepEqual(due.map(p => [p.pid, p.reason]).sort(),
    [['beside', 'deadline'], ['message', 'inbox'], ['preempted', 'yielded'], ['spawned', 'ready'], ['start', 'running'], ['timer', 'deadline']], 'runnable set')
})

test('a request is sent while others of its job go on or wait at a prompt, and never for a job that has ended', () => {
  const asks: ProcView = { owner: 'alice', httpRequest: { id: 'r' }, pendingContinuation: { stepId: 's', incarnation: 1, checkpointRoot: 'cas:sha256-' + '0'.repeat(64), reason: 'http', wakeAtMs: null } }
  const procs: Record<string, ProcView> = {
    alone: { ...asks, status: 'waiting', waitReason: 'http:r' },
    prompt: { ...asks, status: 'waiting', waitReason: 'stdin' },
    busy: { ...asks, status: 'yielded', waitReason: 'quantum' },
    ended: { ...asks, status: 'killed' },
    another: { ...asks, status: 'waiting', waitReason: 'stdin', owner: 'bob' },
    quiet: { ...asks, status: 'waiting', waitReason: 'stdin', httpRequest: null },
  }
  for (const [pid, proc] of Object.entries(procs)) proc.pid = pid
  assert.deepEqual(ownedHttpWaits(procs as ProcMap, 'alice').map(p => p.pid), ['alone', 'prompt', 'busy'])
})
