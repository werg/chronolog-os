// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createProcTreeDriver } from '../packages/wasm-os/src/proc-tree.ts'
import { present } from './present.ts'

// The driver over a fake app, which has only what the case reads.
const driveFake = (app: unknown, options?: Parameters<typeof createProcTreeDriver>[1]) =>
  createProcTreeDriver(app as Parameters<typeof createProcTreeDriver>[0], options)

function clock(t: { mock: { timers: { enable(o: unknown): void, tick(ms: number): void } } }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  return async (ms: number) => {
    t.mock.timers.tick(ms)
    await setImmediate()
  }
}

test('a live driver arms only the earliest deadline and skips HTTP waits', async t => {
  const advance = clock(t)
  const bot: { pid: string, status: string, nextDeadlineMs: number | null, inbox: string[], step?: number } = { pid: 'bot', status: 'waiting', nextDeadlineMs: 9000, inbox: [] }
  const procs: Record<string, { pid: string, status: string, waitReason?: string, nextDeadlineMs?: number | null, httpRequest?: { id: string }, inbox: string[], step?: number }> = {
    bot,
    gateway: { pid: 'gateway', status: 'waiting', waitReason: 'http:x', nextDeadlineMs: 1100, httpRequest: { id: 'x' }, inbox: ['message'] },
    idle: { pid: 'idle', status: 'waiting', inbox: [] },
  }
   // the driver's change listener, set by `onChange`
  let notify: ((change?: { changedTopics?: string[] }) => void) | undefined
  const steps: Record<string, unknown>[] = []
  const driver = driveFake({
    async caughtUp() {},
    onChange(fn: (change?: { changedTopics?: string[] }) => void) {
      assert.equal(notify, undefined)
      notify = fn
      return () => { notify = undefined }
    },
    async query(_topic: string, { query, arguments: { pid } }: { query?: string, arguments: { pid: string } }) {
      return query === 'list' ? { procs } : procs[pid]
    },
    async submit({ updates }: { updates: { input: { arguments: Record<string, unknown> } }[] }) {
      steps.push(present(updates[0]).input.arguments)
      bot.nextDeadlineMs = null
      bot.inbox = []
      bot.step = (bot.step ?? 0) + 1
      return { stored: true, outcomes: [{ outcome: 'accepted' }] }
    },
  })
  t.after(driver.stop)
  driver.start()
  driver.start()
  await advance(0)
  present(notify)({ changedTopics: ['vfs'] })
  await advance(4000)
  assert.equal(driver.stats().ticks, 1)
  bot.nextDeadlineMs = 5100
  for (let i = 0; i < 20; i++) present(notify)({ changedTopics: ['procs'] })
  await advance(0)
  await advance(99)
  assert.equal(driver.stats().ticks, 2)
  await advance(1)
  assert.deepEqual(steps, [{ pid: 'bot', deadlineMs: 5100 }])
  await advance(0)
  await advance(60000)
  assert.deepEqual(driver.stats(), { ticks: 3, totalSteps: 1, active: true })
  bot.inbox.push('new message')
  present(notify)()
  await advance(0)
  assert.deepEqual(steps.at(-1), { pid: 'bot' })
  driver.stop()
  assert.equal(notify, undefined)
  await advance(30000)
  assert.deepEqual(driver.stats(), { ticks: 4, totalSteps: 2, active: false })
})

test('a materialization racing an idle query is rechecked exactly once', async t => {
  const advance = clock(t)
   // the driver's change listener, set by `onChange`
  let notify: ((change?: { changedTopics?: string[] }) => void) | undefined
  const pending = Promise.withResolvers()
  const driver = driveFake({
    async caughtUp() {},
    onChange(fn: (change?: { changedTopics?: string[] }) => void) { notify = fn },
    query: () => pending.promise,
  })
  driver.start()
  await advance(0)
  present(notify)()
  present(notify)()
  pending.resolve({ procs: {} })
  await setImmediate()
  await advance(0)
  await advance(20000)
  assert.equal(driver.stats().ticks, 2)
  driver.stop()
})

test('a reopened watch cursor retains a missed change and a lost reply enqueues it once', async () => {
  let version = 1
  let cursor: { incarnation: string, digest: string, sequence: number } | null = null
  let loseReply = false
  const seen: string[] = []
  const proc = { pid: 'indexer', incarnation: 'process-a', stateRoot: 'before', status: 'waiting' }
  const app = {
    async caughtUp() {},
    async query(topic: string, input: { query?: string }) {
      if (topic === 'vfs') return { version }
      if (input.query === 'watchCursor') return cursor
      return { procs: { indexer: proc } }
    },
    async submit({ operationId, updates }: { operationId: string, updates: { input: { command: string, arguments: { sequence: number, incarnation: string, digest: string } } }[] }) {
      const input = present(updates[0]).input
      assert.equal(input.command, 'watch')
      assert.match(operationId, /^watch\.[a-f0-9]{64}$/u)
      const a = input.arguments
      assert.equal(a.sequence, cursor && cursor.incarnation === a.incarnation ? cursor.sequence : -1)
      if (cursor?.incarnation === a.incarnation) seen.push(a.digest)
      cursor = { incarnation: a.incarnation, digest: a.digest, sequence: a.sequence + 1 }
      if (loseReply) { loseReply = false; throw Error('reply lost') }
      return { stored: true, outcomes: [{ outcome: 'accepted' }] }
    },
  }
  const driver = () => driveFake(app, { watches: [{ topic: 'vfs', prefix: '/shared', pid: 'indexer' }] })
  await driver().tick()
  version++
  loseReply = true
  await assert.rejects(driver().tick(), /reply lost/u)
  await driver().tick()
  assert.equal(seen.length, 1, 'a persisted watch cursor must prevent a duplicate wake after a lost reply')
  version--
  await driver().tick()
  assert.equal(seen.length, 2, 'returning to an earlier digest is a distinct event')
  proc.incarnation = 'process-b'
  await driver().tick()
  assert.equal(seen.length, 2, 'a new process incarnation establishes a new baseline')
})

test('a watch wakes on provisional state, without a final read', async () => {
  const proc = { pid: 'indexer', incarnation: 'process-a', stateRoot: 'before', status: 'waiting' }
  const wakes: string[] = []
  const app = {
    async caughtUp() {},
    async sync() {},
    session: {
      // Nothing on this log is final yet; an OS watch must not need it to be
      queryFinal: async () => assert.fail('a watch must not wait for a final read'),
    },
    async query(topic: string, input: { query?: string }) {
      if (topic === 'vfs') return { provisional: true }
      if (input.query === 'watchCursor') return null
      return { procs: { indexer: proc } }
    },
    async submit({ updates }: { updates: { input: { arguments: { digest: string } } }[] }) {
      wakes.push(present(updates[0]).input.arguments.digest)
      return { materialized: async () => ({ outcome: 'accepted' }) }
    },
  }
  await driveFake(app, { watches: [{ topic: 'vfs', pid: 'indexer' }] }).tick()
  assert.equal(wakes.length, 1, 'a provisional change must wake the watch at once')
})

test('a step that leaves another process ready has the driver step that one next', async t => {
  const advance = clock(t)
  // The writer's step writes what the reader watches
  const procs: Record<string, { pid: string, status: string, waitReason?: string, inbox: string[] }> = {
    writer: { pid: 'writer', status: 'ready', inbox: [] },
    reader: { pid: 'reader', status: 'waiting', waitReason: 'input', inbox: [] },
  }
  const steps: string[] = []
  const driver = driveFake({
    async caughtUp() {},
    onChange() { return () => {} },
    async query(_topic: string, { query, arguments: { pid } }: { query?: string, arguments: { pid: string } }) { return query === 'list' ? { procs } : procs[pid] },
    async submit({ updates }: { updates: { input: { arguments: { pid: string } } }[] }) {
      const { pid } = present(updates[0]).input.arguments
      steps.push(pid)
      if (pid === 'writer') {
        procs.writer = { ...present(procs.writer), status: 'waiting', waitReason: 'stdin' }
        procs.reader = { ...present(procs.reader), status: 'yielded', waitReason: 'quantum' }
      } else procs.reader = { ...present(procs.reader), status: 'waiting', waitReason: 'stdin' }
      return { stored: true, outcomes: [{ outcome: 'accepted' }] }
    },
  })
  t.after(driver.stop)
  driver.start()
  await advance(0)
  await advance(0)
  await advance(0)
  assert.deepEqual(steps, ['writer', 'reader'], 'the yielded reader is stepped without another change')
  assert.equal(present(procs.reader).status, 'waiting')
  await advance(60000)
  assert.deepEqual(steps, ['writer', 'reader'], 'then the driver sleeps')
})
