// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createProcTreeDriver } from '../packages/wasm-os/src/proc-tree.mjs'

function clock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  return async ms => {
    t.mock.timers.tick(ms)
    await setImmediate()
  }
}

test('a live driver arms only the earliest deadline and skips HTTP waits', async t => {
  const advance = clock(t)
  const bot = { pid: 'bot', status: 'waiting', nextDeadlineMs: 9000, inbox: [] }
  const procs = {
    bot,
    gateway: { pid: 'gateway', status: 'waiting', nextDeadlineMs: 1100, httpRequest: { id: 'x' }, inbox: ['message'] },
    idle: { pid: 'idle', status: 'waiting' },
  }
  let notify
  const steps = []
  const driver = createProcTreeDriver({
    onChange(fn) {
      assert.equal(notify, undefined)
      notify = fn
      return () => { notify = undefined }
    },
    async query(topic, { query, arguments: { pid } }) {
      return query === 'list' ? { procs } : procs[pid]
    },
    async submit({ updates: [{ input }] }) {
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
  notify({ changedTopics: ['vfs'] })
  await advance(4000)
  assert.equal(driver.stats().ticks, 1)
  bot.nextDeadlineMs = 5100
  for (let i = 0; i < 20; i++) notify({ changedTopics: ['procs'] })
  await advance(0)
  await advance(99)
  assert.equal(driver.stats().ticks, 2)
  await advance(1)
  assert.deepEqual(steps, [{ pid: 'bot', deadlineMs: 5100 }])
  await advance(0)
  await advance(60000)
  assert.deepEqual(driver.stats(), { ticks: 3, totalSteps: 1, active: true })
  bot.inbox.push('new message')
  notify()
  await advance(0)
  assert.deepEqual(steps.at(-1), { pid: 'bot' })
  driver.stop()
  assert.equal(notify, undefined)
  await advance(30000)
  assert.deepEqual(driver.stats(), { ticks: 4, totalSteps: 2, active: false })
})

test('a materialization racing an idle query is rechecked exactly once', async t => {
  const advance = clock(t)
  let notify
  const pending = Promise.withResolvers()
  const driver = createProcTreeDriver({
    onChange(fn) { notify = fn },
    query: () => pending.promise,
  })
  driver.start()
  await advance(0)
  notify()
  notify()
  pending.resolve({ procs: {} })
  await setImmediate()
  await advance(0)
  await advance(20000)
  assert.equal(driver.stats().ticks, 2)
  driver.stop()
})

test('hosts without push can still request bounded polling and stop it', async t => {
  const advance = clock(t)
  const app = { query: () => ({ procs: {} }) }
  assert.throws(() => createProcTreeDriver(app, { pollMs: 0 }), /PROC_INVALID_INTERVAL/)
  const driver = createProcTreeDriver(app, { pollMs: 250 })
  driver.start()
  await advance(0)
  await advance(250)
  driver.stop()
  await advance(250)
  assert.equal(driver.stats().ticks, 2)
})

test('a refused watch remains due on the next scan, an uncertain delivery is not blindly repeated', async () => {
  for (const ambiguous of [false, true]) {
    let version = 1
    let attempts = 0
    const driver = createProcTreeDriver({
      async query(topic) { return topic === 'vfs' ? { version } : { procs: {} } },
      async submit({ updates }) {
        assert.equal(updates[0].input.arguments.kind, 'watch')
        attempts++
        if (ambiguous && attempts === 1) throw Error('reply lost')
        return { accepted: attempts > 1, outcomes: [{ reason: 'busy' }] }
      },
    }, { watches: [{ topic: 'vfs', prefix: '/shared', pid: 'indexer' }] })
    await driver.tick()
    version++
    await assert.rejects(driver.tick(), ambiguous ? /reply lost/ : /PROC_TREE_REFUSED:busy/)
    await driver.tick()
    await driver.tick()
    assert.equal(attempts, ambiguous ? 1 : 2, 'watch retry must depend on definite refusal')
  }
})
