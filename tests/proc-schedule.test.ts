// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { listDueProcs } from '../packages/wasm-os/src/proc-tree.ts'

import type { OsApp, ProcView } from '../packages/wasm-os/src/shapes.ts'

test('only runnable work is scheduled at an exact clock boundary', async () => {
  const waiting: ProcView = { status: 'waiting', nextDeadlineMs: 17, inbox: [] }
  const procs: Record<string, ProcView> = {
    timer: { ...waiting },
    // One process of the job sleeps while another waits on an open `/dev/http` exchange
    beside: { ...waiting, waitReason: 'input', exchanges: [{ id: 1, digest: '0'.repeat(64), method: 'GET', url: 'https://example.org/', headers: [], body: null, n: 0, got: 0, taken: 0 }] },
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
