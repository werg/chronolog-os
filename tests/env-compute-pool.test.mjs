// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { createLog, createLogIdentity, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { createComputePool } from '../packages/wasm-os/src/offload.mjs'

const target = (logId, label = 'public') => ({ genesis: { logId, domains: [{ label }] } })
test('a burst of compute wakes coalesces by log, preserves order, and drains without polling', async () => {
  const barrier = Promise.withResolvers()
  const starts = [], ends = []
  const pool = createComputePool({
    targets: ['a', 'b', 'c'].map(id => target(id)), concurrency: 2, auditMode: true,
    async openWorker({ targets: [t], syncIntervalMs, auditMode, checkpointTrust }) {
      assert.deepEqual([syncIntervalMs, auditMode, checkpointTrust], [0, true, 'none'])
      const { logId } = t.genesis
      starts.push(logId)
      return {
        async sync() {
          await barrier.promise
          if (logId === 'b') throw new Error('host offline')
          return [{ logId }]
        },
        async close() { ends.push(logId) },
      }
    },
  })
  const a = pool.wake('a')
  const b = assert.rejects(pool.wake('b'), /host offline/)
  const c = pool.wake('c')
  const next = pool.wake('a')
  assert.equal(next, pool.wake('a'))
  assert.deepEqual(pool.stats(), { active: 2, queued: 2, closed: false })
  assert.deepEqual(starts, ['a', 'b'])
  await assert.rejects(pool.wake('not-provisioned'), /UNKNOWN_LOG/)
  const drained = pool.close()
  await assert.rejects(pool.wake('c'), /CLOSED/)
  barrier.resolve()
  await Promise.all([a, b, c, next, drained])
  assert.deepEqual(starts, ['a', 'b', 'c', 'a'])
  assert.deepEqual(ends, starts)
  assert.deepEqual(pool.stats(), { active: 0, queued: 0, closed: true })
  assert.throws(() => createComputePool({ targets: [target('a', 'team')] }), /PRIVATE_DOMAIN/)
  assert.throws(() => createComputePool({ targets: [target('a'), target('a')] }), /DUPLICATE_LOG/)
})

test('a real deferred executor closes its public session after each batch', async () => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'worker' })
  const genesis = await createLog(host, {
    creator: identity,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs'], order: 'arrival' }],
  })
  const pool = createComputePool({ targets: [{ host, identity, genesis }] })
  try {
    const result = await pool.wake(genesis.logId)
    assert.equal(result.signer, identity.publicKeyHex)
    assert.deepEqual(result.evidence, [])
  } finally { await pool.close() }
  assert.equal(pool.stats().active, 0)
})
