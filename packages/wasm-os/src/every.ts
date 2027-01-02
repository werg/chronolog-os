// SPDX-License-Identifier: MIT
//! Has members run a program again and again while this device is away (docs/STANDING_TASKS.md).
//!
//!   const id = await askEvery(builders, desk, program, { on: 'bob', standby: ['carol'], when: { everyMs }, tasks, confirm })
//!   const { done } = await collectEvery(desk, id, { tasks })
//!   await endEvery(desk, id)
//!
//! As with `run-on.ts` nothing takes another way by itself: what can't be sealed to every seat isn't sent, and nobody runs it but those who were named and shown.

import { MAX_TASK_MS, MAX_TASK_STANDBYS, MIN_TASK_EVERY_MS, MIN_TASK_GRACE_MS, sealTaskWork, standingTask, taskId, type StandingTask, type TaskRow } from '@chronolog/derivations/standing'
import { base64ToBytes, bytesToBase64 } from './base64.ts'
import { RunEntryRefused, type BuildersDesk, type BuildersState, type ExecutorOffer } from './builders-desk.ts'
import type { RunJournal } from './executor.ts'
import { canonicalJson } from './internal/util.ts'
import { LEAF_COMMAND_FUEL } from './program-limits.ts'
import { readRunRecord, runIdOf } from './run-record.ts'
import { devicesOf, FINAL_MS, pathLine, RunOnError, shownIn, type RunPath, type RunProgram } from './run-on.ts'
import { workOf } from './run-work.ts'
import { namesOf, readTaskRequests, TaskRequestError, withRequests, type TaskRequests } from './task-requests.ts'
import { slotsDone, type DoneSlot, type OpenTask, type TasksDesk, type TaskSlots } from './task-runner.ts'

export interface EveryOptions {
  /** A key id, or the account id of a member who offers to run things. */
  readonly on: string
  /** Who steps in, in this order, if those before them don't say that they did it. At most three. */
  readonly standby?: readonly string[]
  /** Again and again, the first time in a minute unless said otherwise. Or whenever a row has another value, `atMost` so many times in each `perMs`. */
  readonly when: { readonly everyMs: number, readonly firstMs?: number } | { readonly row: TaskRow, readonly atMost: number, readonly perMs: number }
  /** How long it goes on: 30 days unless said otherwise, a year at most. */
  readonly forMs?: number
  /** How long after a seat's turn that of the next one comes: a period of beats unless said otherwise, and no less where somebody stands by, since who did a slot is said after its period. */
  readonly graceMs?: number
  /** What a slot writes to /mnt/carry the next one finds in /pkg/slot/carry. */
  readonly carry?: boolean
  /** What the program may ask of the outside by /dev/http, by names that the log shows (docs/MODEL_RECEIPTS.md). Nothing unless said otherwise. */
  readonly outside?: TaskRequests
  /** For each slot. */
  readonly maxFuel?: number
  readonly maxMemoryBytes?: number
  /** Where the keys of this device's tasks are kept: `askFiles` of `run-on.ts`. Without its key nobody here can read what a task brought. */
  readonly tasks: RunJournal
  /** Shown who will be able to read what, before anything is sealed or sent. Only `true` goes on. */
  readonly confirm: (readers: readonly string[]) => boolean | Promise<boolean>
  /** How this session reaches the service, where it goes through a relay. */
  readonly path?: RunPath
  readonly signal?: AbortSignal
}

interface KeptTask { readonly v: 1, readonly logId: string, readonly task: StandingTask, readonly key: string }
const KEPT = 'chronolog-task-'

const FIRST_MS = 60_000, FOR_MS = 30 * 24 * 3_600_000

/** Asks the named members to run a program again and again, and gives the task's id once the log took it. Throws `RunOnError` where it isn't sent. */
export async function askEvery(builders: BuildersDesk, desk: TasksDesk, { module, args, input }: RunProgram, options: EveryOptions): Promise<string> {
  const { on, standby = [], when, forMs = FOR_MS, carry = false, tasks, confirm } = options
  if ('everyMs' in when && !(when.everyMs >= MIN_TASK_EVERY_MS)) throw new RunOnError('TASK_TIME_INVALID', 'it can be run once a minute at most')
  if ('row' in when && !(when.atMost >= 1 && when.perMs >= 1)) throw new RunOnError('TASK_TIME_INVALID', 'say how often it can be run at most')
  if (!(forMs > 0 && forMs <= MAX_TASK_MS)) throw new RunOnError('TASK_TIME_INVALID', 'it can go on for a year at most')
  const outside = options.outside === undefined ? null : requestsNamed(options.outside)
  if (standby.length > MAX_TASK_STANDBYS) throw new RunOnError('TASK_SEATS_INVALID', `at most ${MAX_TASK_STANDBYS} can stand by`)
  const signal = options.signal ?? new AbortController().signal, state = await finalOf(builders, builders.topic, signal), seats = [on, ...standby].map(name => seatNamed(builders, state, name)), ids = seats.map(([id]) => id)
  if (new Set(ids).size !== ids.length) throw new RunOnError('TASK_SEATS_INVALID', 'each seat has to be another device')
  const offered = Math.min(...seats.map(([, { maxFuel }]) => maxFuel)), maxFuel = options.maxFuel ?? Math.min(LEAF_COMMAND_FUEL, offered)
  if (maxFuel > offered) throw new RunOnError('RUN_FUEL_OVER', `one of them runs at most ${offered} units of fuel`)
  const { beatMs } = await finalOf(desk, 'tasks', signal), graceMs = options.graceMs ?? Math.max(MIN_TASK_GRACE_MS, beatMs)
  if (!(graceMs >= (standby.length === 0 ? MIN_TASK_GRACE_MS : beatMs))) throw new RunOnError('TASK_TIME_INVALID', `who stands by can step in after ${beatMs / 60_000} minutes at the earliest`)

  if (await confirm(readersOf(builders, ids, when, beatMs, outside, options.path)) !== true) throw new RunOnError('RUN_NOT_CONFIRMED', 'nothing was sent')

  const now = Date.now(), [executor, ...others] = ids
  const made = await workOf(module, args, input, { maxFuel, ...(options.maxMemoryBytes === undefined ? {} : { maxMemoryBytes: options.maxMemoryBytes }) })
  const work = outside === null ? made.work : withRequests(made.work, outside)
  const sealed = await sealTaskWork(work, runIdOf(readRunRecord(work.record)), {
    maxFuel, runs: { mode: 'trusted', executor: executor!, standby: others }, when: 'row' in when ? { row: when.row, atMost: when.atMost, per: when.perMs } : { every: when.everyMs, first: when.firstMs ?? now + FIRST_MS }, reads: [], fetch: outside === null ? [] : namesOf(outside), carry,
    untilMs: now + forMs, graceMs, act: null,
  }, seats.map(([, { key }]) => base64ToBytes(key)))
  const ref = await desk.store(sealed.box), task = standingTask(sealed.draft, ref), id = taskId(task)
  const kept: KeptTask = { v: 1, logId: desk.logId, task, key: bytesToBase64(sealed.key) }
  // On disk before it is asked: without the key nobody here can read what comes back
  await tasks.put(KEPT + id, new TextEncoder().encode(JSON.stringify(kept)), { durability: 'strict' })
  try { await desk.enter(`task.begin.${id}`, { begin: { task } }, [ref]) } catch (error) {
    if (!(error instanceof RunEntryRefused)) throw error
    await forgetEvery(tasks, id)
    throw new RunOnError('TASK_REFUSED', `the log doesn't take the task: ${error.code}`, { over: true, cause: error })
  }
  return id
}

/** Erases the key of a task: after this nobody can read its outputs with this device's help. */
export const forgetEvery = async (tasks: RunJournal, id: string): Promise<void> => { await tasks.delete?.(KEPT + id) }

/** No slot is due after this. The program refuses it from anybody but the task's owner. */
export async function endEvery(desk: TasksDesk, id: string): Promise<void> {
  await openTask(desk, id)
  try { await desk.enter(`task.end.${id}`, { end: { task: id } }, []) } catch (error) {
    if (!(error instanceof RunEntryRefused)) throw error
    throw new RunOnError('TASK_REFUSED', `the log doesn't end the task: ${error.code}`, { cause: error })
  }
}

export interface CollectedTask extends Pick<TaskSlots, 'astray'> {
  readonly task: StandingTask
  readonly endedMs: number | null
  /** The slots that were done, once each: where several seats did one, that of the first of them in their order. */
  readonly done: readonly DoneSlot[]
}

/** What a task of this device has brought so far, as far as it is final. */
export async function collectEvery(desk: TasksDesk, id: string, { tasks }: Pick<EveryOptions, 'tasks'>): Promise<CollectedTask> {
  const bytes = /^[0-9a-f]{64}$/u.test(id) ? await tasks.get(KEPT + id) : null
  if (bytes === null) throw new RunOnError('TASK_NOT_KEPT', `this device has no key of a task ${id}`)
  const kept = JSON.parse(new TextDecoder().decode(bytes)) as KeptTask
  if (kept.logId !== desk.logId) throw new RunOnError('RUN_OTHER_LOG', `the task was made in the log ${kept.logId}`)
  const { endedMs } = await openTask(desk, id), { done, astray } = await slotsDone(desk, id, base64ToBytes(kept.key))
  // They come slot by slot, each in the order of the seats
  return { task: kept.task, endedMs, done: done.filter(({ n }, i) => done[i - 1]?.n !== n), astray }
}

async function openTask(desk: TasksDesk, id: string): Promise<OpenTask> {
  const state = await desk.state(), open = state?.tasks[id]
  if (open === undefined) throw new RunOnError('TASK_UNKNOWN', 'the log has no such task, or it isn\'t final yet')
  return open
}

// --- Who it is for -----------------------------------------------------------------------------------

async function finalOf<T>(desk: { passes(signal: AbortSignal): AsyncGenerator<void>, state(): Promise<T | null> }, topic: string, signal: AbortSignal): Promise<T> {
  const until = Date.now() + FINAL_MS
  for await (const _ of desk.passes(signal)) {
    const state = await desk.state()
    if (state !== null) return state
    if (Date.now() > until) break
  }
  throw new RunOnError('RUN_LOG_NOT_FINAL', `nothing of "${topic}" is final here, so nobody can be asked. Does this log have that topic?`)
}

function requestsNamed(outside: TaskRequests): TaskRequests {
  try { return readTaskRequests(outside) } catch (error) {
    if (!(error instanceof TaskRequestError)) throw error
    throw new RunOnError('TASK_REQUESTS_INVALID', error.message, { cause: error })
  }
}

/** Who is meant, by the rules of `askRun`. */
function seatNamed({ app }: BuildersDesk, state: BuildersState, on: string): readonly [string, ExecutorOffer] {
  const [id, ...more] = devicesOf(app, on).filter(each => Object.hasOwn(state.executors, each)), offer = id === undefined ? undefined : state.executors[id]
  if (id === undefined || offer === undefined) throw new RunOnError('RUN_EXECUTOR_UNKNOWN', `${on} doesn't offer to run anything in this log`)
  if (more.length > 0) throw new RunOnError('RUN_EXECUTOR_AMBIGUOUS', `several devices of ${on} run things. Name one by its key id: ${[id, ...more].join(', ')}`)
  if (Object.hasOwn(state.distrusted, id)) throw new RunOnError('RUN_EXECUTOR_DISTRUSTED', `${on} was found to have claimed a wrong result`)
  if (id === app.id) throw new RunOnError('RUN_EXECUTOR_SELF', 'that is this device, which would have to stay on. Name another one')
  return [id, offer]
}

/** Who will be able to read what, in lines for a person. */
function readersOf({ app, visibility }: BuildersDesk, ids: readonly string[], when: EveryOptions['when'], beatMs: number, outside: TaskRequests | null, path: RunPath | undefined): string[] {
  const named = shownIn(app), [executor, ...standby] = ids
  return [
    `${ids.map(named).join(', ')} will read the program, its arguments and its input now, and every output. They could show them to others.`,
    'Each of them could also run it at other times, and for as long as they like.',
    standby.length === 0 ? `If ${named(executor!)} doesn't do it, nobody does.`
      : `${named(executor!)} runs it. If they don't say that they did, the next one steps in: ${standby.map(named).join(', then ')}.`,
    'Nobody else checks what they say came out.',
    ...(outside === null ? [] : [
      ...Object.entries(outside).map(([name, { method, url, most, key }]) => `"${name}": a run may send ${method} ${url} up to ${most} times${key ? `, with the key that whoever runs it keeps for ${new URL(url).host}, who pays for it` : ''}.`),
      `Whoever runs ${[...new Set(Object.values(outside).map(({ url }) => new URL(url).host))].join(', ')} reads what the program sends there, which can be all that it was given, and may keep it. They see the address of ${standby.length === 0 ? named(executor!) : 'whoever runs it'}, and not yours.`,
      'That an answer came from there is the word of whoever ran it. Who doesn\'t allow these requests doesn\'t run it. No other address is asked in the place of one that fails.',
      ...(standby.length === 0 ? [] : ['Who steps in asks anew, also where the one before them asked already and didn\'t say so.']),
      `${visibility === 'public' ? 'Everybody' : 'Every reader of this log'} sees the names ${namesOf(outside).map(name => `"${name}"`).join(', ')}, and not the addresses.`,
    ]),
    `${visibility === 'public' ? 'Everybody' : 'Every reader of this log'} sees that you asked them, that it is run ${'row' in when ? `when the row ${canonicalJson(when.row.path)} of ${when.row.domain} changes` : `every ${when.everyMs / 1000} seconds`}, and when each of them did something, in periods of ${beatMs / 60_000} minutes. They don't see of which task an output is.`,
    pathLine(path),
  ]
}
