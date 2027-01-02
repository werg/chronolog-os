// SPDX-License-Identifier: MIT
//! Runs the standing tasks in which this device has a seat, and says in one beat for each period what came of them
//! (Chronolog's docs/PRIVATE_COMPUTE_PHASE2-4.md §4; docs/STANDING_TASKS.md here).
//!
//!   const desk = tasksDesk(buildersDesk(app), tasksProgram(app))
//!   await runTasks(desk, { secretKeys, journal, signal })      // until `signal`
//!   const { done } = await slotsDone(desk, id, key)            // what its owner gets of it
//!
//! When a slot is run, when a beat goes out and when to look again is `task-step.ts`, which a model checks. This file looks at
//! the log and the disk, carries out what is said there, and looks again. A run is one like any other: a work in the sandbox,
//! its output sealed as that of a request. **One process to a journal:** two of them could say two things.

import { setTimeout as sleep } from 'node:timers/promises'
import {
  MAX_RUN_CONTENT_BYTES, openOutput, RunFormatError, runSalt, saidOf, sealOutput, unitsOf, type RunNode, type RunOutput, type RunRefusal, type RunWork,
} from '@chronolog/derivations/runs'
import { preloadStateTree, signHostRequest } from '@chronolog/peer-session'
import { bytesToHex, encodeCanonicalCbor, equalBytes, hexToBytes, sha256Sync, type CborValue } from '@chronolog/peer-session/canonical'
import { ContentAddressedStore, MemoryBytesStore, parseCasRef, putBlobDag, putPackageDag, readBlobDag, type JsonValue } from '@chronolog/peer-session/kernel'
import {
  freshOf, leafOf, MAX_SLOT_RECEIPTS, MAX_TASK_MS, noAct, openTaskWork, openTaskWorkWith, readTask, recordOf, seatsOf, TASK_FORMAT, TaskFormatError, taskSlotKey, taskWorkKey,
  u64be, type SlotInput, type SlotRow, type StandingTask, type TaskRow,
} from '@chronolog/derivations/standing'
import { base64ToBytes, bytesToBase64 } from './base64.ts'
import { batchTopic, hashOfRef, type BatchApp } from './batch-topic.ts'
import { RunEntryRefused, type BuildersDesk } from './builders-desk.ts'
import { RunSlots, type RunJournal } from './executor.ts'
import { canonicalJson, concatBytes } from './internal/util.ts'
import { answerOf, NOTHING_ASKED, putReceipts, receiptOf, receiptsIn, refOf, withReceipts, type Answered, type Asked, type AskedList } from './outside-receipt.ts'
import { LEAF_COMMAND_FUEL } from './program-limits.ts'
import { devicesOf } from './run-on.ts'
import { outputRootOf, putBundleContent, readRunRecord, resultOfRun, runIdOf, type RunBundle } from './run-record.ts'
import { runSandbox, type RunSandbox } from './run-sandbox.ts'
import { workOfRecord } from './run-work.ts'
import type { AskedRequest, OsSubmission, Session } from './shapes.ts'
import { askOutside, checkOutside, MAX_ANSWERS_BYTES, namedRequest, notAllowed, requestsOf, type TaskOutside, type TaskRequests } from './task-requests.ts'
import { askDoes, asksFinal, beatDoes, endOf, goesOnUntil, keeps, knownAt, noticedAt, periodOf, restAfter, rowDoes, slotDoes, sooner, stepsInAt, TASK_TRIES, wakeAt } from './task-step.ts'
import type { HeaderList } from './vault.ts'

// --- The log's side ----------------------------------------------------------------------------------

export interface OpenTask {
  readonly task: StandingTask
  readonly owner: string
  /** The date of its `begin`. */
  readonly beganMs: number
  /** The date of its `end`; null while it runs. */
  readonly endedMs: number | null
  /** Of a task that goes by a row: how many slots it has had so far, and the hash of the value that the log goes by (`RowNow.value`), null before the first. */
  readonly row: { readonly slots: number, readonly seenMs: number, readonly value: string | null } | null
}
/** When a slot is due, and from when turns and beats count it: later for a slot of a row, which the log has to be shown first. */
export interface TaskSlot { readonly dueMs: number, readonly fromMs: number }
/** A row in the newest state that its log signed: `value` is its hash as the program makes it, of its absence too, and `shown` is what an entry shows. */
export interface RowNow { readonly value: string, readonly shown: NonNullable<OsSubmission['shown']> }
/** What the log has about standing tasks. */
export interface TasksState {
  /** Up to when it is final. */
  readonly atMs: number
  /** How long a period of beats is, for all seats. */
  readonly beatMs: number
  /** By their ids. */
  readonly tasks: Readonly<Record<string, OpenTask>>
}
export type TaskMessage =
  | { readonly begin: { readonly task: StandingTask } }
  /** The program's entry has count and root of the leaves, which whoever writes it works out from them. */
  | { readonly beat: { readonly period: number, readonly leaves: readonly Uint8Array[], readonly file: string } }
  | { readonly end: { readonly task: string } }
  | { readonly change: { readonly task: string, readonly shown: RowNow['shown'] } }

/** How the log's program `tasks` is spoken to (§4.7): all that the rest of this file knows of it. */
export interface TasksProgram {
  /** All that is final, or null while nothing is. */
  state(): Promise<TasksState | null>
  /** The reference of the file of a seat's beat, as far as that is final; null where there is none, or no more: the last 256 periods are kept. */
  beat(seat: string, period: number): Promise<string | null>
  /** Slot `n` of a task that goes by a row, as far as it is final. */
  slot(task: string, n: number): Promise<TaskSlot | null>
  /** The row that a task goes by. Null while its log has signed no state that can be shown here. */
  row(row: TaskRow): Promise<RowNow | null>
  /** Whether this device has the log with that id open, so that it can show its rows. */
  sees(log: string): boolean
  /** Asks those who vote to make the log final up to `atMs`. */
  close(atMs: number): Promise<void>
  /** Enters a message, which declares `contents`. The same id again is the same entry. Throws `RunEntryRefused`. */
  enter(operationId: string, message: TaskMessage, contents: readonly string[]): Promise<void>
  /**
   * The rows in the last state of each domain that is final with a time up to `dueMs`, shown as docs/SHOWN.md has it; null while that isn't known yet.
   * Without it no task that reads rows can be run or asked for.
   */
  rows?(reads: readonly TaskRow[], dueMs: number): Promise<readonly TaskRowRead[] | null>
}
/** `value` is null where the state has no such row. */
export interface TaskRowRead { readonly root: string, readonly value: Uint8Array | null }

export interface TasksDesk extends TasksProgram, Pick<BuildersDesk, 'content' | 'store' | 'passes' | 'report'> {
  readonly id: string
  readonly logId: string
  /** The key ids of an account of the log, or of the device with this id. */
  devices(name: string): readonly string[]
}
/** The contents, the news and the member are those of the log on which runs are asked for. */
export const tasksDesk = ({ app, content, store, passes, report }: BuildersDesk, program: TasksProgram): TasksDesk => ({
  id: app.id, logId: app.logId, content, store, passes, report, devices: name => devicesOf(app, name),
  state: () => program.state(), beat: (seat, period) => program.beat(seat, period), slot: (task, n) => program.slot(task, n), row: row => program.row(row), sees: log => program.sees(log), close: atMs => program.close(atMs), enter: (id, message, contents) => program.enter(id, message, contents),
  ...(program.rows === undefined ? {} : { rows: (reads: readonly TaskRow[], dueMs: number) => program.rows!(reads, dueMs) }),
})

export interface TasksSetup {
  /** The topic of the program: `tasks` unless said otherwise. */
  readonly topic?: string
  /** Sessions of other logs whose rows tasks go by. */
  readonly logs?: readonly RowsApp[]
  /** What tasks that this device runs may ask of the outside (docs/MODEL_RECEIPTS.md). Without it those that ask anything are left alone. */
  readonly outside?: TaskOutside
}
type RowsApp = Pick<Session, 'logId' | 'show'>
export type TasksApp = BatchApp & RowsApp & Pick<Session, 'session'>

/** The program `tasks` of Chronolog (rust/private/tasks-program), as a batch program at `topic`. */
export function tasksProgram(app: TasksApp, { topic = 'tasks', logs = [] }: TasksSetup = {}): TasksProgram {
  const program = batchTopic(app, topic, 'tasks')
  const row = async (table: string, ...keys: Uint8Array[]) => (await program.row(table, ...keys))?.value as readonly CborValue[] | Uint8Array | undefined ?? null
  /** These stay as they are, as long as the log has the task. */
  const slots = new Map<string, TaskSlot>()
  const records = new Map<string, StandingTask>()
  async function recordOfTask(id: string): Promise<StandingTask | null> {
    const known = records.get(id)
    if (known !== undefined) return known
    const pieces: Uint8Array[] = []
    for (let i = 0; i < RECORD_PIECES; i++) {
      const piece = await row('record', hexToBytes(id), Uint8Array.of(i))
      if (!(piece instanceof Uint8Array)) break
      pieces.push(piece)
    }
    if (pieces.length === 0) return null
    const task = readTask({ format: TASK_FORMAT, ...JSON.parse(new TextDecoder().decode(concatBytes(pieces))) as object })
    records.set(id, task)
    return task
  }
  const entryOf = async (message: TaskMessage): Promise<readonly [string, ...CborValue[]]> => {
    if ('begin' in message) {
      const { format: _, ...task } = message.begin.task
      return ['begin', utf8(canonicalJson(task))]
    }
    if ('end' in message) return ['end', hexToBytes(message.end.task)]
    if ('change' in message) return ['change', hexToBytes(message.change.task)]
    const { period, leaves, file } = message.beat
    return ['beat', BigInt(period), BigInt(leaves.length), await rootOf(leaves), hashOfRef(file)]
  }
  return {
    async state() {
      const all = await program.ids(), config = await program.config() as readonly CborValue[] | null
      if (all === null || config === null) return null
      const tasks: Record<string, OpenTask> = {}
      for (const key of all.ids) {
        const id = bytesToHex(key), [kept, task] = [await row('task', key), await recordOfTask(id)]
        // It was cleared in the meantime
        if (kept === null || kept instanceof Uint8Array || task === null) continue
        const ended = kept[7] as bigint | null, value = kept[13] as Uint8Array | null
        tasks[id] = { task, owner: bytesToHex(kept[0] as Uint8Array), beganMs: Number(kept[6]), endedMs: ended === null ? null : Number(ended), row: 'row' in task.when ? { slots: Number(kept[9]), seenMs: Number(kept[12]), value: value === null ? null : bytesToHex(value) } : null }
      }
      for (const id of records.keys()) if (tasks[id] === undefined) records.delete(id)
      for (const at of slots.keys()) if (tasks[at.slice(0, 64)] === undefined) slots.delete(at)
      return { atMs: all.atMs, beatMs: Number(config[0]), tasks }
    },
    async beat(seat, period) {
      const kept = await row('beats', hexToBytes(seat), Uint8Array.of(period % KEPT_BEATS))
      return kept === null || kept instanceof Uint8Array || Number(kept[0]) !== period ? null : kept[3] as string
    },
    async slot(task, n) {
      const at = `${task}/${n}`, known = slots.get(at)
      if (known !== undefined) return known
      const kept = await row('slot', hexToBytes(task), u64be(n))
      if (kept === null || kept instanceof Uint8Array) return null
      const slot = { dueMs: Number(kept[0]), fromMs: Number(kept[1]) }
      slots.set(at, slot)
      return slot
    },
    async row({ log, domain, path }) {
      const here = log === app.logId, from = here ? app : logs.find(({ logId }) => logId === log)
      if (from === undefined) return null
      // The program reads only what says by itself of which log it is
      const shown = await from.show(domain === '/' ? domain : domain.slice(1), [{ path, taker: null }], here ? { self: true } : {}), part = shown?.rows[0]
      if (shown === null || part === undefined || !(part.proof instanceof Uint8Array)) return null
      return { value: await valueAt(part.root, path, part.proof), shown }
    },
    sees: log => log === app.logId || logs.some(({ logId }) => logId === log),
    async close(atMs) {
      const { session } = app, { host, identity, logId } = session, domain = session.domainOf(topic)
      // Those who are linked with this device hear of it, and it votes itself if it may
      session.heardAsk(domain, atMs, identity.id)
      if (host === null || !session.online) return
      const { nowMs } = await host.info()
      await host.askClosing(logId, signHostRequest({ action: 'ask_closing', to: host.address, logId, body: { domain, times: [atMs] }, issuedAtMs: nowMs, signer: identity }))
    },
    enter: async (operationId, message, contents) => { await program.enter(operationId, await entryOf(message), contents, 'change' in message ? message.change.shown : undefined) },
  }
}
/** So many periods of a seat are kept in the log. */
const KEPT_BEATS = 256
/** In so many pieces the program keeps a task's record at most: 65,536 bytes, 4,096 in each. */
const RECORD_PIECES = 16

/** Chronolog's state tree. It gives it out for suites alone, under this name. */
async function stateTree() {
  const [{ Tree }] = await Promise.all([import('@chronolog/peer-session/testing'), preloadStateTree()])
  return Tree
}
/** The root of a list of hashes. */
async function rootOf(leaves: readonly Uint8Array[]): Promise<Uint8Array> {
  const tree = (await stateTree()).of(leaves)
  try { return tree.root } finally { tree.release() }
}
/** The hash by which the program tells one value of a row from another (its shown.rs): of what was found and the value, as it is handed them. */
async function valueAt(root: Uint8Array, path: TaskRow['path'], proof: Uint8Array): Promise<string> {
  // The proof is this device's own, or was checked with the signatures of its log
  const tree = (await stateTree()).open(root, proof, { maxBytes: proof.length, maxNodes: 516 * path.length + 2 })
  try {
    const at = tree.get(path)
    if (at.found === 'missing') throw new Error('TASK_ROW_NOT_SHOWN')
    const value = at.found === false ? null : at.found === 'value' ? at.value : at.found === 'record' ? at.bytes : at.count
    return bytesToHex(sha256Sync(concatBytes([encodeCanonicalCbor(at.found), encodeCanonicalCbor(typeof value === 'number' ? BigInt(Math.trunc(value)) : value)])))
  } finally { tree.release() }
}

// --- Seats and slots -----------------------------------------------------------------------------------

/** When a seat has a slot, and in which of its periods the slot's leaf goes. */
interface Turn { readonly begins: number, readonly until: number, readonly period: number }

/** The turns of the seats up to `seat`, for a slot that counts from `fromMs`. Which beat a leaf goes in the program says: that of the period in which the seat's turn comes, however late it begins. */
function turnsUpTo(task: StandingTask, { beatMs }: TasksState, seat: number, fromMs: number): readonly Turn[] {
  const seats = seatsOf(task), periods = seats.map((_, i) => periodOf(fromMs + i * task.graceMs, beatMs)), begins: number[] = []
  for (let i = 0; i < seats.length; i++) begins.push(i === 0 ? fromMs : stepsInAt(fromMs + i * task.graceMs, periods[i - 1]!, beatMs))
  return begins.slice(0, seat + 1).map((at, i) => ({ begins: at, until: goesOnUntil(at, begins[i + 1] ?? null, periods[i]!, beatMs), period: periods[i]! }))
}

/** The slots of a task so far: from the first one after its beginning to before the first one after its end, and of a row those that the log has. */
interface Slots { readonly from: number, readonly to: number, at(n: number): Promise<TaskSlot> }
function slotsOf(desk: Pick<TasksProgram, 'slot'>, id: string, { task: { when, untilMs }, beganMs, endedMs, row }: OpenTask): Slots {
  if ('row' in when) {
    return {
      from: 0, to: row?.slots ?? 0,
      async at(n) {
        const slot = await desk.slot(id, n)
        if (slot === null) throw new Error(`TASK_SLOT_MISSING:${id}/${n}`)
        return slot
      },
    }
  }
  const { first, every } = when, last = Math.min(untilMs, endedMs === null ? untilMs : endedMs - 1)
  return {
    // One that is due when the task begins is none of it
    from: beganMs < first ? 0 : Math.floor((beganMs - first) / every) + 1, to: last < first ? 0 : Math.floor((last - first) / every) + 1,
    at: n => Promise.resolve({ dueMs: first + n * every, fromMs: first + n * every }),
  }
}
/** Nothing of it is due any more, as far as the log is final. */
const isOver = ({ task: { untilMs }, endedMs }: OpenTask, { atMs }: TasksState): boolean => endedMs !== null || atMs > untilMs

/** The first number from `from` on, and below `to`, that `holds` is false for. It is true for all before that one. */
async function firstNot(from: number, to: number, holds: (n: number) => Promise<boolean>): Promise<number> {
  let low = from, high = to
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2)
    if (await holds(middle)) low = middle + 1
    else high = middle
  }
  return low
}

/** Why this device can't do its part in a task, or null. What can't be done whole is not begun. */
export function unfit(open: OpenTask, desk: Pick<TasksProgram, 'rows' | 'sees'>, maxFuel: number, outside?: TaskOutside): string | null {
  const { task, beganMs } = open
  if (task.untilMs > beganMs + MAX_TASK_MS) return 'it has no end within a year'
  if (task.maxFuel > maxFuel) return 'it takes more fuel than this device allows'
  if ('row' in task.when && !desk.sees(task.when.row.log)) return `it goes by a row of the log ${task.when.row.log}, which isn't open here`
  if (task.reads.length > 0 && desk.rows === undefined) return 'rows of other domains can\'t be read yet'
  if (task.fetch.length > 0 && outside === undefined) return 'it asks the network, and this session names no sites that tasks may ask (tasks.outside)'
  if (task.act !== null) return 'tasks that act can\'t be run yet'
  return null
}

// --- The run of a slot ----------------------------------------------------------------------------------

export interface SlotGiven extends Pick<SlotInput, 'n' | 'due'> {
  readonly rows: readonly SlotRow[]
  /** The content of each of `rows`, and of the slot before's file `carry`. */
  readonly values: readonly (Uint8Array | null)[]
  readonly carry: Uint8Array | null
  /** What it has asked of the outside so far, with what came. Null where the task may ask nothing. */
  readonly asked: readonly Asked[] | null
}

/** What `recordOf` adds to the run. */
async function inputOf({ n, due: at, rows, carry }: Pick<SlotGiven, 'n' | 'due' | 'rows' | 'carry'>, receipts: readonly string[]): Promise<SlotInput> {
  return { n, due: at, rows, receipts, carry: carry === null ? null : await refOf(carry) }
}

/**
 * The work that is run for a slot. It follows from the work of the task and the slot's input alone, so whoever checks a slot runs the same. The program finds
 *
 *   /pkg/slot/slot.json   { "n": …, "due": …, "rows": [{ "path": […], "found": true }] }
 *   /pkg/slot/carry       the file /mnt/carry of the slot before, if there is one
 *   /pkg/slot/rows/0      the content of each row that was found
 *
 * Its clock stands at `due`, and its random numbers come from the slot's record. What it asks by /dev/http gets the answers of `asked`, one after the other. At the
 * first request without one the run ends and says what it asks: it is made again with that answer added, and comes to the same point.
 */
export async function slotWork(work: RunWork, given: SlotGiven): Promise<RunWork> {
  const own = new ContentAddressedStore({ store: new MemoryBytesStore() }), slot = await inputOf(given, [])
  // The random numbers stay the same while answers come in, or the program would ask something else each time
  const asks = runIdOf(readRunRecord(recordOf(work.record, slot))), record = readRunRecord(recordOf(work.record, { ...slot, receipts: await putReceipts(own, given.asked ?? []) }))
  // The record names these, so they have to be there
  for (const bytes of [given.carry, ...given.values]) if (bytes !== null) await putBlobDag(own, bytes, 'public')
  const { ref } = await putPackageDag(own, {
    name: 'slot', runtime: 'wasi-proc-v3',
    files: {
      'slot.json': canonicalJson({ n: given.n, due: given.due, rows: given.rows.map(({ path, value }) => ({ path, found: value !== null })) }),
      ...(given.carry === null ? {} : { carry: given.carry }),
      ...Object.fromEntries(given.values.flatMap((bytes, i) => bytes === null ? [] : [[`rows/${i}`, bytes] as const])),
    },
  })
  const inputs = record.inputs as { readonly [name: string]: JsonValue }, packages = inputs.packages as { readonly [name: string]: JsonValue } | undefined
  const nodes = new Map(work.nodes.map(node => [node.hash, node]))
  return await workOfRecord({ ...record, inputs: {
    ...inputs, timeMs: given.due, intentId: asks, packages: { ...packages, slot: ref }, ...(given.asked === null ? {} : { answers: given.asked.map(({ receipt }) => answerOf(receipt)) }),
  } }, async hash => {
    const node = nodes.get(hash)
    return node === undefined ? await own.get(hash, 'public') : { bytes: base64ToBytes(node.base64), links: node.links }
  })
}

/** What a run wrote to /mnt/carry: null where it wrote none. Throws `RunFormatError` where it can't be read. */
export async function carryOf({ output, nodes }: Pick<RunOutput, 'output' | 'nodes'>): Promise<Uint8Array | null> {
  const commands = (output as { readonly commands?: readonly { readonly command: string, readonly arguments: Readonly<Record<string, unknown>> }[] } | null)?.commands ?? []
  const wrote = commands.findLast(({ command, arguments: { path } }) => command === 'writeFile' && path === '/carry')?.arguments
  const unreadable = (why: string) => new RunFormatError('invalid_output', `the file carry ${why}`)
  // More files than are written one by one: which are among them isn't looked up, and a lost file would look like none
  if (wrote === undefined && commands.some(({ command }) => command === 'writeTree')) throw unreadable('is one of too many')
  if (wrote === undefined) return null
  if (typeof wrote.base64 === 'string') return base64ToBytes(wrote.base64)
  if (typeof wrote.casRef !== 'string') throw unreadable('is stored in pages')
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  await putBundleContent({ nodes } as unknown as RunBundle, cas)
  return await readBlobDag(cas, parseCasRef(wrote.casRef), 'public')
}

/** The headers and the body of a request, which a run gives by reference where they are long. */
async function wholeOf({ headers, body }: AskedRequest, nodes: readonly RunNode[]): Promise<{ readonly headers: HeaderList, readonly body: Uint8Array | null }> {
  if (!('ref' in headers) && body === null) return { headers, body: null }
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  await putBundleContent({ nodes } as unknown as RunBundle, cas)
  const read = async (ref: string) => {
    const bytes = await readBlobDag(cas, parseCasRef(ref), 'public')
    if (bytes === null) throw new Error('TASK_REQUEST_LOST')
    return bytes
  }
  return {
    headers: 'ref' in headers ? JSON.parse(new TextDecoder().decode(await read(headers.ref))) as HeaderList : headers,
    body: body === null ? null : concatBytes(await Promise.all(body.refs.map(read))),
  }
}

// --- The file of a beat -----------------------------------------------------------------------------------

const utf8 = (text: string) => new TextEncoder().encode(text)
const BEAT_TAG = utf8('chronolog-task-beat/v1\0'), LEAST_PLACE = 8
const number32 = (value: number) => { const out = new Uint8Array(4); new DataView(out.buffer).setUint32(0, value); return out }
const read32 = (bytes: Uint8Array, at: number) => new DataView(bytes.buffer, bytes.byteOffset).getUint32(at)
/** The power of two into which so many bytes go with their length. */
const placeOf = (length: number) => Math.max(LEAST_PLACE, Math.ceil(Math.log2(length + 4)))

/**
 * An output as it stands in a beat: in a place of 256 bytes or the next power of two that holds it, filled up with random ones. How long it is stands there
 * hidden by the slot's salt, or the filling would hide nothing.
 */
function placed(salt: Uint8Array, sealed: Uint8Array): Uint8Array {
  const place = placeOf(sealed.length), body = new Uint8Array(2 ** place), head = 4 + sealed.length
  for (let at = head; at < body.length; at += 65_536) globalThis.crypto.getRandomValues(body.subarray(at, Math.min(at + 65_536, body.length)))
  body.set(hidden(salt, sealed.length))
  body.set(sealed, 4)
  return concatBytes([Uint8Array.of(place), body])
}
const hidden = (salt: Uint8Array, length: number): Uint8Array => {
  const mask = sha256Sync(concatBytes([utf8('chronolog-task-place/v1\0'), salt]))
  return number32(length).map((byte, i) => byte ^ mask[i]!)
}
/** The output in a place, if it is that of the slot with this salt. */
function takenFrom(body: Uint8Array, salt: Uint8Array): Uint8Array | null {
  const length = read32(hidden(salt, read32(body, 0)), 0)
  return length + 4 <= body.length && 2 ** placeOf(length) === body.length ? body.subarray(4, 4 + length) : null
}

/** `outputs`: each with the salt of its slot. In the order of their hashes, as the leaves, so that no order says whose they are. */
export function encodeBeat(leaves: readonly Uint8Array[], outputs: readonly { readonly salt: Uint8Array, readonly sealed: Uint8Array }[]): Uint8Array {
  const order = outputs.map(({ salt, sealed }) => ({ hash: bytesToHex(sha256Sync(sealed)), place: placed(salt, sealed) })).sort((a, b) => (a.hash < b.hash ? -1 : 1))
  return concatBytes([BEAT_TAG, number32(leaves.length), ...inOrder(leaves), ...order.map(({ place }) => place)])
}
const inOrder = (leaves: readonly Uint8Array[]) => leaves.map(leaf => bytesToHex(leaf)).sort().map(hexToBytes)

export interface Beat { readonly leaves: readonly Uint8Array[], readonly places: readonly Uint8Array[] }
/** Null where it isn't the file of a beat. */
export function decodeBeat(bytes: Uint8Array): Beat | null {
  const from = BEAT_TAG.length + 4
  if (bytes.length < from || !equalBytes(bytes.subarray(0, BEAT_TAG.length), BEAT_TAG)) return null
  const count = read32(bytes, BEAT_TAG.length)
  let at = from + 32 * count
  if (count === 0 || at > bytes.length) return null
  const leaves = Array.from({ length: count }, (_, i) => bytes.subarray(from + 32 * i, from + 32 * (i + 1))), places: Uint8Array[] = []
  if (!leaves.every((leaf, i) => i === 0 || bytesToHex(leaves[i - 1]!) < bytesToHex(leaf))) return null
  while (at < bytes.length) {
    const place = bytes[at]!, end = at + 1 + 2 ** place
    if (place < LEAST_PLACE || end > bytes.length) return null
    places.push(bytes.subarray(at + 1, end))
    at = end
  }
  return { leaves, places }
}

// --- What is in the beats of a task ------------------------------------------------------------------------

export interface DoneSlot {
  readonly n: number
  readonly due: number
  /** Who did it. */
  readonly by: string
  readonly output: Pick<RunOutput, 'output' | 'nodes'>
  readonly carry: Uint8Array | null
  /** What it asked of the outside, and what came: the word of whoever did it. */
  readonly asked: readonly Asked[]
}
export interface TaskSlots {
  readonly done: readonly DoneSlot[]
  /** Slots whose output opens while no leaf of the beat can be worked out from it: it goes on from a slot that is in no beat, or whoever did it said two things. */
  readonly astray: readonly { readonly n: number, readonly by: string }[]
}

const keyOfSlot = (key: Uint8Array | null, n: number): Uint8Array | null => key === null ? null : taskSlotKey(key, n)
const saltOfSlot = (key: Uint8Array | null, n: number): Uint8Array => runSalt(keyOfSlot(key, n))

interface Found extends Pick<DoneSlot, 'output' | 'carry'> { readonly sealed: string, readonly result: Uint8Array, readonly units: number, /** With none, and those that are in the output. */ readonly lists: readonly AskedList[] }

/**
 * All slots of a task that stand in the log, for whoever has its key: each leaf is worked out again, so what comes back is what was said. A beat that can't be
 * had is reported and left out. `before`: only slots before this one.
 */
export async function slotsDone(desk: TasksDesk, id: string, key: Uint8Array | null, { before = Infinity }: { readonly before?: number } = {}): Promise<TaskSlots> {
  const state = await desk.state(), open = state?.tasks[id]
  if (state === null || open === undefined) return { done: [], astray: [] }
  const { task } = open, { beatMs } = state, seats = seatsOf(task), { from, to, at: slotAt } = slotsOf(desk, id, open), end = Math.min(to, before), newest = periodOf(state.atMs, beatMs)
  const files = new Map<string, Beat | null>()
  /** The slots that stand in a beat that is there, if that seat did them: those whose turn lies in its period. */
  const places: { readonly n: number, readonly seat: number, readonly beat: Beat }[] = []
  for (const [seat, executor] of seats.entries()) {
    const periodFor = async (n: number) => periodOf((await slotAt(n)).fromMs + seat * task.graceMs, beatMs)
    for (let n = await firstNot(from, end, async each => await periodFor(each) <= newest - KEPT_BEATS); n < end; n++) {
      const period = await periodFor(n)
      if (period >= newest) break
      const at = `${executor}/${period}`
      let beat = files.get(at)
      if (beat === undefined) {
        const ref = await desk.beat(executor, period), bytes = ref === null ? null : await desk.content(ref)
        beat = bytes === null ? null : decodeBeat(bytes)
        if (ref !== null && beat === null) desk.report('a beat can\'t be read', new Error(`TASK_BEAT_UNREADABLE:${at}`))
        files.set(at, beat)
      }
      if (beat !== null) places.push({ n, seat, beat })
    }
  }
  places.sort((a, b) => a.n - b.n || a.seat - b.seat)

  const last = new Map<number, Found>(), done: DoneSlot[] = [], astray: { n: number, by: string }[] = []
  for (const { n, seat, beat } of places) {
    const at = (await slotAt(n)).dueMs, by = seats[seat]!
    const salt = saltOfSlot(key, n), own = await openedFrom(beat, keyOfSlot(key, n), salt, id, task), same = last.get(seat)
    const rows = await rowsOf(desk, task, at)
    if (rows === null) continue
    const leaves = new Set(beat.leaves.map(leaf => bytesToHex(leaf))), carries = task.carry ? [...[...last.values()].map(({ carry }) => carry), null] : [null]
    // One that is left out is the same as the one before it, of the same seat, and asked nothing
    const meant = [...own, ...(same === undefined ? [] : [{ ...same, lists: [NOTHING_ASKED] }])].flatMap(found => found.lists.flatMap(list => carries.map(carry => ({ found, list, carry }))))
    let match: (typeof meant)[number] | undefined
    for (const each of meant) {
      const { found: { result, units, sealed }, list: { refs }, carry } = each, fresh = freshOf(await inputOf({ n, due: at, rows: rows.rows, carry }, refs))
      if (!leaves.has(bytesToHex(leafOf({ salt, task: id, n, fresh, said: saidOf(salt, result, units), output: hexToBytes(sealed), act: noAct() })))) continue
      match = each
      break
    }
    if (match !== undefined) {
      const { found, list: { asked } } = match
      last.set(seat, found)
      done.push({ n, due: at, by, output: found.output, carry: found.carry, asked })
      // The outputs of a public task open whichever slot they are of
    } else if (key !== null && own[0] !== undefined) {
      // The next ones may go on from it all the same
      last.set(seat, own[0])
      astray.push({ n, by })
    }
  }
  return { done, astray }
}

/** What this beat has that opens as the output of a slot: of a sealed task its own at most. */
async function openedFrom({ places }: Beat, key: Uint8Array | null, salt: Uint8Array, id: string, task: StandingTask): Promise<readonly Found[]> {
  const found: Found[] = []
  for (const place of places) {
    const sealed = takenFrom(place, salt)
    if (sealed === null) continue
    try {
      const output = await openOutput(key, id, sealed), outputRoot = await outputRootOf(new ContentAddressedStore({ store: new MemoryBytesStore() }), output.output)
      found.push({
        output, sealed: bytesToHex(sha256Sync(sealed)), result: resultOfRun({ output: output.output, outputRoot }), units: unitsOf(output.output, task.maxFuel),
        carry: task.carry ? await carryOf(output) : null, lists: [NOTHING_ASKED, ...(task.fetch.length === 0 ? [] : await receiptsIn(output.nodes))],
      })
    } catch (error) {
      // That of another slot, whose hidden length happens to fit
      if (!(error instanceof RunFormatError)) throw error
    }
  }
  return found
}

async function rowsOf(desk: Pick<TasksProgram, 'rows'>, { reads }: StandingTask, dueMs: number): Promise<Pick<SlotGiven, 'rows' | 'values'> | null> {
  if (reads.length === 0) return { rows: [], values: [] }
  const read = await desk.rows?.(reads, dueMs) ?? null
  if (read === null) return null
  const rows = await Promise.all(read.map(async ({ root, value }, i) => ({ root, path: reads[i]!.path, value: value === null ? null : await refOf(value) })))
  return { rows, values: read.map(({ value }) => value) }
}

// --- What is on disk ---------------------------------------------------------------------------------------

/** A slot that was run, as it waits for its beat. */
interface Kept {
  readonly task: string
  readonly n: number
  readonly period: number
  readonly leaf: string
  /** The result's 36 bytes and the hash of the output that the leaf names, in hex. */
  readonly result: string
  readonly output: string
  /** That output came with a slot before, so it isn't said again. */
  readonly same: boolean
  /** In which period's beat the output itself stands. */
  readonly written: number
  readonly carried: boolean
}
type Last = Pick<Kept, 'n' | 'period' | 'result' | 'output' | 'written' | 'carried'>
/** What the run of a slot asked so far. There is one for a task, and it is gone once the slot's result is on disk. */
interface Asking {
  readonly n: number
  /** What the slot was given first. A run that is made again is given the same, or it might ask something else. */
  readonly carry: string | null
  readonly asked: readonly { readonly receipt: Asked['receipt'], readonly body: string | null }[]
  /** The request after these may have been sent. */
  readonly sent: boolean
}
interface Sent { readonly day: number, readonly sites: Readonly<Record<string, number>> }
interface Index {
  readonly v: 1
  /** Up to this period all beats are made. */
  readonly through: number
  /** Results that wait for their beat, by the keys they are kept under. In here first: one that isn't there harms nothing. */
  readonly results: readonly string[]
  /** Periods whose beat is made, and not yet known to be in the log. */
  readonly beats: readonly number[]
  /** The tasks that were opened. `key` in base64, null for a public one: with it the seat's own key may change while the task runs. */
  readonly tasks: Readonly<Record<string, { readonly key: string | null, readonly last: Last | null }>>
}

const PREFIX = 'chronolog-tasks/v1', strict = { durability: 'strict' } as const
const NONE: Index = { v: 1, through: -1, results: [], beats: [], tasks: {} }

/** One change after the other, each on disk before the next one begins. */
class TaskDisk {
  readonly #journal: RunJournal
  #index: Index
  readonly #kept = new Map<string, Kept>()
  #turn: Promise<unknown> = Promise.resolve()
  private constructor(journal: RunJournal, index: Index) { this.#journal = journal; this.#index = index }

  static async open(journal: RunJournal): Promise<TaskDisk> {
    const bytes = await journal.get(PREFIX), disk = new TaskDisk(journal, bytes === null ? NONE : JSON.parse(new TextDecoder().decode(bytes)) as Index)
    for (const key of disk.#index.results) {
      const kept = await disk.#read(key)
      // What was in the middle of being made into a beat is in it already
      if (kept !== null && kept.head.period > disk.#index.through) disk.#kept.set(key, kept.head)
      else await journal.delete?.(key)
    }
    if (disk.#kept.size !== disk.#index.results.length) await disk.#save({ results: [...disk.#kept.keys()] })
    return disk
  }

  get through(): number { return this.#index.through }
  get beats(): readonly number[] { return this.#index.beats }
  results(period: number): readonly Kept[] { return [...this.#kept.values()].filter(kept => kept.period === period) }
  get periods(): readonly number[] { return [...new Set([...this.#kept.values()].map(({ period }) => period))] }
  has(task: string, n: number): boolean { return this.#kept.has(resultKey(task, n)) }
  key(task: string): Uint8Array | null | undefined {
    const key = this.#index.tasks[task]?.key
    return typeof key === 'string' ? base64ToBytes(key) : key
  }
  /** The last slot of a task that this seat did. */
  last(task: string): Last | null {
    const waiting = [...this.#kept.values()].filter(kept => kept.task === task).sort((a, b) => b.n - a.n)[0]
    return waiting ?? this.#index.tasks[task]?.last ?? null
  }
  async carry(task: string, { n, carried }: Last): Promise<Uint8Array | null> {
    if (!carried) return null
    const bytes = this.has(task, n) ? (await this.#read(resultKey(task, n)))?.carry ?? null : await this.#journal.get(carryKey(task))
    if (bytes === null) throw new Error('TASK_CARRY_LOST')
    return bytes
  }

  open(task: string, key: Uint8Array | null): Promise<void> {
    return this.#then(() => this.#save({ tasks: { ...this.#index.tasks, [task]: { key: key === null ? null : bytesToBase64(key), last: null } } }))
  }

  /** False where its beat is made by now. */
  keep(kept: Kept, sealed: Uint8Array, carry: Uint8Array | null): Promise<boolean> {
    return this.#then(async () => {
      if (!keeps(kept.period <= this.#index.through)) return false
      const key = resultKey(kept.task, kept.n)
      await this.#save({ results: [...new Set([...this.#index.results, key])] })
      await this.#journal.put(key, concatBytes([utf8(JSON.stringify({ head: kept, sealed: sealed.length }) + '\n'), sealed, carry ?? new Uint8Array(0)]), strict)
      this.#kept.set(key, kept)
      await this.#journal.delete?.(askingKey(kept.task))
      return true
    })
  }

  /** What slot `n` of a task asked so far; null where it has asked nothing. */
  async asking(task: string, n: number): Promise<Asking | null> {
    const bytes = await this.#journal.get(askingKey(task)), asking = bytes === null ? null : JSON.parse(new TextDecoder().decode(bytes)) as Asking
    return asking?.n === n ? asking : null
  }
  /** What came of a request. */
  answered(task: string, asking: Asking): Promise<void> {
    return this.#then(async () => { await this.#journal.put(askingKey(task), utf8(JSON.stringify(asking)), strict) })
  }
  /** What `does` says of a request to a site that had `today` of them. One that is sent is counted and marked first, so that a crash can't make two of it that nobody knows of. */
  sends(task: string, asking: Asking, site: string, does: (today: number) => ReturnType<typeof askDoes>): Promise<ReturnType<typeof askDoes>> {
    return this.#then(async () => {
      const day = Math.floor(Date.now() / DAY_MS), bytes = await this.#journal.get(SENT), sent = bytes === null ? null : JSON.parse(new TextDecoder().decode(bytes)) as Sent
      const sites = sent?.day === day ? sent.sites : {}, today = sites[site] ?? 0, what = does(today)
      if (what !== 'send') return what
      await this.#journal.put(SENT, utf8(JSON.stringify({ day, sites: { ...sites, [site]: today + 1 } } satisfies Sent)), strict)
      await this.#journal.put(askingKey(task), utf8(JSON.stringify({ ...asking, sent: true } satisfies Asking)), strict)
      return what
    })
  }

  /** Makes the file of a period's beat of all that is kept for it. What doesn't fit in one content is left out, and given back. */
  make(period: number): Promise<readonly Kept[]> {
    return this.#then(async () => {
      const results = [...this.results(period)].sort((a, b) => a.n - b.n), leaves: Uint8Array[] = [], outputs: { salt: Uint8Array, sealed: Uint8Array }[] = [], out: Kept[] = []
      const without = new Set<string>(), tasks = { ...this.#index.tasks }
      let size = BEAT_TAG.length + 4
      for (const kept of results) {
        const read = await this.#read(resultKey(kept.task, kept.n)), known = tasks[kept.task]
        if (read === null || known === undefined) throw new Error('TASK_RESULT_LOST')
        const more = 32 + (kept.same ? 0 : 1 + 2 ** placeOf(read.sealed.length))
        // A later one may name the output of the one that is left out
        if (size + more > MAX_RUN_CONTENT_BYTES || kept.same && without.has(kept.task)) { without.add(kept.task); out.push(kept); continue }
        without.delete(kept.task)
        size += more
        leaves.push(hexToBytes(kept.leaf))
        if (!kept.same) outputs.push({ salt: saltOfSlot(this.key(kept.task) ?? null, kept.n), sealed: read.sealed })
        if (read.carry !== null) await this.#journal.put(carryKey(kept.task), read.carry, strict)
        tasks[kept.task] = { ...known, last: { n: kept.n, period: kept.period, result: kept.result, output: kept.output, written: kept.written, carried: kept.carried } }
      }
      const made = leaves.length > 0
      // The file first: it counts from when the index names it, and up to then the results are there to make it again
      if (made) await this.#journal.put(beatKey(period), encodeBeat(leaves, outputs), strict)
      const gone = results.map(({ task, n }) => resultKey(task, n))
      await this.#save({ through: period, tasks, beats: made ? [...this.#index.beats, period] : this.#index.beats, results: this.#index.results.filter(key => !gone.includes(key)) })
      for (const key of gone) { this.#kept.delete(key); await this.#journal.delete?.(key) }
      return out
    })
  }
  async beat(period: number): Promise<Uint8Array> {
    const bytes = await this.#journal.get(beatKey(period))
    if (bytes === null) throw new Error('TASK_BEAT_LOST')
    return bytes
  }

  /** The log has it. */
  said(period: number): Promise<void> {
    return this.#then(async () => {
      await this.#save({ beats: this.#index.beats.filter(each => each !== period) })
      await this.#journal.delete?.(beatKey(period))
    })
  }

  /** Erases the keys of tasks that are over, but for those with something to say yet. */
  forget(goneTasks: readonly string[]): Promise<void> {
    return this.#then(async () => {
      const waiting = new Set([...this.#kept.values()].map(({ task }) => task)), gone = goneTasks.filter(task => this.#index.tasks[task] !== undefined && !waiting.has(task))
      if (gone.length === 0) return
      await this.#save({ tasks: Object.fromEntries(Object.entries(this.#index.tasks).filter(([task]) => !gone.includes(task))) })
      for (const key of gone.flatMap(task => [carryKey(task), askingKey(task)])) await this.#journal.delete?.(key)
    })
  }
  get known(): readonly string[] { return Object.keys(this.#index.tasks) }

  async #read(key: string): Promise<{ readonly head: Kept, readonly sealed: Uint8Array, readonly carry: Uint8Array | null } | null> {
    const bytes = await this.#journal.get(key)
    if (bytes === null) return null
    const at = bytes.indexOf(10) + 1, { head, sealed } = JSON.parse(new TextDecoder().decode(bytes.subarray(0, at))) as { head: Kept, sealed: number }
    return { head, sealed: bytes.slice(at, at + sealed), carry: head.carried ? bytes.slice(at + sealed) : null }
  }
  async #save(change: Partial<Index>): Promise<void> {
    const next = { ...this.#index, ...change }
    await this.#journal.put(PREFIX, utf8(JSON.stringify(next)), strict)
    this.#index = next
  }
  #then<T>(change: () => Promise<T>): Promise<T> {
    const done = this.#turn.then(change)
    this.#turn = done.catch(() => undefined)
    return done
  }
}
const resultKey = (task: string, n: number) => `${PREFIX}/result/${task}/${n}`
const carryKey = (task: string) => `${PREFIX}/carry/${task}`
const beatKey = (period: number) => `${PREFIX}/beat/${period}`
const askingKey = (task: string) => `${PREFIX}/asking/${task}`
/** How often each site was asked today. */
const SENT = `${PREFIX}/sent`, DAY_MS = 24 * 3_600_000

// --- The timer ---------------------------------------------------------------------------------------------

const LONGEST_TIMER_MS = 2 ** 31 - 1

/** One timer, by the rules of `task-step.ts` (`TaskRunnerTimer.tla.ts`). What comes up during a look is kept for the next one. */
class Bell {
  #owed: number | null = null
  #restsUntil = 0
  #ring: (() => void) | null = null
  #timer: ReturnType<typeof setTimeout> | undefined

  stir(dueMs: number): void {
    this.#owed = sooner(this.#owed, dueMs)
    this.#plan()
  }
  rest(untilMs: number): void { this.#restsUntil = untilMs }

  /** Resolves when it is time to look, and at once when `signal` ends. */
  async rings(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return
    let ended = () => undefined as void
    await new Promise<void>(resolve => {
      ended = resolve
      signal.addEventListener('abort', ended, { once: true })
      this.#ring = resolve
      this.#plan()
    })
    signal.removeEventListener('abort', ended)
    clearTimeout(this.#timer)
    this.#ring = null
  }

  #plan(): void {
    if (this.#ring === null || this.#owed === null) return
    clearTimeout(this.#timer)
    // One that is longer than a timer can be is planned again when that has passed
    const left = wakeAt(this.#owed, this.#restsUntil) - Date.now()
    this.#timer = setTimeout(() => {
      if (left > LONGEST_TIMER_MS) { this.#plan(); return }
      this.#owed = null
      this.#ring?.()
    }, Math.max(0, Math.min(left, LONGEST_TIMER_MS)))
  }
}

// --- The runner ----------------------------------------------------------------------------------------------

export interface RunTasksOptions {
  /** ML-KEM-768: those of this device's offer, older ones too (`serveKeys`). Each task is opened with them once. */
  readonly secretKeys: readonly Uint8Array[]
  /** Keys, results and beats of this device. That of `serveRuns` can hold them too. */
  readonly journal: RunJournal
  readonly signal: AbortSignal
  readonly sandbox?: RunSandbox
  /** Leave tasks alone that allow more for a slot. */
  readonly maxFuel?: number
  /** Most time for one run. */
  readonly timeoutMs?: number
  /** How many slots are run at once: one unless said otherwise. */
  readonly slots?: RunSlots
  /** The least rest between two looks, and the first after something failed. */
  readonly restMs?: number
  /** What tasks may ask of the outside. Nothing unless said otherwise. */
  readonly outside?: TaskOutside
}
const TIMEOUT_MS = 10 * 60_000, LEAST_REST_MS = 250, LONGEST_REST_MS = 60_000
/** So long after the end of its period a beat is said: the log refuses one that comes before, and its dates aren't this device's. */
const LATER_MS = 5_000
/** An output that stays the same is said again after so many periods. The log keeps 256. */
const SAID_AGAIN = 24

/** Runs what is due and says what came of it, until `signal`. What was missed in the meantime isn't made up for: of each task only the newest slot is run. */
export async function runTasks(desk: TasksDesk, options: RunTasksOptions): Promise<void> {
  const { journal, signal, outside, restMs = LEAST_REST_MS, maxFuel = LEAF_COMMAND_FUEL } = options
  if (outside !== undefined) checkOutside(outside)
  const bell = new Bell(), disk = await TaskDisk.open(journal)
  const sandbox = options.sandbox ?? await runSandbox(), slots = options.slots ?? new RunSlots()
  const flying = new Map<string, { readonly n: number, readonly turn: Turn, readonly stop: AbortController, readonly done: Promise<void> }>()
  const tries = new Map<string, number>(), told = new Set<string>()
  /** Beats that the log took from this process, and which aren't final yet. */
  const entered = new Set<number>()
  const tellOnce = (what: string, id: string, why: string) => {
    if (told.has(id + why)) return
    told.add(id + why)
    desk.report(what, new Error(`${id}: ${why}`))
  }

  /** Up to when somebody was asked to close the log, and when they are asked again. */
  let asked = { forMs: -1, againMs: 0 }
  /** The rows that tasks go by: since when one differs from what the log has, which state the log was shown by then, and when it is looked at next. */
  const watched = new Map<string, { readonly noticed: number | null, readonly seenMs: number, readonly nextMs: number }>()

  /** Looks at the row of a task, shows the log that it has changed, and says when to look at it again. */
  async function watch(id: string, its: OpenTask, row: TaskRow, seat: number, over: boolean): Promise<number> {
    const now = Date.now(), seenMs = its.row?.seenMs ?? 0, was = watched.get(id) ?? { noticed: null, seenMs, nextMs: 0 }
    if (over) return Infinity
    if (now < was.nextMs) return was.nextMs
    const nextMs = now + LONGEST_REST_MS
    watched.set(id, { ...was, nextMs })
    try {
      const is = await desk.row(row)
      if (is === null) return nextMs
      const noticed = noticedAt(was.noticed, is.value !== its.row?.value, seenMs !== was.seenMs, now)
      watched.set(id, { noticed, seenMs, nextMs })
      if (rowDoes({ now, noticed, seat, graceMs: its.task.graceMs, over }) !== 'show') return nextMs
      await desk.enter(`task.change.${id}.${now.toString(36)}`, { change: { task: id, shown: is.shown } }, [])
    } catch (error) {
      // Somebody else showed this state or a later one
      if (!(error instanceof RunEntryRefused && error.code === 'shown')) desk.report('a change is not shown', error)
    }
    return nextMs
  }

  /** Looks at everything once, sets going what is to be done, and says when something is due next. */
  async function look(): Promise<number> {
    const state = await desk.state()
    // News wake it up
    if (state === null) return Infinity
    const now = Date.now(), { beatMs } = state, open = new Map<number, number>()
    let next = Infinity
    const at = (dueMs: number) => { next = Math.min(next, dueMs) }
    const mine = new Map<number, Promise<boolean>>()
    /** Whether the log has this device's beat of a period: on disk nothing may say so, as after a loss. */
    const said = (period: number): Promise<boolean> => {
      const known = mine.get(period) ?? desk.beat(desk.id, period).then(ref => ref !== null)
      mine.set(period, known)
      return known
    }

    const gone: string[] = []
    let closing = -1
    for (const [id, its] of Object.entries(state.tasks)) {
      const { task } = its, seat = seatsOf(task).indexOf(desk.id), over = isOver(its, state)
      if (seat === -1) continue
      const why = unfit(its, desk, maxFuel, outside)
      if (why !== null) { tellOnce('a task is not run', id, why); continue }
      if ('row' in task.when) at(await watch(id, its, task.when.row, seat, over))
      const { from, to, at: slotAt } = slotsOf(desk, id, its), turnsAt = async (n: number) => turnsUpTo(task, state, seat, (await slotAt(n)).fromMs)
      const after = await firstNot(from, to, async n => (await turnsAt(n))[seat]!.begins <= now), n = after - 1
      if (after < to) at((await turnsAt(after))[seat]!.begins)

      const flight = flying.get(id)
      if (flight !== undefined) {
        const { until, period } = flight.turn
        if (now >= until || period <= disk.through) flight.stop.abort(new Error('TASK_TIME_OVER'))
        else {
          open.set(period, (open.get(period) ?? 0) + 1)
          at(until)
        }
        // One slot of a task after the other, since each may carry something to the next. The bell rings when it has ended
        continue
      }
      if (n < from) continue
      const turns = await turnsAt(n), turn = turns[seat]!, which = `${id}/${n}`
      const does = slotDoes({
        now: knownAt(seat, now, state.atMs), begins: turn.begins, until: turn.until, closed: turn.period <= disk.through || await said(turn.period), kept: disk.has(id, n),
        earlier: (await Promise.all(turns.slice(0, seat).map(({ period }, i) => desk.beat(seatsOf(task)[i]!, period)))).some(ref => ref !== null), tries: tries.get(which) ?? 0,
      })
      // Its time has come, and the log isn't final up to then
      if (does === 'wait') {
        if (asksFinal(now, turn.begins)) closing = Math.max(closing, turn.begins)
        at(now + LONGEST_REST_MS)
        continue
      }
      if (does === 'leave') {
        if (after >= to && (over || !('row' in task.when)) && disk.beats.length === 0) gone.push(id)
        continue
      }
      open.set(turn.period, (open.get(turn.period) ?? 0) + 1)
      at(turn.until)
      const stop = new AbortController(), done = fly(id, its, seat, n, turn, AbortSignal.any([signal, stop.signal])).finally(() => {
        flying.delete(id)
        bell.stir(Date.now())
      })
      flying.set(id, { n, turn, stop, done })
    }
    for (const id of disk.known) if (state.tasks[id] === undefined) gone.push(id)
    for (const id of watched.keys()) if (state.tasks[id] === undefined) watched.delete(id)
    if (closing > asked.forMs || closing !== -1 && now >= asked.againMs) {
      asked = { forMs: closing, againMs: now + LONGEST_REST_MS }
      // It is made known in the log's own time, so nobody waits for it here
      await desk.close(closing).catch((error: unknown) => { desk.report('nobody could be asked to close the log', error) })
    }

    let older = false
    for (const period of [...new Set([...disk.beats, ...disk.periods, ...open.keys()])].sort((a, b) => a - b)) {
      const final = await said(period), ends = endOf(period, beatMs) + LATER_MS
      const does = () => beatDoes({
        now, ends, made: disk.beats.includes(period), said: final || entered.has(period), older, open: open.get(period) ?? 0, kept: disk.results(period).length,
      })
      if (does() === 'make') for (const { task, n } of await disk.make(period)) desk.report('a beat is full', new Error(`TASK_BEAT_FULL:${task}/${n}`))
      if (does() === 'say') await say(period)
      if (does() !== 'over') {
        older = true
        if (now < ends) at(ends)
      }
      if (final && disk.beats.includes(period)) await disk.said(period)
    }
    if (gone.length > 0) await disk.forget(gone)
    return next
  }

  async function say(period: number): Promise<void> {
    const bytes = await disk.beat(period), beat = decodeBeat(bytes)
    if (beat === null) throw new Error('TASK_BEAT_LOST')
    const file = await desk.store(bytes)
    try {
      await desk.enter(`task.beat.${period}`, { beat: { period, leaves: beat.leaves, file } }, [file])
    } catch (error) {
      // The log's answer to an entry stays the same, so there is nothing left to say
      if (!(error instanceof RunEntryRefused)) throw error
      desk.report('a beat is refused', error)
      await disk.said(period)
    }
    entered.add(period)
  }

  /** Runs one slot and keeps what came of it. */
  async function fly(id: string, its: OpenTask, seat: number, n: number, turn: Turn, ends: AbortSignal): Promise<void> {
    const which = `${id}/${n}`, failed = tries.get(which) ?? 0
    try {
      if (failed > 0) await sleep(Math.min(restMs * 4 ** failed, LONGEST_REST_MS), undefined, { signal: ends })
      const free = await slots.take(ends, true)
      if (free === null) return
      let why: string | null
      try { why = await perform(id, its, seat, n, turn, ends) } finally { free() }
      if (why === null) { tries.delete(which); return }
      // It would come to the same again
      tries.set(which, TASK_TRIES)
      desk.report('a slot can\'t be run', new Error(`${which}: ${why}`))
    } catch (error) {
      if (ends.aborted) {
        if (!signal.aborted) desk.report('a slot took too long', new Error(which))
        return
      }
      tries.set(which, failed + 1)
      desk.report('a slot failed here', error)
    }
  }

  async function perform(id: string, its: OpenTask, seat: number, n: number, turn: Turn, ends: AbortSignal): Promise<string | null> {
    const { task } = its, opened = await opens(id, task, seat)
    if (typeof opened === 'string') return opened
    const requests = task.fetch.length === 0 || outside === undefined ? null : requestsOf(opened.work, task)
    if (task.fetch.length > 0 && requests === null) return 'unreadable'
    const no = requests === null || outside === undefined ? null : notAllowed(requests, outside, its.owner, name => desk.devices(name))
    if (no !== null) return no
    const asking = requests === null ? null : await disk.asking(id, n)
    const { dueMs } = await slotsOf(desk, id, its).at(n), last = disk.last(id), rows = await rowsOf(desk, task, dueMs)
    if (rows === null) throw new Error('TASK_ROWS_NOT_KNOWN')
    const carried = asking !== null ? asking.carry === null ? null : base64ToBytes(asking.carry) : task.carry ? await carriedTo(id, its, n, last, opened.key) : null
    const given = { n, due: dueMs, ...rows, carry: carried }
    const run = async (work: RunWork) => await sandbox.run(work, {
      maxFuel: task.maxFuel, timeoutMs: Math.max(1, Math.min(options.timeoutMs ?? TIMEOUT_MS, turn.until - Date.now())), signal: ends,
    })
    const came = requests === null || outside === undefined ? { ran: await run(await slotWork(opened.work, { ...given, asked: null })), asked: [] }
      : await runAsking(id, opened.work, given, { requests, outside, before: asking, run, ends })
    if (typeof came === 'string') return came
    const { ran, asked } = came
    if ('failed' in ran) return ran.failed
    const units = unitsOf(ran.output, task.maxFuel), result = resultOfRun(ran), key = keyOfSlot(opened.key, n), salt = runSalt(key)
    if (units > task.maxFuel) return 'too_much'
    try {
      // Its owner has to find the output that is meant: in this same beat, or in one that the log took and still keeps when they look
      const same = last !== null && asked.length === 0 && last.result === bytesToHex(result) && turn.period - last.written < SAID_AGAIN && (last.period === turn.period || await desk.beat(desk.id, last.period) !== null)
      const whole = await withReceipts(ran, asked), sealed = same ? new Uint8Array(0) : await sealOutput(key, id, whole)
      if (!same && BEAT_TAG.length + 4 + 32 + 1 + 2 ** placeOf(sealed.length) > MAX_RUN_CONTENT_BYTES) return 'too_much'
      const output = same ? last.output : bytesToHex(sha256Sync(sealed)), carry = task.carry ? await carryOf(whole) : null
      const receipts = await putReceipts(new ContentAddressedStore({ store: new MemoryBytesStore() }), asked)
      const leaf = leafOf({ salt, task: id, n, fresh: freshOf(await inputOf(given, receipts)), said: saidOf(salt, result, units), output: hexToBytes(output), act: noAct() })
      ends.throwIfAborted()
      await disk.keep({ task: id, n, period: turn.period, leaf: bytesToHex(leaf), result: bytesToHex(result), output, same, written: same ? last.written : turn.period, carried: carry !== null }, sealed, carry)
      return null
    } catch (error) {
      // More than one content holds, or a file `carry` that can't be read
      if (error instanceof RunFormatError) return 'too_much'
      throw error
    }
  }

  /** Runs a slot that may ask something: until it asks for what has no answer yet, then again with that answer, up to its end. A request goes out once its owner and this device have named it. */
  async function runAsking(id: string, work: RunWork, given: Omit<SlotGiven, 'asked'>, { requests, outside: sites, before, run, ends }: {
    readonly requests: TaskRequests, readonly outside: TaskOutside, readonly before: Asking | null, readonly run: (work: RunWork) => ReturnType<RunSandbox['run']>, readonly ends: AbortSignal
  }): Promise<{ readonly ran: Awaited<ReturnType<RunSandbox['run']>>, readonly asked: readonly Asked[] } | string> {
    const asked: Asked[] = (before?.asked ?? []).map(({ receipt, body }) => ({ receipt, body: body === null ? null : base64ToBytes(body) }))
    /** The next request was sent by this device before, and what came of it is lost. */
    let sent = before?.sent ?? false
    const asking = (): Asking => ({
      n: given.n, carry: given.carry === null ? null : bytesToBase64(given.carry), asked: asked.map(({ receipt, body }) => ({ receipt, body: body === null ? null : bytesToBase64(body) })), sent,
    })
    const answerTo = async (wants: AskedRequest, nodes: readonly RunNode[]): Promise<{ readonly name: string | null, readonly answer: Answered }> => {
      const named = namedRequest(requests, wants.method, wants.url)
      if (named === null) return { name: null, answer: { error: 'denied', detail: `the task doesn't name ${wants.method} ${wants.url}`.slice(0, 300) } }
      const { name, request, address } = named, { perDay } = sites.sites[address.origin]!, earlier = asked.filter(({ receipt }) => receipt.name === name).length
      const { headers, body } = await wholeOf(wants, nodes)
      const does = await disk.sends(id, asking(), address.origin, today => askDoes({ sent, safe: request.method === 'GET', before: earlier, most: request.most, today, perDay }))
      if (does === 'unknown') return { name, answer: { error: 'uncertain', detail: 'it may have been sent before this device stopped, so it isn\'t sent again' } }
      if (does === 'deny') {
        const detail = earlier >= request.most ? `a run may ask this ${request.most} times` : `${address.origin} is asked no more today`
        desk.report('a request is not sent', new Error(`${id}/${given.n}: ${detail}`))
        return { name, answer: { error: 'denied', detail } }
      }
      sent = true
      const room = MAX_ANSWERS_BYTES - asked.reduce((sum, each) => sum + (each.body?.length ?? 0), 0)
      return { name, answer: await askOutside(sites, { address, headers, body, request, room }, ends) }
    }
    for (;;) {
      const now = await slotWork(work, { ...given, asked }), ran = await run(now)
      const wants = 'failed' in ran ? undefined : (ran.output as { readonly asks?: AskedRequest } | null)?.asks
      if ('failed' in ran || wants === undefined) return { ran, asked }
      if (asked.length >= MAX_SLOT_RECEIPTS) return 'too_much'
      const { name, answer } = await answerTo(wants, [...now.nodes, ...ran.nodes])
      asked.push(await receiptOf({ name, method: wants.method, url: wants.url, request: wants.digest }, Date.now(), answer))
      sent = false
      await disk.answered(id, asking())
    }
  }

  /** What the last slot before `n` carried, as far as this seat knows of one: its own, or that of another seat. */
  async function carriedTo(id: string, { task }: OpenTask, n: number, last: Last | null, key: Uint8Array | null): Promise<Uint8Array | null> {
    const own = last === null ? null : await disk.carry(id, last)
    if (last !== null && last.n === n - 1 || seatsOf(task).length === 1) return own
    const other = (await slotsDone(desk, id, key, { before: n })).done.filter(({ by }) => by !== desk.id).at(-1)
    return other !== undefined && other.n > (last?.n ?? -1) ? other.carry : own
  }

  /** The work of a task. Its key is on disk from the first time on, since a task may run longer than this device keeps an old key. */
  async function opens(id: string, task: StandingTask, seat: number): Promise<{ readonly key: Uint8Array | null, readonly work: RunWork } | RunRefusal> {
    const content = await desk.content(task.work), known = disk.key(id), idOf = (record: unknown) => runIdOf(readRunRecord(record))
    // It may come yet
    if (content === null) throw new Error(`TASK_WORK_MISSING:${id}`)
    let why: RunRefusal = 'unreadable'
    if (known !== undefined) return { key: known, work: openTaskWorkWith(known === null ? null : taskWorkKey(known), task, content, idOf) }
    for (const secretKey of options.secretKeys) {
      try {
        const opened = await openTaskWork(task, content, seat, secretKey, idOf)
        await disk.open(id, opened.key)
        return opened
      } catch (error) {
        if (!(error instanceof TaskFormatError)) throw error
        if (error.code === 'other_run') why = 'other_run'
      }
    }
    return why
  }

  const ended = new AbortController(), ends = AbortSignal.any([signal, ended.signal])
  const news = (async () => { for await (const _ of desk.passes(ends)) bell.stir(Date.now()) })()
  // If the log can't be followed any more this ends, with that error
  news.catch(() => { ended.abort() })
  let vain = 0
  try {
    bell.stir(Date.now())
    for (;;) {
      await bell.rings(ends)
      if (ends.aborted) break
      let next = Date.now()
      try {
        next = await look()
        vain = 0
      } catch (error) {
        if (ends.aborted) break
        desk.report('tasks not looked at', error)
        vain = Math.min(vain + 1, 16)
      }
      bell.rest(restAfter(vain, Date.now(), restMs, LONGEST_REST_MS))
      if (next !== Infinity) bell.stir(next)
    }
  } finally {
    ended.abort()
    for (const { stop } of flying.values()) stop.abort()
    await Promise.all([...flying.values()].map(({ done }) => done))
    await news
  }
}
