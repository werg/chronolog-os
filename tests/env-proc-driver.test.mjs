// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createProcTreeDriver } from '../packages/wasm-os/src/proc-tree.mjs'
import { present } from './present.mjs'

// The driver over a fake app, which has only what the case reads.
const driveFake = (/** @type {any} */ app, /** @type {Parameters<typeof createProcTreeDriver>[1]} */ options = undefined) => createProcTreeDriver(
  { simulate: async (/** @type {{ updates: unknown[] }} */ { updates }) => ({ outcomes: updates.map(() => ({ outcome: 'accepted' })), states: {} }), ...app }, options)

function clock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  return async ms => {
    t.mock.timers.tick(ms)
    await setImmediate()
  }
}

test('a live driver arms only the earliest deadline and skips HTTP waits', async t => {
  const advance = clock(t)
  const bot = { pid: 'bot', status: 'waiting', nextDeadlineMs: /** @type {number | null} */ (9000), inbox: /** @type {string[]} */ ([]) }
  const procs = {
    bot,
    gateway: { pid: 'gateway', status: 'waiting', nextDeadlineMs: 1100, httpRequest: { id: 'x' }, inbox: ['message'] },
    idle: { pid: 'idle', status: 'waiting' },
  }
  /** @type {((change?: { changedTopics?: string[] }) => void) | undefined} */ // the driver's change listener, set by `onChange`
  let notify
  const steps = []
  const driver = driveFake({
    async caughtUp() {},
    onChange(fn) {
      assert.equal(notify, undefined)
      notify = fn
      return () => { notify = undefined }
    },
    async query(topic, /** @type {{ query?: any, arguments?: any }} */ { query, arguments: { pid } }) {
      return query === 'list' ? { procs } : procs[pid]
    },
    async submit(/** @type {{ updates?: any }} */ { updates: [{ input }] }) {
      steps.push(input.arguments)
      bot.nextDeadlineMs = null
      bot.inbox = []
      bot.step = (bot.step ?? 0) + 1
      return { accepted: true }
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
  /** @type {((change?: { changedTopics?: string[] }) => void) | undefined} */ // the driver's change listener, set by `onChange`
  let notify
  const pending = Promise.withResolvers()
  const driver = driveFake({
    async caughtUp() {},
    onChange(fn) { notify = fn },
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

test('a started driver without deadlines keeps no timer', async t => {
  const advance = clock(t)
  const app = { async caughtUp() {}, query: () => ({ procs: {} }) }
  const driver = driveFake(app)
  driver.start()
  await advance(0)
  await advance(600_000)
  assert.equal(driver.stats().ticks, 1, 'only the start ticks; nothing polls')
  driver.stop()
})

test('a reopened watch cursor retains a missed change and a lost reply enqueues it once', async () => {
  let version = 1
  let cursor = null
  let loseReply = false
  const seen = []
  const proc = { pid: 'indexer', incarnation: 'process-a', stateRoot: 'before', status: 'waiting' }
  const app = {
    async caughtUp() {},
    async query(topic, input) {
      if (topic === 'vfs') return { version }
      if (input.query === 'watchCursor') return cursor
      return { procs: { indexer: proc } }
    },
    async submit(/** @type {{ operationId?: any, updates?: any }} */ { operationId, updates: [{ input }] }) {
      assert.equal(input.command, 'watch')
      assert.match(operationId, /^watch\.[a-f0-9]{64}$/u)
      const a = input.arguments
      assert.equal(a.sequence, cursor?.incarnation === a.incarnation ? cursor.sequence : -1)
      if (cursor?.incarnation === a.incarnation) seen.push(a.digest)
      cursor = { incarnation: a.incarnation, digest: a.digest, sequence: a.sequence + 1 }
      if (loseReply) { loseReply = false; throw Error('reply lost') }
      return { accepted: true }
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
  const wakes = []
  const app = {
    async caughtUp() {},
    async sync() {},
    session: {
      domainOfTopic: () => 'os',
      // Nothing on this log is final yet; an OS watch must not need it to be
      queryFinal: async () => assert.fail('a watch must not wait for a final read'),
    },
    async query(topic, input) {
      if (topic === 'vfs') return { provisional: true }
      if (input.query === 'watchCursor') return null
      return { procs: { indexer: proc } }
    },
    async submit(/** @type {{ updates?: any }} */ { updates: [{ input }] }) {
      wakes.push(input.arguments.digest)
      return { materialized: async () => ({ outcome: 'accepted' }) }
    },
  }
  await driveFake(app, { watches: [{ topic: 'vfs', pid: 'indexer' }] }).tick()
  assert.equal(wakes.length, 1, 'a provisional change must wake the watch at once')
})

test('a step whose pipe wakes run out of chained quanta leaves the rest yielded, and the driver steps them next', async t => {
  const advance = clock(t)
  // The writer's step fills a pipe; its reader would go on in the same fact, but the chain is spent.
  const procs = {
    writer: { pid: 'writer', status: 'ready', inbox: [] },
    reader: { pid: 'reader', status: 'waiting', waitReason: 'pipe', inbox: [] },
  }
  const steps = []
  const driver = driveFake({
    async caughtUp() {},
    onChange() { return () => {} },
    async query(topic, /** @type {{ query?: any, arguments?: any }} */ { query, arguments: { pid } }) { return query === 'list' ? { procs } : procs[pid] },
    async submit(/** @type {{ updates?: any }} */ { updates: [{ input }] }) {
      const { pid } = input.arguments
      steps.push(pid)
      if (pid === 'writer') {
        procs.writer = { ...procs.writer, status: 'waiting', waitReason: 'stdin' }
        procs.reader = { ...procs.reader, status: 'yielded', waitReason: 'quantum' }
      } else procs.reader = { ...procs.reader, status: 'waiting', waitReason: 'stdin' }
      return { accepted: true }
    },
  })
  t.after(driver.stop)
  driver.start()
  await advance(0)
  await advance(0)
  await advance(0)
  assert.deepEqual(steps, ['writer', 'reader'], 'the yielded reader is stepped without another change')
  assert.equal(procs.reader.status, 'waiting')
  await advance(60000)
  assert.deepEqual(steps, ['writer', 'reader'], 'then the driver sleeps')
})
