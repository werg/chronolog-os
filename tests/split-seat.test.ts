// SPDX-License-Identifier: MIT
// Runs on hidden data (docs/PRIVATE_RUNS.md) with all real parts: Chronolog's program `groups` in a log of four devices and one service, its compiler in the
// sandbox, three seats with their engine, and the commands. What the protocol itself holds is tested in Chronolog.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { admitPrincipal, batchConfig, createLog, createLogIdentity, LogApplicationSession, LogService, notaryPolicy, putGenesis } from '@chronolog/peer-session'
import { encodeCanonicalCbor, hexToBytes } from '@chronolog/peer-session/canonical'
import { MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { base64ToBytes } from '../packages/wasm-os/src/base64.ts'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import { RunSlots } from '../packages/wasm-os/src/executor.ts'
import { groupsDesk, type GroupsDesk } from '../packages/wasm-os/src/groups-desk.ts'
import { RunOnError } from '../packages/wasm-os/src/run-on.ts'
import { askPrivate, bytesOfNumbers, collectPrivate, forgetPrivate, numbersIn } from '../packages/wasm-os/src/run-private.ts'
import { runSandbox } from '../packages/wasm-os/src/run-sandbox.ts'
import { secretCompiler } from '../packages/wasm-os/src/split-circuit.ts'
import { leaveSeats, serveSeats, type ServeSeatsOptions } from '../packages/wasm-os/src/split-seat.ts'
import { promptly } from './helpers.ts'
import { present } from './present.ts'
import { tempDir } from './temp-dir.ts'

const GROUPS = fileURLToPath(import.meta.resolve('@chronolog/derivations/groups.wasm')), PROGRAMS = fileURLToPath(import.meta.resolve('@chronolog/derivations/secret-programs.wasm'))
const MINUTES = 60_000, TIMES = { dealMs: 10 * MINUTES, runMs: 11 * MINUTES }
/** Where a seat keeps its secret keys, 64 bytes each. */
const KEYS = 'chronolog-split-keys/v1'
/** `(a + b) * c` of three hidden numbers. */
const SUM_TIMES = { module: new Uint8Array(readFileSync(PROGRAMS)), entry: 'sum_times', secret: 'u64*3', output: 'u64', publicInput: null }
const HIDDEN = [0x1122_3344_5566_7788n, 0x0102_0408_1020_4080n, 3n], RIGHT = BigInt.asUintN(64, (HIDDEN[0]! + HIDDEN[1]!) * HIDDEN[2]!)
const INPUT = bytesOfNumbers(HIDDEN, [64, 64, 64])

// The service is in this process, so no connection keeps it alive while a write waits for its vote
const alive = setInterval(() => {}, 1000)
test.after(() => { clearInterval(alive) })

const SEATS = ['bob', 'carol', 'dave'] as const
type Seat = typeof SEATS[number]

/** A log with the topic `groups`: alice's, who asks, with bob, carol and dave as members. */
async function openLog(t: test.TestContext) {
  const stores = { service: new MemoryBytesStore(), alice: new MemoryBytesStore(), bob: new MemoryBytesStore(), carol: new MemoryBytesStore(), dave: new MemoryBytesStore() }
  const host = new LogService({ identity: createLogIdentity(), store: stores.service })
  const people = { alice: createLogIdentity(), bob: createLogIdentity(), carol: createLogIdentity(), dave: createLogIdentity() }
  const genesis = await createLog(host, {
    creator: people.alice, creatorAccountId: 'alice', finality: notaryPolicy(host.info().voterId, { quietMs: 1_000, intervalMs: 500 }), settings: { '/': { limits: { fuel: 10_000_000 } } },
  })
  for (const name of SEATS) await admitPrincipal(host, genesis.logId, { admitter: people.alice, principalHex: people[name].publicKeyHex, role: 'writer', accountId: name })
  const open = async (name: keyof typeof people) => {
    const app = await LogApplicationSession.open({ genesis, host, identity: people[name], store: stores[name], syncIntervalMs: 0, prefetch: false })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const alice = await open('alice'), config = encodeCanonicalCbor([BigInt(TIMES.dealMs), BigInt(TIMES.runMs), [], [1n, true, 0n, new Uint8Array(16)], 0n])
  const bound = await alice.session.bindTopic({
    topic: 'groups', module: `cas:sha256-${await alice.cas.put(new Uint8Array(readFileSync(GROUPS)), [], 'public')}`, interpreter: 'batch', config: batchConfig(config), initialState: await putGenesis(alice.cas, encodeCanonicalCbor(new Map())),
  })
  assert.equal(bound.ok, true, JSON.stringify(bound))
  await alice.sync()
  return { stores, alice, seats: { bob: await open('bob'), carol: await open('carol'), dave: await open('dave') } }
}
type Log = Awaited<ReturnType<typeof openLog>>
const deskOf = (app: LogApplicationSession, problems?: string[]) => groupsDesk(app, {}, { pollMs: 200, report: (what, error) => { problems?.push(`${what}: ${String(error)}`) } })

/** Takes the seat until the test ends, or until `stop`. */
async function serving(t: test.TestContext, app: LogApplicationSession, more: Partial<ServeSeatsOptions> = {}, desk = deskOf(app)) {
  const end = new AbortController(), running = serveSeats(desk, { journal: new MemoryBytesStore(), sandbox: await runSandbox(), slots: new RunSlots(1), signal: end.signal, ...more })
  running.catch(() => undefined)
  const stop = async () => { end.abort(); await running }
  t.after(stop)
  return stop
}
/** Something that is final in the log, once it is there. */
async function until<T>(desk: GroupsDesk, what: string, look: () => Promise<T | null | undefined | false>): Promise<T> {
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
const offered = async (desk: GroupsDesk, { seats }: Log) => {
  for (const name of SEATS) await until(desk, `${name} takes a seat`, () => desk.seat(seats[name].id))
}
const options = async (asks: MemoryBytesStore) => ({ seats: SEATS, compiler: await secretCompiler(await runSandbox()), asks, confirm: () => true })
/** Whether one of the hidden numbers stands in there as the input has it. */
const shows = (bytes: Uint8Array) => HIDDEN.slice(0, 2).some((_, i) => holds(bytes, INPUT.subarray(8 * i, 8 * i + 8)))
/** As bytes, or as text in hex. */
const holds = (bytes: Uint8Array, what: Uint8Array) => {
  const all = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), sought = Buffer.from(what)
  return all.includes(sought) || all.includes(sought.toString('hex'))
}
/** Everything in a store, and all base64 in what is JSON there. */
async function insideOf(store: MemoryBytesStore): Promise<Uint8Array[]> {
  const inside = (value: unknown): Uint8Array[] => {
    if (typeof value === 'string') { try { return [base64ToBytes(value)] } catch { return [] } }
    return value !== null && typeof value === 'object' ? Object.values(value).flatMap(inside) : []
  }
  return (await store.entries()).flatMap(({ value }) => { try { return [value, ...inside(JSON.parse(new TextDecoder().decode(value)))] } catch { return [value] } })
}

test('numbers lie in a file with their lowest byte first', () => {
  const widths = [8, 16, 32, 64], bytes = Uint8Array.from({ length: 15 }, (_, i) => i + 1)
  assert.deepEqual(numbersIn(bytes, widths), [0x01n, 0x0302n, 0x0706_0504n, 0x0f0e_0d0c_0b0a_0908n])
  assert.deepEqual(bytesOfNumbers(numbersIn(bytes, widths), widths), bytes)
})

test('the commands: three take seats, a fourth gets the output, and is told first who can read the input together', { timeout: 600_000 }, async t => {
  const log = await openLog(t), { alice, seats } = log, desk = deskOf(alice), said: string[] = [], dir = tempDir(t, 'split-'), input = join(dir, 'hidden.bin'), store = join(dir, 'runs')
  t.mock.method(process.stderr, 'write', (text: string | Uint8Array) => { said.push(String(text)); return true })
  writeFileSync(input, INPUT)
  const end = new AbortController(), session = (app: LogApplicationSession) => ({ openSession: () => ({ app, split: {} }) })
  const served = SEATS.map(name => runCli(['serve', '--split', '--provider', name === 'dave' ? 'north' : 'south', '--store', join(dir, `${name}.sqlite`)], { ...session(seats[name]), signal: end.signal }))
  const ask = ['run', PROGRAMS, 'sum_times', '--private', '--with', 'bob,carol,dave', '--secret', 'u64*3', '--output', 'u64', '--in', input, '--store', store]
  try {
    await Promise.race([offered(desk, log), ...served.map(each => each.then(() => assert.fail('it ended')))])
    // Nobody is here to say yes
    await assert.rejects(runCli(ask, session(alice)), /RUN_NOT_CONFIRMED/u)
    assert.deepEqual(await desk.requests(), [], 'nothing was asked')
    assert.match(said.join(''), /ANY TWO OF THEM TOGETHER CAN: bob \([0-9a-f]{64}\) with carol/u)
    assert.deepEqual(await desk.times(), TIMES)
    assert.match(said.join(''), /Each of them has 11 minutes for an attempt/u)
    assert.match(said.join(''), /bob \([0-9a-f]{64}\) and carol \([0-9a-f]{64}\) say that their machines are with the same provider/u)

    said.length = 0
    const out = join(dir, 'out.bin'), answer = await promptly(runCli([...ask, '--yes', '--out', out], session(alice)), 'the output comes', 400_000) as { request: string, seats: string[], output: string[] }
    assert.deepEqual([answer.output, answer.seats], [[String(RIGHT)], SEATS.map(name => seats[name].id)])
    assert.deepEqual(numbersIn(new Uint8Array(readFileSync(out)), [64]), [RIGHT])
    assert.ok(said.join('').indexOf('ANY TWO OF THEM') < said.join('').indexOf('asked: '), 'said before it was sent')
    assert.deepEqual(readdirSync(store), [], 'the key is gone once the output is here')
    await until(desk, 'the request makes room', async () => (await desk.requests())?.length === 0)
    await assert.rejects(runCli(['run', 'fetch', answer.request, '--private', '--store', store], session(alice)), /RUN_NOT_KEPT/u)
  } finally { end.abort() }
  assert.deepEqual(await Promise.all(served), SEATS.map(name => ({ served: seats[name].id })))
  for (const name of SEATS) assert.ok(!shows(readFileSync(join(dir, `${name}.sqlite`))), `the input on the disk of ${name}`)
  assert.ok(shows(readFileSync(input)), 'it is found where it stands')
})

test('a seat that stops in the middle goes on from its disk, the asker too, and no input, seed or share stands in the log or on a disk', { timeout: 600_000 }, async t => {
  const log = await openLog(t), { alice, seats } = log, desk = deskOf(alice), asks = new MemoryBytesStore()
  const journals = { bob: new MemoryBytesStore(), carol: new MemoryBytesStore(), dave: new MemoryBytesStore() }
  // What each seat gives its engine: the seed, and its two parts of each hidden number. Nothing else shows them
  const starts: { readonly place: number, readonly seed: Uint8Array, readonly shares: Uint8Array }[] = [], post = Worker.prototype.postMessage
  t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, ...args: Parameters<Worker['postMessage']>) {
    const call = args[0] as { readonly does?: string, readonly seat?: (typeof starts)[number] } | null
    if (call?.does === 'start' && typeof call.seat === 'object') starts.push({ place: call.seat.place, seed: call.seat.seed.slice(), shares: call.seat.shares.slice() })
    post.apply(this, args)
  })
  for (const name of ['carol', 'dave'] as const) await serving(t, seats[name], { journal: journals[name] })

  // Bob's process ends as it writes down the second round
  const crash = new AbortController(), { bob: disk } = journals, problems: string[] = []
  let crashed = 0
  const journal: ServeSeatsOptions['journal'] = {
    get: key => disk.get(key), put: (key, value) => disk.put(key, value), delete: key => disk.delete(key),
    compareAndSwap: (key, expected, next, o) => {
      if (!/^split\/.*\/1$/u.test(key)) return disk.compareAndSwap(key, expected, next, o)
      crashed += 1
      crash.abort()
      return Promise.reject(new Error('the disk is gone'))
    },
  }
  const first = serveSeats(deskOf(seats.bob, problems), { journal, sandbox: await runSandbox(), slots: new RunSlots(1), signal: crash.signal })
  first.catch(() => undefined)
  await offered(desk, log)
  const key = present((await desk.seat(seats.bob.id))?.key)

  const id = await askPrivate(desk, SUM_TIMES, INPUT, { ...await options(asks), redos: 0 })
  for (const bytes of await insideOf(asks)) assert.ok(!shows(bytes), 'the input in what the asker keeps')
  await promptly(first, 'bob stops', 300_000)
  assert.equal(crashed, 1, problems.join('\n'))
  // As the disks are in the middle of a run. Afterwards most of it is gone
  const disks = (await Promise.all(SEATS.map(name => insideOf(journals[name])))).flat()
  assert.ok((await disk.keys('split/')).length > 0)
  await serving(t, seats.bob, { journal: disk })
  // What the asker keeps is enough
  const { values, attempt } = await promptly(collectPrivate(deskOf(alice), id, { asks }), 'the output comes', 400_000)
  assert.deepEqual([values, attempt], [[RIGHT], 0], 'the same attempt went on')
  assert.deepEqual(present(await desk.seat(seats.bob.id)).key, key)

  // Two parts were enough, and the third comes too
  await until(desk, 'all have given', async () => !(await desk.standing(id))?.given.includes(null))
  const request = await desk.request(id), standing = present(await desk.standing(id)), dealt = present(await desk.dealt(id, 0, 0))
  const contents = await Promise.all([request.work, request.circuit, dealt.file, ...standing.given.map(ref => present(ref))].map(async ref => present(await desk.content(ref))))
  const key32 = hexToBytes(id), rows = await Promise.all([
    ['run', key32], ['keys', key32], ['request', key32, Uint8Array.of(0)], ['words', key32, Uint8Array.of(0)], ['dealt', key32, Uint8Array.of(0, 0)],
    ...[0, 1, 2].map(place => ['given', key32, Uint8Array.of(place)]), ...SEATS.map(name => ['seat', hexToBytes(seats[name].id)]),
  ].map(async ask => {
    const row = await alice.queryFinal('groups', { name: 'groups/read/1', ask: encodeCanonicalCbor(ask) })
    assert.ok(row.kind === 'final' && row.value instanceof Uint8Array && row.value.length > 0, String(ask[0]))
    return row.value
  }))
  const inStores = async (stores: readonly MemoryBytesStore[]) => (await Promise.all(stores.map(insideOf))).flat()
  const places = { log: contents, rows, 'disks in the middle': disks, 'disks at the end': await inStores(Object.values(journals)), 'stores of the sessions and the service': await inStores(Object.values(log.stores)) }

  const seedsOf = (place: number) => new Set(starts.filter(start => start.place === place).map(({ seed }) => Buffer.from(seed).toString('hex')))
  assert.deepEqual([0, 1, 2].map(place => seedsOf(place).size), [1, 1, 1])
  assert.ok(starts.filter(({ place }) => place === 0).length > 1, 'bob began again, with the same seed')
  // After a count in 4 bytes, two parts of 8 bytes of each of the three numbers
  for (const { shares } of starts) assert.equal(shares.length, 4 + 3 * 16)
  const secrets = [
    ...starts.map(({ seed }) => ['a seed', seed] as const),
    ...starts.flatMap(({ shares }) => Array.from({ length: 6 }, (_, i) => ['a share', shares.subarray(4 + 8 * i, 12 + 8 * i)] as const)),
  ]
  const keys = await Promise.all(SEATS.map(async name => ['the key of a seat', present(await journals[name].get(KEYS))] as const))
  for (const [where, all] of Object.entries(places)) for (const bytes of all) {
    assert.ok(!shows(bytes), `the input: ${where}`)
    // A seat's own key is on its disk, for its owner alone
    for (const [what, secret] of where.startsWith('disks') ? secrets : [...secrets, ...keys]) assert.ok(!holds(bytes, secret), `${what}: ${where}`)
  }
  // The same search finds what does stand there
  assert.ok(contents.some(bytes => holds(bytes, present(dealt.names[0]))) && rows.some(bytes => holds(bytes, present(dealt.names[0]))))
  // All have given their part, so nothing of it stays with them
  for (const name of SEATS) await until(desk, `${name} forgets the run`, async () => (await journals[name].keys('split/')).length === 0)
})

test('the same three try again where one of them broke down', { timeout: 600_000 }, async t => {
  const log = await openLog(t), { alice, seats } = log, desk = deskOf(alice), asks = new MemoryBytesStore(), journal = new MemoryBytesStore()
  for (const name of ['carol', 'dave'] as const) await serving(t, seats[name])
  const stop = await serving(t, seats.bob, { journal })
  await offered(desk, log)
  await stop()
  const id = await askPrivate(desk, SUM_TIMES, INPUT, { ...await options(asks), redos: 1 })
  // Bob's own device has to have it: only the one whose desk waits is brought up to date
  const bob = deskOf(seats.bob)
  await until(bob, 'bob hears of it', () => bob.standing(id))
  await bob.enter('test.fail', ['fail', hexToBytes(id), 0n, 'busy'])
  await serving(t, seats.bob, { journal })
  const notes: string[] = [], { values, attempt } = await promptly(collectPrivate(desk, id, { asks, note: text => { notes.push(text) } }), 'the output comes', 400_000)
  assert.deepEqual([values, attempt], [[RIGHT], 1])
  assert.match(notes.join('\n'), /bob \([0-9a-f]{64}\) has too much to do\. The same three try again/u)
})

test('an output comes though one seat keeps its part back, and another left and came back with another key since it was asked', { timeout: 600_000 }, async t => {
  const log = await openLog(t), { alice, seats } = log, desk = deskOf(alice), asks = new MemoryBytesStore(), journal = new MemoryBytesStore()
  await serving(t, seats.carol)
  const daves = deskOf(seats.dave)
  let kept = 0
  await serving(t, seats.dave, {}, {
    ...daves, enter: (operationId, entry, contents) => {
      if (entry[0] !== 'give') return daves.enter(operationId, entry, contents)
      kept += 1
      return Promise.reject(new Error('dave keeps it'))
    },
  })
  const stop = await serving(t, seats.bob, { journal })
  await offered(desk, log)
  const before = present(await desk.seat(seats.bob.id)).key
  await stop()

  const id = await askPrivate(desk, SUM_TIMES, INPUT, { ...await options(asks), redos: 0 })
  await leaveSeats(deskOf(seats.bob))
  await until(desk, 'bob left', async () => await desk.seat(seats.bob.id) === null)
  await serving(t, seats.bob, { journal, newKey: true })
  const since = (await until(desk, 'bob is back', () => desk.seat(seats.bob.id))).key
  assert.notDeepEqual(since, before)
  assert.deepEqual(present(await desk.keys(id))[0], before, 'the request stays with the key of then')
  assert.equal(present(await journal.get(KEYS)).length, 2 * 64, 'the old key is still needed')

  const { values, attempt } = await promptly(collectPrivate(desk, id, { asks }), 'the output comes', 400_000)
  assert.deepEqual([values, attempt], [[RIGHT], 0])
  await until(desk, 'dave would have given', () => Promise.resolve(kept > 0))
  assert.equal(present(await desk.standing(id)).given[2], null)
  await forgetPrivate(desk, asks, id)
  await until(desk, 'the old key goes with the run', async () => (await journal.get(KEYS))?.length === 64)
  assert.deepEqual(present(await desk.seat(seats.bob.id)).key, since)
})

test('what a seat refuses ends with its name, and nothing takes another way', { timeout: 600_000 }, async t => {
  const log = await openLog(t), { alice, seats } = log, desk = deskOf(alice), asks = new MemoryBytesStore(), given = await options(asks)
  const refused = (code: string) => (error: unknown) => { assert.ok(error instanceof RunOnError, String(error)); assert.equal(error.code, code, error.message); return true }
  for (const name of ['carol', 'dave'] as const) await serving(t, seats[name])
  for (const name of ['carol', 'dave'] as const) await until(desk, `${name} takes a seat`, () => desk.seat(seats[name].id))
  await assert.rejects(askPrivate(desk, SUM_TIMES, INPUT, given), refused('RUN_SEAT_UNKNOWN'))
  await assert.rejects(askPrivate(desk, SUM_TIMES, INPUT, { ...given, seats: ['carol', 'dave'] }), refused('RUN_SEATS_INVALID'))
  await assert.rejects(askPrivate(desk, SUM_TIMES, INPUT, { ...given, seats: ['carol', 'dave', seats.carol.id] }), refused('RUN_SEATS_INVALID'))

  await serving(t, seats.bob, { maxFuel: 1_000 })
  await offered(desk, log)
  await assert.rejects(askPrivate(desk, { ...SUM_TIMES, entry: 'leaks_by_branch', secret: 'u64' }, INPUT.subarray(0, 8), given), refused('RUN_PROGRAM_UNFIT'))
  await assert.rejects(askPrivate(desk, SUM_TIMES, INPUT.subarray(1), given), refused('RUN_INPUT_INVALID'))
  await assert.rejects(askPrivate(desk, SUM_TIMES, INPUT, { ...given, confirm: () => false }), refused('RUN_NOT_CONFIRMED'))
  assert.deepEqual([await desk.requests(), await asks.keys()], [[], []], 'nothing was asked and nothing kept')

  const id = await askPrivate(desk, SUM_TIMES, INPUT, given)
  await assert.rejects(promptly(collectPrivate(desk, id, { asks }), 'it ends', 300_000), (error: unknown) => {
    refused('RUN_PRIVATE_FAILED')(error)
    assert.match(String(error), /bob \([0-9a-f]{64}\) allows less fuel or traffic than it takes/u)
    return true
  })
  assert.deepEqual(await asks.keys(), [], 'nothing more can come of it')
})
