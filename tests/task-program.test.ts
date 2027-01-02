// SPDX-License-Identifier: MIT
// Standing tasks (docs/STANDING_TASKS.md) with the real program `tasks` of Chronolog in a real log: what the runner writes is what the program takes, and what it
// reads is what the program keeps. The clock is moved in leaps. What happens when is tests/task-runner.test.ts's, over a log in memory.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { generateMlKemKeyPair } from '@chronolog/crypto'
import { admitPrincipal, batchConfig, createLog, createLogIdentity, LogApplicationSession, LogService, notaryPolicy, putGenesis } from '@chronolog/peer-session'
import { encodeCanonicalCbor } from '@chronolog/peer-session/canonical'
import { MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { bytesToBase64 } from '../packages/wasm-os/src/base64.ts'
import { buildersDesk, type BuildersDesk, type BuildersState } from '../packages/wasm-os/src/builders-desk.ts'
import { askEvery, collectEvery, endEvery, type EveryOptions } from '../packages/wasm-os/src/every.ts'
import { printedBy } from '../packages/wasm-os/src/run-on.ts'
import type { RunSandbox } from '../packages/wasm-os/src/run-sandbox.ts'
import { runWork } from '../packages/wasm-os/src/run-work.ts'
import { encodeBeat, runTasks, tasksDesk, tasksProgram, type OpenTask, type TasksDesk } from '../packages/wasm-os/src/task-runner.ts'
import { promptly } from './helpers.ts'
import { present } from './present.ts'
import { SHOUT } from './zk-fixture.ts'

const TASKS = new Uint8Array(readFileSync(fileURLToPath(import.meta.resolve('@chronolog/derivations/tasks.wasm'))))
const MINUTE = 60_000, BEAT_MS = 5 * MINUTE, MAX_FUEL = 1_000_000
/** Keeps the last price of each thing. */
const PRICES = `export default {
  reduce(state, tx) { return { ok: true, state: { ...state, [tx.payload.key]: tx.payload.value } } },
  query(state) { return state },
}`

// The service is in this process, so no connection keeps it alive while a write waits for its vote
const alive = setInterval(() => {}, 1000)
test.after(() => { clearInterval(alive) })

const real = Date.now.bind(Date)
const NAMES = ['alice', 'bob', 'carol'] as const
type Name = typeof NAMES[number]

/** A log with the topic `tasks`: alice's, who asks, with bob and carol as members. It begins shortly after the start of a period. */
async function openLog(t: test.TestContext) {
  let ahead = BEAT_MS - real() % BEAT_MS + 5_000
  t.mock.method(Date, 'now', () => real() + ahead)
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() }), problems: string[] = []
  const people = { alice: createLogIdentity(), bob: createLogIdentity(), carol: createLogIdentity() }, keys = { alice: generateMlKemKeyPair(), bob: generateMlKemKeyPair(), carol: generateMlKemKeyPair() }
  const genesis = await createLog(host, {
    creator: people.alice, creatorAccountId: 'alice', finality: notaryPolicy(host.info().voterId, { quietMs: 1_000, intervalMs: 500 }), settings: { '/': { limits: { fuel: 10_000_000 } } },
  })
  for (const name of ['bob', 'carol'] as const) await admitPrincipal(host, genesis.logId, { admitter: people.alice, principalHex: people[name].publicKeyHex, role: 'writer', accountId: name })
  const open = async (name: Name) => {
    const app = await LogApplicationSession.open({ genesis, host, identity: people[name], store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const alice = await open('alice'), module = async (bytes: Uint8Array) => `cas:sha256-${await alice.cas.put(bytes, [], 'public')}`
  const bound = [
    await alice.session.bindTopic({
      topic: 'tasks', module: await module(TASKS), interpreter: 'batch', config: batchConfig(encodeCanonicalCbor([BigInt(BEAT_MS), BigInt(10 * MINUTE), []])),
      initialState: await putGenesis(alice.cas, encodeCanonicalCbor(new Map())),
    }),
    await alice.session.bindTopic({ topic: 'prices', module: await module(new TextEncoder().encode(PRICES)), initialState: {} }),
  ]
  for (const each of bound) assert.equal(each.ok, true, JSON.stringify(each))
  await alice.sync()

  const apps = { alice, bob: await open('bob'), carol: await open('carol') }
  const builders = (name: Name) => buildersDesk(apps[name], { topic: 'tasks', pollMs: 200, report: (what, error) => { problems.push(`${what}: ${String(error)}`) } })
  const desk = (name: Name) => tasksDesk(builders(name), tasksProgram(apps[name]))
  const desks: Record<Name, TasksDesk> = { alice: desk('alice'), bob: desk('bob'), carol: desk('carol') }
  // Who offers to run things stands in another topic, which is not what is tested here
  const offers = { executors: Object.fromEntries(NAMES.map(name => [apps[name].id, { key: bytesToBase64(keys[name].publicKey), maxFuel: MAX_FUEL, atMs: 0, opId: '' }])), distrusted: {} } as unknown as BuildersState
  const asker: BuildersDesk = { ...builders('alice'), state: () => Promise.resolve(offers) }, tasks = new MemoryBytesStore()
  return {
    apps, desks, keys, problems, tasks,
    ask: (more: Partial<EveryOptions> = {}) =>
      askEvery(asker, desks.alice, { module: SHOUT, args: ['shout'], input: new TextEncoder().encode('hello') },
        { on: 'bob', when: { everyMs: 24 * 60 * MINUTE, firstMs: Date.now() + MINUTE }, tasks, confirm: () => true, ...more }),
    to: (ms: number) => { ahead += Math.max(0, ms - Date.now()) },
  }
}
type Log = Awaited<ReturnType<typeof openLog>>

/** Something that is final in the log, once it is there. */
async function until<T>(desk: TasksDesk, what: string, look: () => Promise<T | null | undefined | false>): Promise<T> {
  const end = new AbortController()
  const found = async () => {
    for await (const _ of desk.passes(end.signal)) {
      const there = await look()
      if (there !== null && there !== undefined && there !== false) return there
    }
    throw new Error(what)
  }
  try { return await promptly(found(), what, 120_000) } finally { end.abort() }
}
const taskOf = async (log: Log, id: string, holds: (open: OpenTask) => boolean = () => true, name: Name = 'alice') => await until(log.desks[name], `the task, for ${name}`, async () => {
  const open = (await log.desks[name].state())?.tasks[id]
  return open !== undefined && holds(open) && open
})
/** Serves tasks for somebody, in this process. */
function serving(t: test.TestContext, log: Log, name: 'bob' | 'carol') {
  const counted = { runs: 0 }, stop = new AbortController(), sandbox: RunSandbox = { isolation: 'none', run: (work, { maxFuel }) => { counted.runs += 1; return runWork(work, { maxFuel }) } }
  const running = runTasks(log.desks[name], { secretKeys: [log.keys[name].secretKey], journal: new MemoryBytesStore(), sandbox, maxFuel: MAX_FUEL, signal: stop.signal })
  running.catch(() => undefined)
  t.after(async () => { stop.abort(); await running })
  return counted
}
/** The beat of a period, once its time has come. */
async function beatOf(log: Log, name: 'bob' | 'carol', period: number): Promise<string> {
  log.to((period + 1) * BEAT_MS + 6_000)
  return await until(log.desks.alice, `the beat of ${name}`, () => log.desks.alice.beat(log.apps[name].id, period))
}
const came = async (log: Log, id: string) => {
  const { done, astray } = await collectEvery(log.desks.alice, id, { tasks: log.tasks })
  assert.deepEqual(astray, [])
  return await Promise.all(done.map(async ({ n, due, by, output }) => ({ n, due, by, said: new TextDecoder().decode(present(await printedBy(output)).stdout) })))
}

test('the program takes a task and its beat, and refuses them where they have no place', { timeout: 300_000 }, async t => {
  const log = await openLog(t), { alice, bob, carol } = log.desks, firstMs = Date.now() + MINUTE, period = Math.floor(firstMs / BEAT_MS)
  const id = await log.ask({ standby: ['carol'], when: { everyMs: 24 * 60 * MINUTE, firstMs } }), { task, owner, row } = await taskOf(log, id)
  assert.deepEqual([owner, row, present(await alice.state()).beatMs], [alice.id, null, BEAT_MS])
  for (const name of ['bob', 'carol'] as const) await taskOf(log, id, undefined, name)
  await assert.rejects(alice.enter('once.more', { begin: { task } }, [task.work]), { code: 'known' })
  await assert.rejects(bob.enter('not.mine', { end: { task: id } }, []), { code: 'author' })
  const leaves = [new Uint8Array(32).fill(7)], file = await carol.store(encodeBeat(leaves, []))
  await assert.rejects(carol.enter('too.early', { beat: { period, leaves, file } }, [file]), { code: 'time' })

  const served = serving(t, log, 'bob')
  log.to(firstMs)
  await until(alice, 'bob runs it', () => Promise.resolve(served.runs === 1))
  await beatOf(log, 'bob', period)
  const again = await bob.store(encodeBeat(leaves, []))
  await assert.rejects(bob.enter('again', { beat: { period, leaves, file: again } }, [again]), { code: 'again' })
  assert.deepEqual(await came(log, id), [{ n: 0, due: firstMs, by: bob.id, said: 'HELLO' }])

  await endEvery(alice, id)
  await taskOf(log, id, ({ endedMs }) => endedMs !== null)
  await assert.rejects(alice.enter('ended', { end: { task: id } }, []), { code: 'over' })
  assert.deepEqual(log.problems, [])
})

test('where nobody writes a standby has the log closed up to its turn, and steps in', { timeout: 300_000 }, async t => {
  const log = await openLog(t), firstMs = Date.now() + MINUTE, period = Math.floor(firstMs / BEAT_MS), id = await log.ask({ standby: ['carol'], when: { everyMs: 24 * 60 * MINUTE, firstMs } })
  await taskOf(log, id)
  const served = serving(t, log, 'carol')
  log.to((period + 1) * BEAT_MS + 6_000)
  await new Promise(resolve => { setTimeout(resolve, 2_000) })
  assert.equal(served.runs, 0, 'it is bob’s still')
  // Half of the period in which bob can say it has passed
  log.to((period + 1) * BEAT_MS + BEAT_MS / 2)
  await until(log.desks.alice, 'carol runs it', () => Promise.resolve(served.runs === 1))
  await beatOf(log, 'carol', period + 1)
  assert.deepEqual(await came(log, id), [{ n: 0, due: firstMs, by: log.desks.carol.id, said: 'HELLO' }])
  assert.deepEqual(log.problems, [])
})

test('a changed row of a signed state is a slot, and the state shown before is refused', { timeout: 300_000 }, async t => {
  const log = await openLog(t), { alice } = log.apps, desk = log.desks.alice, row = { log: alice.logId, domain: '/', path: ['topic', 'prices', 'tea'] }
  /** Alice signs states for this log. What she published last is what bob can show. */
  const priced = async (value: number) => {
    await alice.write('prices', 'set', { key: 'tea', value })
    await until(desk, 'the price is signed', async () => {
      const answer = await alice.queryFinal('prices', null)
      return answer.kind === 'final' && (answer.value as { readonly tea?: number }).tea === value && (await alice.publishCheckpoint('/')).length > 0
    })
  }
  await priced(5)
  const id = await log.ask({ when: { row, atMost: 5, perMs: 24 * 60 * MINUTE } }), served = serving(t, log, 'bob')
  const begun = await taskOf(log, id, open => (open.row?.value ?? null) !== null), is = present(await desk.row(row))
  // The runner works the hash out as the program does, or it would show the same value for ever
  assert.deepEqual([begun.row?.value, begun.row?.slots], [is.value, 0])

  await priced(7)
  // Bob looks at a row once a minute
  log.to(Date.now() + MINUTE)
  const { row: changed } = await taskOf(log, id, open => open.row?.slots === 1), slot = present(await desk.slot(id, 0))
  assert.notEqual(changed?.value, begun.row?.value)
  assert.ok(slot.dueMs <= slot.fromMs)
  await assert.rejects(log.desks.bob.enter('old', { change: { task: id, shown: is.shown } }, []), { code: 'shown' })
  await until(desk, 'bob runs it', () => Promise.resolve(served.runs === 1))
  await beatOf(log, 'bob', Math.floor(slot.fromMs / BEAT_MS))
  assert.deepEqual(await came(log, id), [{ n: 0, due: slot.dueMs, by: log.desks.bob.id, said: 'HELLO' }])
  assert.deepEqual(log.problems, [])
})
