// SPDX-License-Identifier: MIT
//! Does runs that others ask for, and checks those that others did (Chronolog's docs/PRIVATE_COMPUTE_PHASE1.md §5 and §7).
//!
//!   await executor(desk, { publicKey, secretKeys, journal, signal })    // until `signal`
//!   await checker(desk, { id, secretKeys, journal, signal })            // what this device was drawn for
//!   const evaluate = evaluateRequests(find, { id, secretKeys })         // for the ledger's checkProcessResult
//!
//! What to do next is `executor-step.ts`, which a model checks. This file carries it out: it opens the box, has the sandbox run
//! the work, keeps what it will say in `journal` and only then says it. **One process to a journal:** two of them could say two things.

import { setTimeout as sleep } from 'node:timers/promises'
import {
  openOutput, openWork, openWorkWith, readOpening, RunFormatError, runRequestId, saidOf, saidUndelivered, sealOutput, unitsOf,
  type OpenedWork, type RunAsk, type RunCheckDesk, type RunDesk, type RunRefusal, type RunRequest,
} from '@chronolog/derivations/runs'
import { bytesToHex, equalBytes, hexToBytes, sha256Sync } from '@chronolog/peer-session/canonical'
import { ContentAddressedStore, MemoryBytesStore, type BytesStore } from '@chronolog/peer-session/kernel'
import { IDLE, step, type RunEffect, type RunEvent, type RunRole, type RunState, type RunWord } from './executor-step.ts'
import { base64ToBytes } from './base64.ts'
import { canonicalJson } from './internal/util.ts'
import { LEAF_COMMAND_FUEL } from './program-limits.ts'
import { outputRootOf, readRunRecord, resultOfRun, runIdOf } from './run-record.ts'
import { runSandbox, type RunSandbox } from './run-sandbox.ts'
import type { RunContent } from './run-work.ts'

/** Where the words of an executor or a checker are kept until their deadline. `put` has to be on disk when it resolves. */
export type RunJournal = Pick<BytesStore, 'get' | 'put' | 'delete'>

interface Running {
  /** Runs the work. `runSandbox()` unless said otherwise; anything that runs in this process is for works one trusts. */
  readonly sandbox?: RunSandbox
  /** What a work may leave out: the OS image (`publicContent` of a store that has nothing else). */
  readonly known?: RunContent
  /** Refuse a request that allows more. */
  readonly maxFuel?: number
  /** Most time for one run. */
  readonly timeoutMs?: number
}
interface Attending extends Running {
  readonly journal: RunJournal
  /** Ends it. What was not said yet is said after the next start. */
  readonly signal: AbortSignal
  /** How many runs go on at once: one unless said otherwise. Give the same to executor and checker of one device, and they share it. */
  readonly slots?: RunSlots
  /** The first rest after something failed; each further one is longer. */
  readonly restMs?: number
  /** Told what went wrong here. It has no part of any input or output. */
  readonly report?: (problem: string, error: unknown) => void
}

export interface ExecutorOptions extends Attending {
  /** The ML-KEM-768 key that is offered. */
  readonly publicKey: Uint8Array
  /** Its secret key, and older ones until the last deadline of what was sealed to them has passed. */
  readonly secretKeys: readonly Uint8Array[]
  /** Whether the price, the time and who asks are agreeable. All are unless said otherwise. */
  readonly agrees?: (ask: RunAsk) => boolean
}

/** Somebody who checks: the id under which openings name them, and the secret keys that go with it. */
export interface CheckerKeys { readonly id: string, readonly secretKeys: readonly Uint8Array[] }

export interface CheckerOptions extends Attending, CheckerKeys {}

const TIMEOUT_MS = 10 * 60_000

// --- The executor --------------------------------------------------------------------------------

/** Does what the desk shows, until `signal`. */
export async function executor(desk: RunDesk, options: ExecutorOptions): Promise<void> {
  const sandbox = options.sandbox ?? await runSandbox(), maxFuel = options.maxFuel ?? LEAF_COMMAND_FUEL
  await desk.offer(options.publicKey, maxFuel)
  await attend(desk.asks(options.signal), 'executor', options, ask => {
    const request = runRequestId(ask.request)
    return {
      id: [ask.place, ask.id], request, deadlineMs: ask.deadlineMs,
      run: signal => perform(desk, ask, request, { ...options, sandbox, maxFuel }, signal),
      send: async (word, output) => {
        if (word.kind === 'claim') await desk.claim(ask, hexToBytes(word.said), output)
        else if (word.kind === 'refuse') await desk.refuse(ask, word.code)
      },
    }
  })
}

/** `output`: what is kept beside the word, which a claim delivers. */
type Performed = { readonly request: string, readonly said: Uint8Array, readonly output: Uint8Array } | { readonly failed: RunRefusal } | 'unopened'

async function perform(desk: RunDesk, ask: RunAsk, id: string, options: ExecutorOptions & { readonly sandbox: RunSandbox, readonly maxFuel: number }, signal: AbortSignal): Promise<Performed> {
  const { request, pays } = ask
  if (request.maxFuel > options.maxFuel) return { failed: 'too_much' }
  if (pays !== undefined && pays.maxUnits !== BigInt(request.maxFuel) || options.agrees?.(ask) === false) return { failed: 'terms' }
  const content = await desk.content(request.work)
  if (content === null) return { failed: 'incomplete' }
  const opened = await firstThatOpens(options.secretKeys, key => openWork(request, content, key, idOfRecord))
  if (typeof opened === 'string') return { failed: opened }
  const ran = await options.sandbox.run(opened.work, {
    maxFuel: request.maxFuel, timeoutMs: Math.max(1, Math.min(options.timeoutMs ?? TIMEOUT_MS, ask.deadlineMs - Date.now())), signal,
    ...(options.known === undefined ? {} : { known: options.known }),
  })
  if ('failed' in ran) return { failed: ran.failed }
  const units = unitsOf(ran.output, request.maxFuel)
  if (units > request.maxFuel) return { failed: 'too_much' }
  try {
    return { request: id, said: saidOf(opened.salt, resultOfRun(ran), units), output: await sealOutput(opened.key, id, ran) }
  } catch (error) {
    // More than one content holds
    if (error instanceof RunFormatError) return { failed: 'too_much' }
    throw error
  }
}

const idOfRecord = (record: unknown): string => runIdOf(readRunRecord(record))

/** The work with the first key that opens it, or why none does. A key that fits and a work of another run is told before one that doesn't fit. */
async function firstThatOpens(keys: readonly Uint8Array[], open: (key: Uint8Array) => Promise<OpenedWork>): Promise<OpenedWork | 'unreadable' | 'other_run'> {
  let why: 'unreadable' | 'other_run' = 'unreadable'
  for (const key of keys) {
    try { return await open(key) } catch (error) {
      if (!(error instanceof RunFormatError)) throw error
      if (error.code === 'other_run') why = 'other_run'
    }
  }
  return why
}

// --- The checker ---------------------------------------------------------------------------------

/**
 * Runs again what this device was drawn to check, until `signal`, and reports what came out. Where the opening gives no work it
 * reports that (`null`). What it can't run for another reason it leaves unanswered: whatever it said then, it would not know.
 * `content` is that of the place's `RunDesk`.
 */
export async function checker(desk: RunCheckDesk & Pick<RunDesk, 'content'>, options: CheckerOptions): Promise<void> {
  const sandbox = options.sandbox ?? await runSandbox()
  await attend(desk.checks(options.signal), 'checker', options, ask => {
    const { request, opening } = ask, id = runRequestId(request), openings = opening === null ? [] : [opening]
    return {
      id: [ask.place, ask.id], request: id, deadlineMs: ask.untilMs,
      run: async signal => {
        const work = await desk.content(request.work)
        // Not there, or a sealed one that nobody opened: that isn't the opening's fault
        if (work === null || request.sealed && opening === null) return { failed: 'incomplete' }
        const ran = await runToCheck(request, work, openings, options, { ...options, sandbox }, signal)
        if (ran === 'unopened') return request.sealed ? 'unopened' : { failed: 'unreadable' }
        return 'failed' in ran ? ran : { request: id, said: ran.said, output: new TextEncoder().encode(JSON.stringify(ran.made)) }
      },
      send: async (word, made) => {
        const said = word.kind === 'claim' ? hexToBytes(word.said) : null
        await desk.report(ask, said, async output => {
          if (said === null) return false
          // Opened anew, since this may be after a restart
          const work = await desk.content(request.work), opened = work === null ? null : await openToCheck(request, work, openings, options)
          if (opened === null) throw new Error('RUN_WORK_UNREACHABLE')
          return delivers(opened, request, said, JSON.parse(new TextDecoder().decode(made)) as string[], output)
        })
      },
    }
  })
}

/** A claim with its content, as far as it can be had (null: it isn't there). */
export interface RunToCheck {
  readonly request: RunRequest
  /** The 40 bytes that were claimed. */
  readonly said: Uint8Array
  /** What `request.work` names. */
  readonly work: Uint8Array | null
  /** What shows a sealed request to this checker: of the asker, the executor or both. */
  readonly openings: readonly Uint8Array[]
  /** What the claim names as its output. */
  readonly output: Uint8Array | null
}

/**
 * What a ledger's judge asks to agree to a result (`evaluate` of chronolog-ledger's `checkProcessResult`). `find` has the claim
 * of a job, by its id in hex. The answer is the 40 bytes that the run comes to, `ff` where that is what was claimed and the output
 * was not delivered, or null where this judge can't say: it signs nothing then. What throws is a fault of this device, or of
 * `find`, and is no answer either.
 */
export function evaluateRequests(find: (job: string) => Promise<RunToCheck | null>, keys: CheckerKeys, options: Running & { readonly signal?: AbortSignal } = {}) {
  let sandbox: Promise<RunSandbox> | undefined
  return async (job: Uint8Array): Promise<Uint8Array | null> => {
    const claimed = await find(bytesToHex(job))
    if (claimed === null || claimed.work === null) return null
    sandbox ??= options.sandbox === undefined ? runSandbox() : Promise.resolve(options.sandbox)
    const ran = await runToCheck(claimed.request, claimed.work, claimed.openings, keys, { ...options, sandbox: await sandbox }, options.signal)
    if (ran === 'unopened' || 'failed' in ran) return null
    const { opened, said, made } = ran
    return !equalBytes(said, claimed.said) || await delivers(opened, claimed.request, said, made, claimed.output) ? said : saidUndelivered()
  }
}

/** What a run came to. `made`: the nodes that it made and its output names, which have to be delivered with it. */
interface Checked { readonly opened: OpenedWork, readonly said: Uint8Array, readonly made: readonly string[] }

async function runToCheck(
  request: RunRequest, work: Uint8Array, openings: readonly Uint8Array[], keys: CheckerKeys, options: Running & { readonly sandbox: RunSandbox }, signal: AbortSignal | undefined,
): Promise<Checked | { readonly failed: RunRefusal } | 'unopened'> {
  if (request.maxFuel > (options.maxFuel ?? LEAF_COMMAND_FUEL)) return { failed: 'too_much' }
  const opened = await openToCheck(request, work, openings, keys)
  if (opened === null) return 'unopened'
  const ran = await options.sandbox.run(opened.work, {
    maxFuel: request.maxFuel, timeoutMs: options.timeoutMs ?? TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }), ...(options.known === undefined ? {} : { known: options.known }),
  })
  if ('failed' in ran) return ran
  const units = unitsOf(ran.output, request.maxFuel)
  if (units > request.maxFuel) return { failed: 'too_much' }
  return { opened, said: saidOf(opened.salt, resultOfRun(ran), units), made: ran.nodes.map(({ hash }) => hash) }
}

/** The work, by the first opening that holds: a false one counts as none. */
async function openToCheck(request: RunRequest, work: Uint8Array, openings: readonly Uint8Array[], keys: CheckerKeys): Promise<OpenedWork | null> {
  const open = async (key: Uint8Array | null): Promise<OpenedWork | null> => {
    try { return await openWorkWith(key, request, work, idOfRecord) } catch (error) {
      if (error instanceof RunFormatError) return null
      throw error
    }
  }
  if (!request.sealed) return open(null)
  for (const opening of openings) {
    for (const secretKey of keys.secretKeys) {
      const key = await readOpening(opening, runRequestId(request), keys.id, secretKey), opened = key === null ? null : await open(key)
      if (opened !== null) return opened
    }
  }
  return null
}

/** Whether what was delivered is the output that `said` stands for, with the content that the run made for it. */
async function delivers({ key, salt }: OpenedWork, request: RunRequest, said: Uint8Array, made: readonly string[], content: Uint8Array | null): Promise<boolean> {
  if (content === null) return false
  try {
    const { output, nodes } = await openOutput(key, runRequestId(request), content), cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
    const result = resultOfRun({ output, outputRoot: await outputRootOf(cas, output) })
    if (!equalBytes(saidOf(salt, result, unitsOf(output, request.maxFuel)), said)) return false
    const given = new Map(nodes.map(node => [node.hash, node]))
    for (const hash of made) {
      const node = given.get(hash)
      // This store is in memory, so what it refuses is the node
      if (node === undefined || await cas.put(base64ToBytes(node.base64), [...node.links], 'public').catch(() => null) !== hash) return false
    }
    return true
  } catch (error) {
    if (error instanceof RunFormatError) return false
    throw error
  }
}

// --- What both do --------------------------------------------------------------------------------

/** One thing to do and to say something about. */
interface Job {
  /** What names it among all that this journal has words about. */
  readonly id: readonly (string | boolean)[]
  readonly request: string
  readonly deadlineMs: number
  /** Throws where this device is at fault, and it is tried again. */
  run(signal: AbortSignal): Promise<Performed>
  send(word: RunWord, output: Uint8Array): Promise<void>
}

/** Follows each thing that is shown, each once, until `signal` or the end of what is shown. */
async function attend<T>(shown: AsyncIterable<T>, role: RunRole, options: Attending, jobOf: (item: T) => Job): Promise<void> {
  const { signal, slots = new RunSlots(), report = () => undefined } = options, words = new Words(options.journal)
  /** Those seen, until their deadline: a desk may show one again. */
  const seen = new Map<string, number>(), going = new Set<Promise<void>>()
  await words.forgetPassed(Date.now())
  try {
    for await (const item of shown) {
      if (signal.aborted) break
      for (const [key, deadlineMs] of seen) if (deadlineMs <= Date.now()) seen.delete(key)
      try {
        const job = jobOf(item), key = bytesToHex(sha256Sync(new TextEncoder().encode(canonicalJson([role, ...job.id]))))
        if (seen.has(key) || !(job.deadlineMs > Date.now())) continue
        seen.set(key, job.deadlineMs)
        const doing: Promise<void> = follow(job, key, role, words, slots, options).catch((error: unknown) => {
          if (signal.aborted) return
          report('run dropped', error)
          // The desk shows it again
          seen.delete(key)
        }).finally(() => going.delete(doing))
        going.add(doing)
      } catch (error) {
        // A malformed request is the desk's to keep away
        report('ask not understood', error)
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    await Promise.all(going)
  }
}

/** Carries out what `step` says, each effect after the other, until it is over. */
async function follow(job: Job, key: string, role: RunRole, words: Words, slots: RunSlots, { signal: ends, restMs = 1000, report = () => undefined }: Attending): Promise<void> {
  const done = new AbortController(), signal = AbortSignal.any([ends, done.signal])
  let output: Uint8Array = new Uint8Array(0), vain = 0
  const rest = () => sleep(Math.min(restMs * 4 ** vain++, 60_000), undefined, { signal })
  const run = async (tries: number): Promise<RunEvent> => {
    const { request } = job
    if (tries > 0) await rest()
    // What a checker was drawn for it owes, so it waits
    const free = await slots.take(signal, role === 'checker')
    if (free === null) return { type: 'failed', request, code: 'busy' }
    try {
      const performed = await job.run(signal)
      if (performed === 'unopened') return { type: 'unopened', request }
      if ('failed' in performed) return { type: 'failed', request, code: performed.failed }
      output = performed.output
      return { type: 'ran', request: performed.request, said: bytesToHex(performed.said) }
    } catch (error) {
      signal.throwIfAborted()
      report('run failed here', error)
      return { type: 'hitch', request }
    } finally {
      free()
    }
  }
  const attempt = async (what: string, doing: () => Promise<void>, good: 'kept' | 'sent', bad: 'unkept' | 'unsent'): Promise<RunEvent> => {
    try {
      await doing()
      vain = 0
      return { type: good }
    } catch (error) {
      signal.throwIfAborted()
      report(what, error)
      await rest()
      return { type: bad }
    }
  }
  const carryOut = (effect: RunEffect): Promise<RunEvent> => {
    if (effect.do === 'run') return run(effect.tries)
    const { word } = effect
    return effect.do === 'keep'
      ? attempt('word not kept', () => words.keep(key, job.deadlineMs, job.request, word, output), 'kept', 'unkept')
      : attempt('word not sent', () => job.send(word, output), 'sent', 'unsent')
  }
  // Of two that end at once the deadline is the later one: what the other brought is not used
  const past = deadline(job.deadlineMs, signal)
  past.catch(() => undefined)
  try {
    const kept = await words.get(key, job.request)
    if (kept !== null) output = kept.output
    let [state, effect]: readonly [RunState, RunEffect | null] = step(IDLE, { type: 'asked', request: job.request, kept: kept?.word ?? null }, role)
    while (state.phase !== 'over') {
      // Each effect is answered once, by its own event, so there always is a next one
      if (effect === null) throw new Error('RUN_EXECUTOR_STUCK')
      const doing = carryOut(effect)
      doing.catch(() => undefined)
      const event = await Promise.race([past, doing])
      ;[state, effect] = step(state, event, role)
    }
  } finally {
    done.abort()
  }
}

/** Resolves at this time, and rejects on `signal`. */
async function deadline(atMs: number, signal: AbortSignal): Promise<RunEvent> {
  // A timer holds no more than 2^31 ms
  for (let left = atMs - Date.now(); left > 0; left = atMs - Date.now()) await sleep(Math.min(left, 2 ** 31 - 1), undefined, { signal })
  return { type: 'past' }
}

/** So many runs at once. An executor refuses with `busy` what comes when so many wait. */
export class RunSlots {
  #free: number
  readonly #waiting: (() => void)[] = []
  readonly #most: number
  constructor(parallel = 1, waiting = 16) { this.#free = parallel; this.#most = waiting }

  /** Gives what frees the slot again, or null where too many wait. Rejects on `signal`. */
  async take(signal: AbortSignal, patient: boolean): Promise<(() => void) | null> {
    signal.throwIfAborted()
    if (this.#free > 0) this.#free -= 1
    else {
      if (!patient && this.#waiting.length >= this.#most) return null
      await new Promise<void>((resolve, reject) => {
        const mine = () => { signal.removeEventListener('abort', left); resolve() }
        const left = () => { this.#waiting.splice(this.#waiting.indexOf(mine), 1); reject(signal.reason as Error) }
        this.#waiting.push(mine)
        signal.addEventListener('abort', left, { once: true })
      })
    }
    // Whoever frees a slot hands it to the next one, so it is never counted as free in between
    return () => { const next = this.#waiting.shift(); if (next === undefined) this.#free += 1; else next() }
  }
}

const WORD_PREFIX = 'chronolog-run-word/v1/'
const WORD_INDEX = 'chronolog-run-words/v1'
/** How long a word stays after its deadline: a place may show what was said only later, and ask for it again. */
const WORD_KEPT_MS = 7 * 24 * 3_600_000

/** The words on disk, and when each can go. */
class Words {
  readonly #journal: RunJournal
  /** One write after the other: the index is read and written whole. */
  #turn: Promise<unknown> = Promise.resolve()
  constructor(journal: RunJournal) { this.#journal = journal }

  async get(key: string, request: string): Promise<{ word: RunWord, output: Uint8Array } | null> {
    const bytes = await this.#journal.get(WORD_PREFIX + key)
    if (bytes === null) return null
    const at = bytes.indexOf(10), kept = JSON.parse(new TextDecoder().decode(bytes.subarray(0, at))) as { request: string, word: RunWord }
    // The id of an ask names one request for good
    if (kept.request !== request) throw new Error('RUN_WORD_OF_ANOTHER_REQUEST')
    return { word: kept.word, output: bytes.slice(at + 1) }
  }

  async keep(key: string, deadlineMs: number, request: string, word: RunWord, output: Uint8Array): Promise<void> {
    const head = new TextEncoder().encode(JSON.stringify({ request, word }) + '\n'), bytes = new Uint8Array(head.length + output.length)
    bytes.set(head)
    bytes.set(output, head.length)
    // In the index first: an entry without a word harms nothing, and a word without an entry would stay for good
    await this.#index(index => ({ ...index, [key]: deadlineMs }))
    await this.#journal.put(WORD_PREFIX + key, bytes, { durability: 'strict' })
  }

  async forgetPassed(nowMs: number): Promise<void> {
    await this.#index(async index => {
      const passed = Object.keys(index).filter(key => index[key]! + WORD_KEPT_MS <= nowMs)
      for (const key of passed) await this.#journal.delete?.(WORD_PREFIX + key)
      return Object.fromEntries(Object.entries(index).filter(([key]) => !passed.includes(key)))
    })
  }

  #index(change: (index: Record<string, number>) => Record<string, number> | Promise<Record<string, number>>): Promise<void> {
    const done = this.#turn.then(async () => {
      const bytes = await this.#journal.get(WORD_INDEX)
      const next = await change(bytes === null ? {} : JSON.parse(new TextDecoder().decode(bytes)) as Record<string, number>)
      await this.#journal.put(WORD_INDEX, new TextEncoder().encode(JSON.stringify(next)), { durability: 'strict' })
    })
    this.#turn = done.catch(() => undefined)
    return done
  }
}
