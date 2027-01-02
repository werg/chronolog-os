// SPDX-License-Identifier: MIT
// Standing tasks over a log in memory and a clock that the test moves: what is run when, what stands in a beat, what its owner gets of it, and what a restart
// and a lost answer change about that: nothing.
// That the program does as this log in memory is tests/task-program.test.ts's to show, and that it holds in every order of events the models' (tests/task-model.test.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { generateMlKemKeyPair } from '@chronolog/crypto'
import { batchConfig } from '@chronolog/peer-session'
import { Tree } from '@chronolog/peer-session/testing'
import { casRef, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { bytesToHex, decodeCanonicalCbor, DEFAULT_DECODE_LIMITS, encodeCanonicalCbor, hexToBytes, sha256Sync, type CborValue } from '@chronolog/peer-session/canonical'
import type { StandingTask } from '@chronolog/derivations/standing'
import { bytesToBase64 } from '../packages/wasm-os/src/base64.ts'
import { RunEntryRefused, type BuildersDesk, type BuildersState } from '../packages/wasm-os/src/builders-desk.ts'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import { askEvery, collectEvery, endEvery, type EveryOptions } from '../packages/wasm-os/src/every.ts'
import { canonicalJson } from '../packages/wasm-os/src/internal/util.ts'
import { printedBy, RunOnError } from '../packages/wasm-os/src/run-on.ts'
import { RunSlots } from '../packages/wasm-os/src/executor.ts'
import type { RunSandbox } from '../packages/wasm-os/src/run-sandbox.ts'
import { modelSaid, receiptOf } from '../packages/wasm-os/src/outside-receipt.ts'
import { readStarterPackageBytes } from '../packages/wasm-os/src/packages.ts'
import { runWork, workOf } from '../packages/wasm-os/src/run-work.ts'
import type { AskedRequest } from '../packages/wasm-os/src/shapes.ts'
import { checkOutside, readTaskRequests, TaskRequestError, withRequests, type TaskOutside, type TaskRequest } from '../packages/wasm-os/src/task-requests.ts'
import { decodeBeat, encodeBeat, runTasks, slotWork, tasksProgram, unfit, type DoneSlot, type OpenTask, type RowNow, type RunTasksOptions, type TaskMessage, type TasksDesk, type TaskSlot, type TasksState } from '../packages/wasm-os/src/task-runner.ts'
import { promptly } from './helpers.ts'
import { present } from './present.ts'
import { assemble, SHOUT } from './zk-fixture.ts'

const MINUTE = 60_000, HOUR = 60 * MINUTE, MAX_FUEL = 1_000_000
/** A whole hour, so a period of beats begins with it. */
const T0 = 500_000 * HOUR, PERIOD = 500_000
/** A little after the full hour: the beat of the hour before is made by then. */
const BEAT = 10_000
/** A log whose rows tasks go by, and which every device here has open. */
const OTHER = '11'.repeat(32)
const seat = (byte: string) => ({ id: byte.repeat(32), keys: generateMlKemKeyPair() })
const alice = seat('aa'), bob = seat('bb'), carol = seat('cc'), people = { alice, bob, carol }
type Seat = typeof alice

/** Adds one to the digit that it finds in /pkg/slot/carry, prints it and leaves it in /mnt/carry. Without that file it begins with 1. */
const COUNT = assemble(`(module
  (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 200) "/pkg/slot/carry") (data (i32.const 232) "/mnt/carry")
  (func (export "_start")
    (i32.store8 (i32.const 64) (i32.const 48))
    (i32.store (i32.const 0) (i32.const 64)) (i32.store (i32.const 4) (i32.const 1))
    (if (i32.eqz (call $open (i32.const 3) (i32.const 0) (i32.const 200) (i32.const 15) (i32.const 0) (i64.const 2) (i64.const 2) (i32.const 0) (i32.const 12)))
      (then (drop (call $read (i32.load (i32.const 12)) (i32.const 0) (i32.const 1) (i32.const 8)))))
    (i32.store8 (i32.const 64) (i32.add (i32.load8_u (i32.const 64)) (i32.const 1)))
    (drop (call $open (i32.const 3) (i32.const 0) (i32.const 232) (i32.const 10) (i32.const 9) (i64.const -1) (i64.const -1) (i32.const 0) (i32.const 12)))
    (drop (call $write (i32.load (i32.const 12)) (i32.const 0) (i32.const 1) (i32.const 8)))
    (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))))`)

/** The log, as far as tasks go. `answers` is asked about each entry that it has taken: where it throws, the answer is lost. */
function openLog(t: test.TestContext, answers: (message: TaskMessage) => void = () => undefined) {
  t.mock.timers.enable({ apis: ['Date'], now: T0 })
  const contents = new Map<string, Uint8Array>(), heard = new Set<() => void>(), entries: { by: string, operationId: string, message: TaskMessage }[] = [], problems: string[] = []
  const tasks: Record<string, OpenTask> = {}, beats: Record<string, Map<number, string>> = {}
  /** Up to when it is final: an entry closes the time up to itself, and otherwise nothing does unless somebody asks. `row`: what the row that tasks go by is in the newest signed state, and up to when that has everything. */
  const log: { finalMs: number, deaf: boolean, readonly asked: number[], row: { readonly value: string, readonly atMs: number } | null } = { finalMs: T0, deaf: false, asked: [], row: null }
  const slots: Record<string, TaskSlot[]> = {}
  const news = () => { for (const each of heard) each() }
  const desk = ({ id }: Seat): TasksDesk => ({
    id, logId: 'log', report: (what, error) => { problems.push(`${what}: ${String(error)}`) },
    content: ref => Promise.resolve(contents.get(ref) ?? null),
    store: bytes => { const ref = casRef(bytesToHex(sha256Sync(bytes))); contents.set(ref, bytes.slice()); return Promise.resolve(ref) },
    state: () => Promise.resolve(structuredClone({ atMs: log.finalMs, beatMs: HOUR, tasks }) satisfies TasksState),
    beat: (executor, period) => Promise.resolve(beats[executor]?.get(period) ?? null),
    slot: (task, n) => Promise.resolve(slots[task]?.[n] ?? null),
    row: () => Promise.resolve(log.row === null ? null : { value: log.row.value, shown: log.row as unknown as RowNow['shown'] }),
    sees: each => each === OTHER,
    devices: name => Object.entries(people).filter(([account]) => account === name).map(([, { id: key }]) => key),
    close: atMs => {
      log.asked.push(atMs)
      if (!log.deaf && atMs <= Date.now()) { log.finalMs = Math.max(log.finalMs, atMs); news() }
      return Promise.resolve()
    },
    enter: (operationId, message, declared) => {
      for (const ref of declared) assert.ok(contents.has(ref), 'what an entry declares is there')
      entries.push({ by: id, operationId, message })
      if ('begin' in message) tasks[taskOf(operationId)] = { task: message.begin.task, owner: id, beganMs: Date.now(), endedMs: null, row: 'row' in message.begin.task.when ? { slots: 0, seenMs: 0, value: null } : null }
      else if ('end' in message) {
        const open = tasks[message.end.task]
        if (open?.owner !== id) return Promise.reject(new RunEntryRefused('end', 'not_the_owner'))
        tasks[message.end.task] = { ...open, endedMs: Date.now() }
      } else if ('change' in message) {
        // As the program has it: the first value is what it starts from, and each other one after it a slot
        const { task: of, shown } = message.change, open = present(tasks[of]), was = present(open.row), is = shown as unknown as NonNullable<typeof log.row>
        if (open.endedMs !== null) return Promise.reject(new RunEntryRefused('change', 'over'))
        if (is.atMs <= was.seenMs) return Promise.reject(new RunEntryRefused('change', 'shown'))
        if (was.value !== null && was.value !== is.value) (slots[of] ??= []).push({ dueMs: is.atMs, fromMs: Date.now() })
        tasks[of] = { ...open, row: { slots: slots[of]?.length ?? 0, seenMs: is.atMs, value: is.value } }
      } else {
        // As the program has it: in the next period alone, and once
        const { period, file } = message.beat, mine = beats[id] ??= new Map()
        // The same entry again is the same entry
        if (mine.get(period) === file) return Promise.resolve()
        if (period !== Math.floor(Date.now() / HOUR) - 1) return Promise.reject(new RunEntryRefused('beat', 'time'))
        if (mine.has(period)) return Promise.reject(new RunEntryRefused('beat', 'again'))
        mine.set(period, file)
      }
      log.finalMs = Date.now()
      try { answers(message) } catch (error) { return Promise.reject(error as Error) }
      news()
      return Promise.resolve()
    },
    async *passes(signal) {
      while (!signal.aborted) {
        yield
        await new Promise<void>(resolve => {
          const on = () => { heard.delete(on); signal.removeEventListener('abort', on); resolve() }
          heard.add(on)
          signal.addEventListener('abort', on, { once: true })
          if (signal.aborted) on()
        })
      }
    },
  })
  const taskOf = (operationId: string) => present(operationId.split('.').at(-1))
  return {
    desk, entries, problems, contents, log, tasks,
    beats: (by: Seat) => entries.flatMap(({ by: id, message }) => id === by.id && 'beat' in message ? [message.beat] : []),
    /** Moves the clock, as if time had passed. */
    to: (ms: number) => { t.mock.timers.setTime(ms); news() },
  }
}
type Log = ReturnType<typeof openLog>

test('the program of the log is spoken to as it reads and answers', async t => {
  const log = openLog(t), id = await ask(log, new MemoryBytesStore()), { task } = present(log.tasks[id]), { format: _, ...fields } = task
  const json = new TextEncoder().encode(canonicalJson(fields)), key = hexToBytes(id), file = casRef('5a'.repeat(32)), written: { updates: readonly { input: unknown }[], content?: readonly string[] }[] = []
  const rows = new Map<string, CborValue>([
    ['all', [key]], [`task/${id}`, [hexToBytes(alice.id), [hexToBytes(bob.id)], [0n, 0n], 0n, 0n, null, BigInt(T0), BigInt(T0 + 7), [0n], 0n, 0n, 0n, 0n, null]],
    [`record/${id}/00`, json.slice(0, 100)], [`record/${id}/01`, json.slice(100)],
    [`beats/${bob.id}/${(PERIOD % 256).toString(16).padStart(2, '0')}`, [BigInt(PERIOD), 1n, key, file]],
  ])
  const app = {
    queryFinal: (_topic: string, { name, ask: asked }: { name: string, ask: Uint8Array }) => {
      const [table, ...keys] = name === 'tasks/all/1' ? ['all'] : decodeCanonicalCbor(asked, DEFAULT_DECODE_LIMITS) as [string, ...Uint8Array[]]
      const row = rows.get([table, ...keys.map(each => bytesToHex(each))].join('/'))
      return Promise.resolve({ kind: 'final', value: row === undefined ? new Uint8Array(0) : encodeCanonicalCbor(row), cut: { throughMs: T0 + 9 }, binding: { config: batchConfig(encodeCanonicalCbor([BigInt(HOUR), 600_000n, []])) } })
    },
    submit: (submission: (typeof written)[number]) => { written.push(submission); return Promise.resolve({ stored: true, outcomes: [{ outcome: 'accepted' }] }) },
  } as unknown as Parameters<typeof tasksProgram>[0]
  const program = tasksProgram(app)
  assert.deepEqual(await program.state(), { atMs: T0 + 9, beatMs: HOUR, tasks: { [id]: { task, owner: alice.id, beganMs: T0, endedMs: T0 + 7, row: null } } })
  // The place of a period is used again after 256 of them
  assert.deepEqual([await program.beat(bob.id, PERIOD), await program.beat(bob.id, PERIOD + 256), await program.beat(carol.id, PERIOD)], [file, null, null])
  await program.enter('1', { begin: { task } }, [])
  await program.enter('2', { beat: { period: PERIOD, leaves: [key], file } }, [file])
  await program.enter('3', { end: { task: id } }, [])
  // No log is open here, so this works only because the runner loaded the state tree for the beat
  const tree = Tree.of([key])
  assert.deepEqual(written.map(({ updates: [update] }) => decodeCanonicalCbor(present(update).input as Uint8Array, DEFAULT_DECODE_LIMITS)), [['begin', json], ['beat', BigInt(PERIOD), 1n, tree.root, hexToBytes('5a'.repeat(32))], ['end', key]])
  assert.equal(written[1]?.content?.length, 1)
  tree.release()
})

/** In this process, in place of the sandbox, and counted. */
const here = (before: () => void = () => undefined) => {
  const counted = { runs: 0, isolation: 'none' as const, run: (...[work, { maxFuel }]: Parameters<RunSandbox['run']>) => {
    counted.runs += 1
    before()
    return runWork(work, { maxFuel })
  } }
  return counted
}
/** Runs tasks for somebody, and gives what ends it. */
function serving(t: test.TestContext, log: Log, who: Seat, more: Partial<RunTasksOptions> = {}) {
  const stop = new AbortController()
  const running = runTasks(log.desk(who), { secretKeys: [who.keys.secretKey], journal: new MemoryBytesStore(), sandbox: here(), maxFuel: MAX_FUEL, restMs: 1, signal: stop.signal, ...more })
  running.catch(() => undefined)
  const end = async () => { stop.abort(); await running }
  t.after(end)
  return end
}
const wait = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms) })
const until = (what: string, holds: () => boolean) => promptly((async () => { while (!holds()) await wait(2) })(), what, 20_000)
/** Long enough for a runner that had something to do to have done it. */
const quiet = () => wait(150)

/** The topic `builders` of the same log, in which bob and carol offer to run things. */
const builders = (log: Log): BuildersDesk => {
  const executors = Object.fromEntries([alice, bob, carol].map(({ id, keys }) => [id, { key: bytesToBase64(keys.publicKey), maxFuel: MAX_FUEL, atMs: 0, opId: '' }]))
  const { passes } = log.desk(alice), state = { executors, distrusted: {} } as unknown as BuildersState
  return {
    passes, topic: 'builders', visibility: 'public', state: () => Promise.resolve(state),
    app: { id: alice.id, members: () => Object.entries(people).map(([accountId, { id }]) => ({ accountId, principalHex: id })) },
  } as unknown as BuildersDesk
}
const ask = (log: Log, tasks: MemoryBytesStore, { module = COUNT, input = '', everyMs = 30 * MINUTE, firstMs = T0 + MINUTE, ...more }: Partial<EveryOptions> & { module?: Uint8Array, input?: string, everyMs?: number, firstMs?: number } = {}) =>
  askEvery(builders(log), log.desk(alice), { module, args: ['program'], input: new TextEncoder().encode(input) }, { on: 'bob', when: { everyMs, firstMs }, tasks, confirm: () => true, ...more })
const printed = async ({ output }: DoneSlot) => new TextDecoder().decode(present(await printedBy(output)).stdout)
const printedAll = async (done: readonly DoneSlot[]) => await Promise.all(done.map(printed))

test('slots are run when they are due, each finds what the last one left, and their owner gets them out of one beat', { timeout: 60_000 }, async t => {
  const log = openLog(t), tasks = new MemoryBytesStore(), sandbox = here(), id = await ask(log, tasks, { carry: true })
  serving(t, log, bob, { sandbox })
  await quiet()
  assert.equal(sandbox.runs, 0, 'nothing is due')
  log.to(T0 + MINUTE)
  await until('the first slot is run', () => sandbox.runs === 1)
  log.to(T0 + 31 * MINUTE)
  await until('the second slot is run', () => sandbox.runs === 2)
  await quiet()
  assert.deepEqual(log.beats(bob), [], 'nothing is said before the period is over')
  log.to(T0 + HOUR + BEAT)
  await until('the beat', () => log.beats(bob).length === 1)

  const beat = present(log.beats(bob)[0])
  assert.deepEqual([beat.period, beat.leaves.length], [PERIOD, 2])
  const { done, astray } = await collectEvery(log.desk(alice), id, { tasks })
  assert.deepEqual([done.map(({ n, due, by }) => [n, due - T0, by]), astray], [[[0, MINUTE, bob.id], [1, 31 * MINUTE, bob.id]], []])
  assert.deepEqual(await printedAll(done), ['1', '2'])
  await assert.rejects(collectEvery(log.desk(alice), id, { tasks: new MemoryBytesStore() }), { code: 'TASK_NOT_KEPT' })
  assert.deepEqual(log.problems, [])
})

test('an output like the one before stands in the beat once, and none of it in the clear', { timeout: 60_000 }, async t => {
  const log = openLog(t), tasks = new MemoryBytesStore(), sandbox = here(), id = await ask(log, tasks, { module: SHOUT, input: 'midnight harvest' })
  serving(t, log, bob, { sandbox })
  for (const [runs, minutes] of [[1, 1], [2, 31], [2, 60], [3, 61], [4, 91], [4, 120]] as const) {
    log.to(T0 + minutes * MINUTE + BEAT)
    await until(`${runs} runs`, () => sandbox.runs === runs)
    await quiet()
  }
  const files = log.beats(bob).map(({ file }) => present(log.contents.get(file)))
  assert.deepEqual(files.map(file => { const { leaves, places } = present(decodeBeat(file)); return [leaves.length, places.length] }), [[2, 1], [2, 0]])
  for (const bytes of log.contents.values()) assert.doesNotMatch(Buffer.from(bytes).toString('latin1'), /midnight harvest/iu)
  assert.deepEqual(await printedAll((await collectEvery(log.desk(alice), id, { tasks })).done), Array(4).fill('MIDNIGHT HARVEST'))
})

test('a restart runs nothing again, and a beat whose answer was lost is said again as it was', { timeout: 60_000 }, async t => {
  let lost = 0
  const log = openLog(t, message => { if ('beat' in message && lost++ === 0) throw new Error('the connection broke') })
  const tasks = new MemoryBytesStore(), journal = new MemoryBytesStore(), sandbox = here(), id = await ask(log, tasks, { everyMs: 24 * HOUR })
  const end = serving(t, log, bob, { sandbox, journal })
  log.to(T0 + MINUTE)
  await until('the slot is run', () => sandbox.runs === 1)
  await quiet()
  await end()
  const again = serving(t, log, bob, { sandbox, journal })
  await quiet()
  assert.equal(sandbox.runs, 1, 'its result is on disk')

  // The log takes the beat, and its answer doesn't come. Its state has it at the next look
  log.to(T0 + HOUR + BEAT)
  await until('the beat', () => log.beats(bob).length >= 1)
  await quiet()
  await again()
  serving(t, log, bob, { sandbox, journal })
  await quiet()
  assert.equal(new Set(log.beats(bob).map(({ file }) => file)).size, 1, 'one file, however often it was said')
  assert.equal(new Set(log.entries.filter(({ message }) => 'beat' in message).map(({ operationId }) => operationId)).size, 1)
  assert.equal((await collectEvery(log.desk(alice), id, { tasks })).done.length, 1)
})

test('a beat that the log never got is said again with the same bytes', { timeout: 60_000 }, async t => {
  const log = openLog(t), tasks = new MemoryBytesStore(), sandbox = here(), files: string[] = []
  await ask(log, tasks)
  const stop = new AbortController(), desk = log.desk(bob)
  const running = runTasks({
    ...desk, enter: (operationId, message, contents) => {
      if ('beat' in message) { files.push(message.beat.file); if (files.length < 3) return Promise.reject(new Error('offline')) }
      return desk.enter(operationId, message, contents)
    },
  }, { secretKeys: [bob.keys.secretKey], journal: new MemoryBytesStore(), sandbox, maxFuel: MAX_FUEL, restMs: 1, signal: stop.signal })
  t.after(async () => { stop.abort(); await running })
  log.to(T0 + MINUTE)
  await until('the slot is run', () => sandbox.runs === 1)
  log.to(T0 + HOUR + BEAT)
  await until('the beat', () => log.beats(bob).length === 1)
  assert.deepEqual([files.length, new Set(files).size], [3, 1])
})

test('a standby steps in once the one before it is silent, and not before the log is final up to then', { timeout: 60_000 }, async t => {
  const log = openLog(t), tasks = new MemoryBytesStore(), sandbox = here(), day = 24 * HOUR, steps = T0 + 90 * MINUTE
  const id = await ask(log, tasks, { standby: ['carol'], everyMs: day })
  serving(t, log, carol, { sandbox })
  for (const at of [T0 + MINUTE, T0 + HOUR + BEAT, steps - 1]) { log.to(at); await quiet() }
  assert.deepEqual(log.log.asked, [], 'nobody is asked for a time that is still to come')
  log.log.deaf = true
  log.to(steps)
  await until('nobody writes here, so carol asks for the time', () => log.log.asked.length > 0)
  await quiet()
  assert.deepEqual([log.log.asked, sandbox.runs], [[steps], 0], 'bob may have said something that isn’t final yet')
  log.log.deaf = false
  log.to(steps + MINUTE)
  await until('carol runs it', () => sandbox.runs === 1)
  log.to(T0 + 2 * HOUR + BEAT)
  await until('and says so', () => log.beats(carol).length === 1)
  assert.deepEqual((await collectEvery(log.desk(alice), id, { tasks })).done.map(({ n, by }) => [n, by]), [[0, carol.id]])
})

test('a standby leaves alone what the one before it did', { timeout: 60_000 }, async t => {
  const log = openLog(t), tasks = new MemoryBytesStore(), first = here(), second = here()
  const id = await ask(log, tasks, { standby: ['carol'], everyMs: 24 * HOUR })
  serving(t, log, bob, { sandbox: first })
  serving(t, log, carol, { sandbox: second })
  log.to(T0 + MINUTE)
  await until('bob runs it', () => first.runs === 1)
  log.to(T0 + HOUR + BEAT)
  await until('and says so', () => log.beats(bob).length === 1)
  for (const minutes of [70, 90, 121, 180]) { log.to(T0 + minutes * MINUTE); await quiet() }
  assert.equal(second.runs, 0)
  assert.equal((await collectEvery(log.desk(alice), id, { tasks })).done.length, 1)
})

test('a standby goes on with what the one before it carried', { timeout: 60_000 }, async t => {
  const log = openLog(t), tasks = new MemoryBytesStore(), first = here(), id = await ask(log, tasks, { standby: ['carol'], everyMs: HOUR, carry: true })
  const end = serving(t, log, bob, { sandbox: first }), second = here()
  log.to(T0 + MINUTE)
  await until('bob runs the first one', () => first.runs === 1)
  log.to(T0 + HOUR + BEAT)
  await until('and says so', () => log.beats(bob).length === 1)
  await end()
  serving(t, log, carol, { sandbox: second })
  log.to(T0 + 150 * MINUTE)
  await until('carol runs the second one', () => second.runs === 1)
  log.to(T0 + 3 * HOUR + BEAT)
  await until('and says so', () => log.beats(carol).length === 1)
  const { done } = await collectEvery(log.desk(alice), id, { tasks })
  assert.deepEqual([done.map(({ by }) => by), await printedAll(done)], [[bob.id, carol.id], ['1', '2']])
})

test('after a beat that came too late the output is said again, since nobody has it', { timeout: 60_000 }, async t => {
  const log = openLog(t), tasks = new MemoryBytesStore(), journal = new MemoryBytesStore(), sandbox = here(), id = await ask(log, tasks, { module: SHOUT, input: 'hello', everyMs: HOUR })
  const end = serving(t, log, bob, { sandbox, journal })
  log.to(T0 + MINUTE)
  await until('the first one is run', () => sandbox.runs === 1)
  await quiet()
  await end()
  log.to(T0 + 2 * HOUR + 2 * MINUTE)
  serving(t, log, bob, { sandbox, journal })
  await until('the third one is run', () => sandbox.runs === 2)
  await until('the first beat is refused', () => log.problems.some(problem => problem.includes('a beat is refused')))
  await quiet()
  log.to(T0 + 3 * HOUR + BEAT)
  await until('the beat of the third one', () => log.beats(bob).length === 2)
  const { done } = await collectEvery(log.desk(alice), id, { tasks })
  assert.deepEqual([done.map(({ n }) => n), await printedAll(done)], [[2], ['HELLO']])
})

test('what was missed is not made up for: of each task the newest slot is run', { timeout: 60_000 }, async t => {
  const log = openLog(t), tasks = new MemoryBytesStore(), sandbox = here(), id = await ask(log, tasks, { everyMs: HOUR })
  log.to(T0 + 5 * HOUR + 2 * MINUTE)
  serving(t, log, bob, { sandbox })
  await until('one is run', () => sandbox.runs === 1)
  await quiet()
  log.to(T0 + 6 * HOUR + BEAT)
  await until('a beat', () => log.beats(bob).length === 1)
  assert.deepEqual((await collectEvery(log.desk(alice), id, { tasks })).done.map(({ n }) => n), [5])
})

test('the slot that is due as the task begins is none of it', { timeout: 60_000 }, async t => {
  const log = openLog(t), tasks = new MemoryBytesStore(), sandbox = here(), id = await ask(log, tasks, { firstMs: T0 })
  serving(t, log, bob, { sandbox })
  log.to(T0 + MINUTE)
  await quiet()
  assert.equal(sandbox.runs, 0)
  log.to(T0 + 30 * MINUTE)
  await until('the next one is run', () => sandbox.runs === 1)
  log.to(T0 + HOUR + BEAT)
  await until('the beat', () => log.beats(bob).length === 1)
  assert.deepEqual((await collectEvery(log.desk(alice), id, { tasks })).done.map(({ n }) => n), [1])
})

const onRow = (log: Log, tasks: MemoryBytesStore, more: Parameters<typeof ask>[2] = {}) =>
  ask(log, tasks, { module: SHOUT, input: 'hello', when: { row: { log: OTHER, domain: '/', path: ['topic', 'prices', 'tea'] }, atMost: 5, perMs: HOUR }, ...more })
const changesOf = (log: Log) => log.entries.flatMap(({ by, message }) => 'change' in message ? [by] : [])

test('a task that goes by a row is run when its signed value is another, and not when the same is signed again', { timeout: 60_000 }, async t => {
  const log = openLog(t), tasks = new MemoryBytesStore(), sandbox = here(), id = await onRow(log, tasks)
  serving(t, log, bob, { sandbox })
  await quiet()
  assert.deepEqual(changesOf(log), [], 'nothing is signed yet')
  log.log.row = { value: 'a', atMs: T0 + MINUTE }
  log.to(T0 + 2 * MINUTE)
  await until('what it starts from is shown', () => changesOf(log).length === 1)
  log.log.row = { value: 'a', atMs: T0 + 3 * MINUTE }
  log.to(T0 + 4 * MINUTE)
  await quiet()
  assert.deepEqual([changesOf(log).length, sandbox.runs], [1, 0])
  log.log.row = { value: 'b', atMs: T0 + 5 * MINUTE }
  log.to(T0 + 7 * MINUTE)
  await until('the change is run', () => sandbox.runs === 1)
  log.to(T0 + HOUR + BEAT)
  await until('the beat', () => log.beats(bob).length === 1)
  const { done } = await collectEvery(log.desk(alice), id, { tasks })
  assert.deepEqual([done.map(({ n, due, by }) => [n, due - T0, by]), await printedAll(done)], [[[0, 5 * MINUTE, bob.id]], ['HELLO']])
  assert.deepEqual(log.problems, [])

  await endEvery(log.desk(alice), id)
  log.log.row = { value: 'c', atMs: T0 + HOUR + MINUTE }
  log.to(T0 + HOUR + 5 * MINUTE)
  await quiet()
  assert.deepEqual([changesOf(log).length, sandbox.runs], [2, 1], 'an ended task is left alone')
})

test('a standby shows a change only if the one before it has not', { timeout: 60_000 }, async t => {
  const log = openLog(t), tasks = new MemoryBytesStore()
  await onRow(log, tasks, { standby: ['carol'] })
  log.log.row = { value: 'a', atMs: T0 }
  const end = serving(t, log, bob)
  serving(t, log, carol)
  await until('bob shows it', () => changesOf(log).length === 1)
  await end()
  log.log.row = { value: 'b', atMs: T0 + MINUTE }
  for (const minutes of [2, 30, 61]) { log.to(T0 + minutes * MINUTE); await quiet() }
  assert.deepEqual(changesOf(log), [bob.id], 'carol saw it after two minutes, and waits for an hour')
  log.to(T0 + 62 * MINUTE)
  await until('carol shows it', () => changesOf(log).length === 2)
  assert.deepEqual(changesOf(log), [bob.id, carol.id])
})

test('a slot that fails is tried three times, and the others of its period are said without it', { timeout: 60_000 }, async t => {
  const log = openLog(t), tasks = new MemoryBytesStore()
  await ask(log, tasks, { everyMs: 24 * HOUR })
  const broken = here(() => { throw new Error('no memory left') })
  serving(t, log, bob, { sandbox: broken })
  log.to(T0 + MINUTE)
  await until('three tries', () => broken.runs === 3)
  log.to(T0 + HOUR + BEAT)
  await quiet()
  assert.deepEqual([broken.runs, log.beats(bob).length], [3, 0], 'nothing came of it, so nothing is said')
  assert.equal(log.problems.filter(problem => problem.includes('no memory left')).length, 3)
})

test('nothing is due after a task was ended, and only its owner ends it', { timeout: 60_000 }, async t => {
  const log = openLog(t), tasks = new MemoryBytesStore(), sandbox = here(), id = await ask(log, tasks)
  await assert.rejects(endEvery(log.desk(carol), id), { code: 'TASK_REFUSED' })
  log.to(T0 + MINUTE)
  serving(t, log, bob, { sandbox })
  await until('one is run', () => sandbox.runs === 1)
  log.to(T0 + 10 * MINUTE)
  await endEvery(log.desk(alice), id)
  for (const minutes of [31, 60, 91]) { log.to(T0 + minutes * MINUTE + BEAT); await quiet() }
  assert.deepEqual([sandbox.runs, log.beats(bob).length], [1, 1], 'what was done before is said')
  assert.notEqual((await collectEvery(log.desk(alice), id, { tasks })).endedMs, null)
})

test('a task that can’t be done whole is not begun', async t => {
  const log = openLog(t), id = await ask(log, new MemoryBytesStore()), open = present(log.tasks[id])
  const row = { log: OTHER, domain: '/bank', path: ['ann'] }, seen = { sees: () => true }, unseen = { sees: () => false }, changes = { when: { row, atMost: 1, per: HOUR } }, other = (change: Partial<StandingTask>): OpenTask => ({ ...open, task: { ...open.task, ...change } })
  assert.equal(unfit(open, unseen, MAX_FUEL), null)
  assert.equal(unfit(other(changes), seen, MAX_FUEL), null)
  assert.match(String(unfit(other(changes), unseen, MAX_FUEL)), /isn't open here/u)
  for (const change of [
    { reads: [row] }, { fetch: ['prices'] }, { act: { most: 1, waitMs: 0, lateMs: 1 } }, { maxFuel: MAX_FUEL + 1 }, { untilMs: T0 + 400 * 24 * HOUR },
  ]) assert.notEqual(unfit(other(change), seen, MAX_FUEL), null, JSON.stringify(change))
})

test('the file of a beat says nothing of the length or the order of what is in it', () => {
  const salt = (n: number) => new Uint8Array(32).fill(n), sealed = (length: number) => globalThis.crypto.getRandomValues(new Uint8Array(length))
  const leaves = [3, 1, 2].map(salt)
  const short = encodeBeat(leaves, [{ salt: salt(1), sealed: sealed(10) }]), long = encodeBeat(leaves, [{ salt: salt(1), sealed: sealed(252) }]), more = encodeBeat(leaves, [{ salt: salt(1), sealed: sealed(253) }])
  assert.deepEqual([long.length - short.length, more.length - short.length], [0, 256])
  assert.deepEqual(present(decodeBeat(short)).leaves.map(leaf => leaf[0]), [1, 2, 3])
  const unsorted = short.slice()
  unsorted[short.length - 257 - 32] = 0
  for (const wrong of [unsorted, short.subarray(0, -1), short.subarray(1), new Uint8Array(0), encodeBeat([], [])]) assert.equal(decodeBeat(wrong), null)
})

// --- The outside ------------------------------------------------------------------------------------------

/** Sends its standard input to /dev/http so many times, and prints what comes each time. */
const asker = (times: number) => assemble(`(module
  (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 200) "/dev/http")
  (func (export "_start") (local $length i32) (local $left i32)
    (i32.store (i32.const 0) (i32.const 1024)) (i32.store (i32.const 4) (i32.const 4096))
    (drop (call $read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8)))
    (local.set $length (i32.load (i32.const 8)))
    (local.set $left (i32.const ${times}))
    (loop $again
      (drop (call $open (i32.const 3) (i32.const 0) (i32.const 200) (i32.const 9) (i32.const 0) (i64.const 66) (i64.const 66) (i32.const 0) (i32.const 12)))
      (i32.store (i32.const 4) (local.get $length))
      (drop (call $write (i32.load (i32.const 12)) (i32.const 0) (i32.const 1) (i32.const 8)))
      (block $done
        (loop $more
          (i32.store (i32.const 16) (i32.const 8192)) (i32.store (i32.const 20) (i32.const 4096)) (i32.store (i32.const 8) (i32.const 0))
          (drop (call $read (i32.load (i32.const 12)) (i32.const 16) (i32.const 1) (i32.const 8)))
          (br_if $done (i32.eqz (i32.load (i32.const 8))))
          (i32.store (i32.const 20) (i32.load (i32.const 8)))
          (drop (call $write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 8)))
          (br $more)))
      (local.set $left (i32.sub (local.get $left) (i32.const 1)))
      (br_if $again (local.get $left)))))`)
const SITE = 'https://model.example', KEY = 'sk-test-0123456789abcdef', PROMPT = '{"model":"small","prompt":"midnight harvest"}'
const lineOf = (method: string, url: string, body = '') => `${JSON.stringify({ method, url, headers: [['content-type', 'application/json'], ['authorization', 'Bearer of the program']], length: body.length })}\n${body}`
/** Once an hour: one slot in the first beat. */
const model = (more: Partial<TaskRequest> = {}) => ({ everyMs: HOUR, outside: { model: { method: 'POST', url: `${SITE}/v1`, most: 1, key: true, ...more } satisfies TaskRequest } })
type Sent = { readonly url: string, readonly init: RequestInit }
/** A site that answers as `answers` says, and what it got. */
function site(answers: (sent: Sent) => Promise<Response> | Response, more: Partial<TaskOutside['sites'][string]> = {}) {
  const got: Sent[] = [], fetchFn = (async (url: string, init: RequestInit) => { const sent = { url, init }; got.push(sent); return await answers(sent) }) as unknown as typeof fetch
  return { got, outside: { sites: { [SITE]: { for: ['alice'], perDay: 100, key: { header: 'Authorization', value: `Bearer ${KEY}` }, ...more } }, fetchFn } satisfies TaskOutside }
}
const answering = () => Response.json({ model: 'small-1', text: `you came with Bearer ${KEY}`, usage: { input_tokens: 7, output_tokens: 5 } }, { headers: { 'set-cookie': 'a=b' } })
/** Answers nothing until whoever asks goes away. */
const silent = ({ init }: Sent) => new Promise<Response>((_, reject) => { init.signal?.addEventListener('abort', () => { reject(init.signal?.reason as Error) }) })
/** Bob's beat of the first hour, and what alice gets of it. */
async function firstHour(log: Log, id: string, tasks: MemoryBytesStore) {
  log.to(T0 + HOUR + BEAT)
  await until('the beat', () => log.beats(bob).length === 1)
  const { done, astray } = await collectEvery(log.desk(alice), id, { tasks })
  assert.deepEqual([done.length, astray], [1, []])
  return present(done[0])
}

test('a model is asked with the key of whoever runs the task, and its owner gets the answer and a receipt, without the key', { timeout: 60_000 }, async t => {
  const log = openLog(t), tasks = new MemoryBytesStore(), sandbox = here(), { got, outside } = site(answering)
  const id = await ask(log, tasks, { module: asker(1), input: lineOf('POST', `${SITE}/v1`, PROMPT), ...model() })
  assert.deepEqual(present(log.tasks[id]).task.fetch, ['model'], 'the log has the name, and no address')
  serving(t, log, bob, { sandbox, outside })
  log.to(T0 + MINUTE)
  await until('it is run with the answer', () => sandbox.runs === 2)
  const slot = await firstHour(log, id, tasks), sent = present(got[0])
  assert.deepEqual([got.length, sent.url, sent.init.method, new Headers(sent.init.headers).get('authorization'), new TextDecoder().decode(sent.init.body as Uint8Array)], [1, `${SITE}/v1`, 'POST', `Bearer ${KEY}`, PROMPT])

  const said = await printed(slot), [head, body] = said.split('\n'), { receipt, body: bytes } = present(slot.asked[0])
  assert.deepEqual(JSON.parse(present(head)), { status: 200, url: `${SITE}/v1`, headers: [['content-type', 'application/json']] })
  assert.match(present(body), /you came with Bearer \[key\]/u)
  assert.equal(new TextDecoder().decode(present(bytes)), body)
  assert.deepEqual([slot.asked.length, receipt.name, receipt.method, receipt.url, receipt.atMs], [1, 'model', 'POST', `${SITE}/v1`, T0 + MINUTE])
  assert.deepEqual(modelSaid(bytes), { model: 'small-1', tokensIn: 7, tokensOut: 5 })
  const all = [JSON.stringify(slot), ...slot.output.nodes.map(({ base64 }) => Buffer.from(base64, 'base64').toString('latin1')), ...[...log.contents.values()].map(content => Buffer.from(content).toString('latin1'))].join('\n')
  assert.ok(!all.includes(KEY), 'the key is nowhere in what bob gave away')
  assert.deepEqual(log.problems, [])
})

test('what was paid for is not sent again after a crash, and what only reads is', { timeout: 60_000 }, async t => {
  const log = openLog(t), tasks = new MemoryBytesStore(), journal = new MemoryBytesStore()
  let answers: Parameters<typeof site>[0] = silent
  const { got, outside } = site(sent => answers(sent)), paid = await ask(log, tasks, { module: asker(1), input: lineOf('POST', `${SITE}/v1`, PROMPT), ...model() })
  const read = await ask(log, tasks, { module: asker(1), input: lineOf('GET', `${SITE}/price`), ...model({ method: 'GET', url: `${SITE}/*`, key: false }) })
  const methods = () => got.map(({ init }) => init.method).sort(), slots = new RunSlots(2), end = serving(t, log, bob, { journal, outside, slots })
  log.to(T0 + MINUTE)
  await until('both are asked', () => got.length === 2)
  await end()
  answers = answering
  serving(t, log, bob, { journal, outside, slots: new RunSlots(2) })
  await until('the one that reads is asked again', () => got.length === 3)
  await quiet()
  const first = await firstHour(log, paid, tasks), second = present((await collectEvery(log.desk(alice), read, { tasks })).done[0])
  assert.deepEqual(methods(), ['GET', 'GET', 'POST'])
  assert.match(await printed(first), /"error":"uncertain"/u)
  assert.match(await printed(second), /"status":200/u)
})

test('a run that fails after its answer came goes on with that answer', { timeout: 60_000 }, async t => {
  let runs = 0
  const log = openLog(t), tasks = new MemoryBytesStore(), sandbox = here(() => { if (++runs === 2) throw new Error('no memory left') }), { got, outside } = site(answering)
  const id = await ask(log, tasks, { module: asker(1), input: lineOf('POST', `${SITE}/v1`, PROMPT), ...model() })
  serving(t, log, bob, { sandbox, outside })
  log.to(T0 + MINUTE)
  await until('it is run again', () => sandbox.runs === 3)
  assert.match(await printed(await firstHour(log, id, tasks)), /"status":200/u)
  assert.equal(got.length, 1)
})

test('a request goes out as often as the task and the device allow, and to no address that the task doesn’t name', { timeout: 60_000 }, async t => {
  for (const [url, most, perDay, sent, why] of [[`${SITE}/v1`, 1, 100, 1, /a run may ask this 1 times/u], [`${SITE}/v1`, 2, 1, 1, /no more today/u], [`${SITE}/v1/other`, 2, 100, 0, /doesn't name/u]] as const) {
    await t.test(`${url} ${most} ${perDay}`, async t2 => {
      const log = openLog(t2), tasks = new MemoryBytesStore(), { got, outside } = site(answering, { perDay }), id = await ask(log, tasks, { module: asker(2), input: lineOf('POST', url, PROMPT), ...model({ most }) })
      serving(t2, log, bob, { outside })
      log.to(T0 + MINUTE)
      await until('what may be asked is', () => got.length === sent)
      await quiet()
      const slot = await firstHour(log, id, tasks)
      assert.equal(got.length, sent)
      assert.match(await printed(slot), why)
      assert.equal(slot.asked.length, 2, 'what was refused has a receipt too')
    })
  }
})

test('a task is not run where its requests aren’t allowed, and nothing is asked in their place', { timeout: 60_000 }, async t => {
  for (const [more, why] of [[{ for: ['carol'] }, /may not have https:\/\/model\.example asked/u], [{ key: undefined }, /this device has none/u]] as const) {
    await t.test(String(why), async t2 => {
      const log = openLog(t2), { got, outside: { sites, fetchFn } } = site(answering), sandbox = here(), { key: _, ...plain } = present(sites[SITE])
      await ask(log, new MemoryBytesStore(), { module: asker(1), input: lineOf('POST', `${SITE}/v1`, PROMPT), ...model() })
      serving(t2, log, bob, { sandbox, outside: { fetchFn, sites: { [SITE]: 'for' in more ? { ...present(sites[SITE]), ...more } : plain } } })
      log.to(T0 + MINUTE)
      await until('bob is told why', () => log.problems.some(problem => why.test(problem)))
      assert.deepEqual([sandbox.runs, got.length], [0, 0])
    })
  }
})

test('a site is named whole, and no key is said where it is wrong', () => {
  const good = { for: ['alice'], perDay: 1 }, names = (url: string, more: object = {}) => ({ model: { method: 'POST', url, most: 1, key: false, ...more } })
  for (const url of ['https://a.example/v1', 'https://a.example/v1?q=*', 'http://127.0.0.1:11434/api/chat']) assert.equal(readTaskRequests(names(url)).model?.url, url)
  for (const bad of [names('http://a.example/'), names('https://me:word@a.example/'), names('https://a.example/#x'), names('ftp://a.example/'), names('https://a.example/', { most: 0 }), names('https://a.example/', { most: 257 }),
    names('https://a.example/', { method: 'TRACE' }), {}, { 'A name': names('https://a.example/').model }]) assert.throws(() => readTaskRequests(bad), TaskRequestError, JSON.stringify(bad))
  checkOutside({ sites: { [SITE]: good, 'http://localhost:11434': good } })
  const wrong: TaskOutside['sites'][] = [{ 'http://a.example': good }, { [`${SITE}/v1`]: good }, { [SITE]: { ...good, for: [] } }, { [SITE]: { ...good, perDay: 0 } }, { [SITE]: { ...good, key: { header: 'x-api-key', value: `${KEY}\n` } } }, { [SITE]: { ...good, key: { header: 'x-api-key', value: 'short' } } }]
  for (const sites of wrong) {
    assert.throws(() => { checkOutside({ sites }) }, (error: unknown) => error instanceof TypeError && !error.message.includes(KEY) && !error.message.includes('short'))
  }
})

test('the curl of this package asks a model in a task', { timeout: 120_000 }, async () => {
  const url = `${SITE}/v1`, fuel = 10_000_000_000, args = ['chronolog-tools', 'curl', '-s', url, '-H', 'content-type: application/json', '--data-binary', '@-']
  const { work } = await workOf(present(readStarterPackageBytes('chronolog-tools')), args, new TextEncoder().encode(PROMPT), { maxFuel: fuel }), allowed = withRequests(work, model().outside)
  const slot = { n: 0, due: T0, rows: [], values: [], carry: null }, first = await runWork(await slotWork(allowed, { ...slot, asked: [] }), { maxFuel: fuel })
  assert.ok('output' in first, JSON.stringify(first))
  const { asks } = first.output as unknown as { asks: AskedRequest }
  assert.deepEqual([asks.method, asks.url, asks.body?.bytes], ['POST', url, PROMPT.length])
  const answer = await receiptOf({ name: 'model', method: asks.method, url: asks.url, request: asks.digest }, T0, { status: 200, headers: [], body: new TextEncoder().encode('{"text":"hi"}') })
  const second = await runWork(await slotWork(allowed, { ...slot, asked: [answer] }), { maxFuel: fuel })
  assert.ok('output' in second, JSON.stringify(second))
  // The answer came with the work, so an output that names it doesn't bring it: this one is short and stands in the output itself
  assert.equal(new TextDecoder().decode(present(await printedBy(second)).stdout), '{"text":"hi"}')
})

// --- Asking ---------------------------------------------------------------------------------------------

test('whoever asks is told who will read it, and without their yes nothing is sealed, stored or kept', async t => {
  const log = openLog(t), tasks = new MemoryBytesStore()
  let told = ''
  await assert.rejects(ask(log, tasks, { standby: ['carol'], confirm: readers => { told = readers.join('\n'); return false } }), { code: 'RUN_NOT_CONFIRMED' })
  assert.match(told, new RegExp(`bob \\(${bob.id}\\), carol \\(${carol.id}\\) will read the program`, 'u'))
  assert.match(told, /could also run it at other times/u)
  assert.match(told, /goes through no relay/u)
  assert.doesNotMatch(told, /may send/u)
  await assert.rejects(ask(log, tasks, { standby: ['carol'], ...model(), confirm: readers => { told = readers.join('\n'); return false } }), { code: 'RUN_NOT_CONFIRMED' })
  for (const line of [/may send POST https:\/\/model\.example\/v1 up to 1 times, with the key that whoever runs it keeps/u, /Whoever runs model\.example reads what the program sends/u, /is the word of whoever ran it/u, /asks anew/u, /sees the names "model"/u]) assert.match(told, line)
  assert.deepEqual([log.contents.size, log.entries.length], [0, 0])
})

test('what can’t be asked for is refused, and nothing is sent', async t => {
  const log = openLog(t), tasks = new MemoryBytesStore(), refused = async (code: string, more: NonNullable<Parameters<typeof ask>[2]>) => {
    await assert.rejects(ask(log, tasks, more), (error: unknown) => error instanceof RunOnError && error.code === code, code)
  }
  await refused('RUN_EXECUTOR_UNKNOWN', { on: 'dave' })
  await refused('RUN_EXECUTOR_SELF', { standby: ['alice'] })
  await refused('TASK_SEATS_INVALID', { standby: ['bob'] })
  await refused('TASK_SEATS_INVALID', { standby: ['carol', 'carol', 'carol', 'carol'] })
  await refused('TASK_TIME_INVALID', { everyMs: MINUTE - 1 })
  await refused('TASK_TIME_INVALID', { when: { row: { log: OTHER, domain: '/', path: ['x'] }, atMost: 0, perMs: HOUR } })
  await refused('TASK_TIME_INVALID', { forMs: 400 * 24 * HOUR })
  await refused('TASK_TIME_INVALID', { standby: ['carol'], graceMs: HOUR - 1 })
  await refused('RUN_FUEL_OVER', { maxFuel: MAX_FUEL + 1 })
  await refused('TASK_REQUESTS_INVALID', model({ url: 'http://model.example/' }))
  assert.deepEqual([log.contents.size, log.entries.length], [0, 0])
})

test('a task that the log refuses leaves no key behind', async t => {
  const log = openLog(t), tasks = new MemoryBytesStore(), desk = log.desk(alice), kept: string[] = []
  const journal = { get: (key: string) => tasks.get(key), put: (key: string, bytes: Uint8Array) => { kept.push(key); return tasks.put(key, bytes) }, delete: (key: string) => tasks.delete(key) }
  await assert.rejects(askEvery(builders(log), { ...desk, enter: () => Promise.reject(new RunEntryRefused('begin', 'too_many')) }, { module: SHOUT, args: ['shout'], input: new Uint8Array(0) },
    { on: 'bob', when: { everyMs: HOUR }, tasks: journal, confirm: () => true }), { code: 'TASK_REFUSED' })
  assert.equal(kept.length, 1)
  assert.equal(await tasks.get(present(kept[0])), null)
})

test('the command refuses what it can’t do in place of leaving it out', async () => {
  await assert.rejects(runCli(['every', '1h', 'x.wasm', '--on', 'bob', '--may-pay', 'shop']), /TASK_ACTS_UNAVAILABLE/u)
  await assert.rejects(runCli(['every', '1h', 'x.wasm']), /RUN_ON_REQUIRED/u)
  await assert.rejects(runCli(['every', 'change', 'x.wasm', '--on', 'bob']), /--row says which row/u)
  await assert.rejects(runCli(['every', '1h', 'x.wasm', '--on', 'bob', '--row', '["a"]']), /--row says which row/u)
  await assert.rejects(runCli(['every', 'change', 'x.wasm', '--on', 'bob', '--row', 'topic/prices']), /--row must be a path/u)
  await assert.rejects(runCli(['every', 'change', 'x.wasm', '--on', 'bob', '--row', '["a"]', '--limit', '0/1d']), /--limit must be/u)
  await assert.rejects(runCli(['every', '1h', 'x.wasm', '--on', 'bob', '--ask', 'model=https://a.example/']), /--ask must be like/u)
  await assert.rejects(runCli(['every', '1h', 'x.wasm', '--on', 'bob', '--with-key', 'model']), /belong to --ask/u)
  await assert.rejects(runCli(['every', '1h', 'x.wasm', '--on', 'bob', '--ask', 'model=POST https://a.example/', '--with-key', 'other']), /no --ask is named/u)
  await assert.rejects(runCli(['every', 'sometimes', 'x.wasm', '--on', 'bob']), /RUN_CLI_INVALID/u)
  await assert.rejects(runCli(['every', '1h', 'x.wasm', '--on', 'bob'], { openSession: () => ({ app: {} as never }) }), /TASK_PROGRAM_MISSING/u)
})
