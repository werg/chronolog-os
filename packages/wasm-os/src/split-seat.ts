// SPDX-License-Identifier: MIT
//! Takes a seat in the runs on hidden data for which this device is named (Chronolog's docs/PRIVATE_COMPUTE_PHASE2-4.md §5; docs/PRIVATE_RUNS.md here).
//!
//!   await serveSeats(groupsDesk(app, setup), { journal, sandbox, slots, signal })      // until `signal`
//!
//! Three seats compute on shares of the input, and none of them can read it alone. What one says to the others is `@chronolog/derivations/split`'s. This file
//! looks at the log, which is all that a seat acts on, makes the circuit again from the program that was asked for, and enters what came of it.
//!
//! - **Only what is final counts.** The output goes out after two seats said the same and that is final, and it is the one that they agreed on or none.
//! - **Nothing is lost by a restart.** Key, rounds and the sealed output are in the journal, and the seat goes on where the disk ends and says the same again.
//! - **A run goes by the keys of the time when it was asked.** With a new key, or after it left, a seat still does what was asked of it before.
//! - **One process to a journal:** `NativeBytesStore` sees to that.

import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { generateMlKemKeyPair, MLKEM_SEED_BYTES, type MlKemKeyPair } from '@chronolog/crypto'
import {
  dealingNames, forgetSplitSeat, giveSplitOutput, parseSplitRequest, reasonOf, seatEntry, splitRequestText, takeSplitSeat, workerEngine,
  type KeptSeat, type SplitEnd, type SplitEngine, type SplitReason, type SplitRequest, type SplitSeat, type SplitStore,
} from '@chronolog/derivations/split'
import { readRunWork, RunFormatError } from '@chronolog/derivations/runs'
import { equalBytes, hexToBytes, sha256Sync, type CborValue } from '@chronolog/peer-session/canonical'
import { base64ToBytes, bytesToBase64 } from './base64.ts'
import { RunEntryRefused } from './builders-desk.ts'
import type { RunSlots } from './executor.ts'
import { phaseOf, worthAgain, type GroupsDesk, type SplitStanding } from './groups-desk.ts'
import { concatBytes } from './internal/util.ts'
import { LEAF_COMMAND_FUEL } from './program-limits.ts'
import type { RunSandbox } from './run-sandbox.ts'
import { CircuitRefused, secretCompiler, type SecretCompiler } from './split-circuit.ts'
import { SplitSignals } from './split-signals.ts'

export interface ServeSeatsOptions {
  /** The keys of this device's seat and what it keeps of its runs. */
  readonly journal: SplitStore
  /** Offers another key. The old one stays on the disk until no run needs it. */
  readonly newKey?: boolean
  readonly signal: AbortSignal
  readonly sandbox: RunSandbox
  /** How many programs are compiled at once. */
  readonly slots: RunSlots
  /** Whose machine this is. Seats that say the same name are seen to do so; nobody checks it. */
  readonly provider?: string
  /** The most fuel that compiling a program may take. */
  readonly maxFuel?: number
  /** The most bytes that one run may make this seat send. */
  readonly maxTraffic?: number
}

/** 1 GiB. */
export const SEAT_TRAFFIC = 2 ** 30
/** Runs in which this device computes at once. Each has to keep up with its others. */
const MOST_RUNS = 8
/** After so long without an answer of another seat it is asked again. Through a service a message takes its time. */
const ASK_AGAIN_MS = 3_000
/** After a quarter of the time for a run, and no sooner than this, a silent seat is missed. Each of them compiles first, some more slowly. */
const LEAST_WAIT_MS = 120_000
/** After an error of this device, and before the same is tried again. */
const REST_MS = 10_000
/** A seat that tells the others that it stopped also says why in the log. Only after this time do they say that they heard it. */
const TOLD_MS = 60_000
/** Before a seat asks for another attempt, times its place: the asker comes first, and then one seat after the other. */
const REDO_MS = 15_000
/** How long after the time of a run its output can still be given, and the others be told what they lack. */
const KEPT_MS = 24 * 3_600_000

/** Serves as a seat until `signal`. */
export async function serveSeats(desk: GroupsDesk, options: ServeSeatsOptions): Promise<void> {
  const { app, report } = desk, { journal, signal, provider } = options
  if (!app.signals.canSend) throw new Error('SPLIT_SIGNALS_UNAVAILABLE: this device may send no live signals in this log, and seats talk to each other by them')
  const keys = await SeatKeys.open(journal, options.newKey === true), ended = new AbortController(), ends = AbortSignal.any([signal, ended.signal])
  const ways = new SplitSignals(desk, ends), engine = new EngineThread(), kept = await KeptRuns.open(journal)
  const house: House = { desk, options, keys, ways, engine, kept, compiler: await secretCompiler(options.sandbox), ends, computing: new Set() }
  const runs = new Map<string, RunAtSeat>(), passedOver = new Set<string>()
  const heard = ways.listen().finally(() => { ended.abort() })
  void heard.catch(() => undefined)
  let offered = false
  try {
    for await (const _ of desk.passes(ends)) {
      try {
        const ids = await desk.requests()
        if (ids === null) continue
        if (!offered) {
          await offer(desk, keys.newest, provider)
          offered = true
        }
        const there = new Set(ids)
        for (const id of passedOver) if (!there.has(id)) passedOver.delete(id)
        // Those that the log has no more, also where this device was off when they went
        for (const id of new Set([...runs.keys(), ...kept.ids()])) if (!there.has(id)) {
          let run = runs.get(id)
          if (run === undefined) runs.set(id, run = new RunAtSeat(house, id))
          run.gone()
          if (run.settled) runs.delete(id)
        }
        for (const id of ids) {
          if (passedOver.has(id)) continue
          const standing = await desk.standing(id)
          if (standing === null || !standing.seats.includes(app.id)) { passedOver.add(id); continue }
          let run = runs.get(id)
          if (run === undefined) runs.set(id, run = new RunAtSeat(house, id))
          run.look(standing)
          if (run.settled) {
            runs.delete(id)
            passedOver.add(id)
          }
        }
        await dropOldKeys(house, passedOver)
      } catch (error) {
        // The network, or this device: the next pass looks again
        if (!signal.aborted) report('requests not read', error)
      }
    }
  } finally {
    ended.abort()
    await Promise.allSettled([...runs.values()].map(run => run.stop()))
    await engine.close()
  }
  await heard
}

/** No more runs are asked of this device. Those that were go on, if it does. */
export const leaveSeats = (desk: GroupsDesk): Promise<void> => desk.enter('split.leave.' + globalThis.crypto.randomUUID(), ['leave'])

async function offer(desk: GroupsDesk, key: Uint8Array, name: string | undefined): Promise<void> {
  const provider = name === undefined ? null : sha256Sync(new TextEncoder().encode(name)), mine = await desk.seat(desk.app.id)
  if (mine !== null && equalBytes(mine.key, key) && (provider === null ? mine.provider === null : mine.provider !== null && equalBytes(provider, mine.provider))) return
  await desk.enter('split.serve.' + globalThis.crypto.randomUUID(), ['serve', key, provider])
}

// --- What is on disk -------------------------------------------------------------------------------

const KEYS = 'chronolog-split-keys/v1', RUNS = 'chronolog-split-runs/v1', CIRCUIT = 'chronolog-split-circuit/v1/'

/** The seat's ML-KEM keys, made for this and used for nothing else. The newest is the one that is offered. Dealings are sealed to the key of the time when a run was asked, and the journal of that run under it. */
class SeatKeys {
  readonly #journal: SplitStore
  /** The newest comes last. */
  #pairs: readonly MlKemKeyPair[]
  private constructor(journal: SplitStore, pairs: readonly MlKemKeyPair[]) {
    this.#journal = journal
    this.#pairs = pairs
  }
  static async open(journal: SplitStore, another: boolean): Promise<SeatKeys> {
    const kept = await journal.get(KEYS) ?? new Uint8Array(0)
    const keys = new SeatKeys(journal, Array.from({ length: kept.length / MLKEM_SEED_BYTES }, (_, i) => generateMlKemKeyPair(kept.slice(i * MLKEM_SEED_BYTES, (i + 1) * MLKEM_SEED_BYTES))))
    // On disk before it is offered: what is sealed to a key that is gone can't be opened by anybody
    if (another || keys.#pairs.length === 0) await keys.#keep([...keys.#pairs, generateMlKemKeyPair()])
    return keys
  }
  get newest(): Uint8Array { return this.#pairs.at(-1)!.publicKey }
  get several(): boolean { return this.#pairs.length > 1 }
  /** Null where this disk doesn't have it. */
  secretOf(key: Uint8Array): Uint8Array | null { return this.#pairs.find(({ publicKey }) => equalBytes(publicKey, key))?.secretKey ?? null }
  /** Forgets all but the newest and those that are still `used`. */
  async dropBut(used: readonly Uint8Array[]): Promise<void> {
    const left = this.#pairs.filter(({ publicKey }, i) => i === this.#pairs.length - 1 || used.some(key => equalBytes(key, publicKey)))
    if (left.length < this.#pairs.length) await this.#keep(left)
  }
  async #keep(pairs: readonly MlKemKeyPair[]): Promise<void> {
    await this.#journal.put(KEYS, concatBytes(pairs.map(({ secretKey }) => secretKey)), { durability: 'strict' })
    this.#pairs = pairs
  }
}

/** Old keys go once the log has the newest one and nothing that was asked before needs them. */
async function dropOldKeys({ desk, keys, kept }: House, done: ReadonlySet<string>): Promise<void> {
  if (!keys.several) return
  // First the offer and then the requests: whatever is asked after the offer is asked with its key
  const mine = await desk.seat(desk.app.id)
  if (mine === null || !equalBytes(mine.key, keys.newest)) return
  const ids = await desk.requests()
  if (ids === null) return
  const used = await Promise.all(ids.filter(id => !done.has(id)).map(id => desk.keys(id)))
  await keys.dropBut([...kept.keys(), ...used.flatMap(each => each ?? [])])
}

/** A run that this device agreed to. Its circuit was made here. */
interface KeptRun { readonly request: SplitRequest, readonly circuit: Uint8Array, readonly seatKeys: readonly Uint8Array[] }

/** Which runs there are on this disk, so that what was kept of them can go. Nothing of it is secret. */
class KeptRuns {
  readonly #journal: SplitStore
  readonly #runs: Map<string, { readonly request: string, readonly seatKeys: readonly string[] }>
  #turn: Promise<unknown> = Promise.resolve()
  private constructor(journal: SplitStore, runs: Record<string, { request: string, seatKeys: string[] }>) {
    this.#journal = journal
    this.#runs = new Map(Object.entries(runs))
  }
  static async open(journal: SplitStore): Promise<KeptRuns> {
    const bytes = await journal.get(RUNS)
    return new KeptRuns(journal, bytes === null ? {} : JSON.parse(new TextDecoder().decode(bytes)) as Record<string, { request: string, seatKeys: string[] }>)
  }
  ids(): string[] { return [...this.#runs.keys()] }
  /** Those of all seats in them. */
  keys(): Uint8Array[] { return [...this.#runs.values()].flatMap(run => run.seatKeys.map(key => base64ToBytes(key))) }
  async get(id: string): Promise<KeptRun | null> {
    const run = this.#runs.get(id), circuit = run === undefined ? null : await this.#journal.get(CIRCUIT + id)
    return run === undefined || circuit === null ? null : { request: parseSplitRequest(base64ToBytes(run.request)), circuit, seatKeys: run.seatKeys.map(key => base64ToBytes(key)) }
  }
  async keep(id: string, { request, circuit, seatKeys: keys }: KeptRun): Promise<void> {
    // Listed first, so nothing stays on the disk that isn't in the list
    this.#runs.set(id, { request: bytesToBase64(splitRequestText(request)), seatKeys: keys.map(key => bytesToBase64(key)) })
    await this.#write()
    await this.#journal.put(CIRCUIT + id, circuit, { durability: 'strict' })
  }
  async drop(id: string): Promise<void> {
    if (!this.#runs.has(id)) return
    await this.#journal.delete(CIRCUIT + id)
    this.#runs.delete(id)
    await this.#write()
  }
  #write(): Promise<void> {
    const next = this.#turn.then(() => this.#journal.put(RUNS, new TextEncoder().encode(JSON.stringify(Object.fromEntries(this.#runs))), { durability: 'strict' }))
    this.#turn = next.catch(() => undefined)
    return next
  }
}

// --- The engine ------------------------------------------------------------------------------------

/** The engine in a thread of its own, for all runs, since a step can take seconds. If it dies, the next one who asks gets a new one, and each seat starts anew from its disk. */
class EngineThread {
  #running: { readonly worker: Worker, readonly engine: SplitEngine } | null = null
  get(): SplitEngine {
    if (this.#running !== null) return this.#running.engine
    const worker = new Worker(fileURLToPath(import.meta.resolve('@chronolog/derivations/split/worker'))), running = { worker, engine: workerEngine(worker) }
    worker.on('exit', () => { if (this.#running === running) this.#running = null })
    this.#running = running
    return running.engine
  }
  async close(): Promise<void> { await this.#running?.worker.terminate() }
}

// --- One run -------------------------------------------------------------------------------------------

interface House {
  readonly desk: GroupsDesk
  readonly options: ServeSeatsOptions
  readonly keys: SeatKeys
  readonly ways: SplitSignals
  readonly engine: EngineThread
  readonly kept: KeptRuns
  readonly compiler: SecretCompiler
  readonly ends: AbortSignal
  /** The runs in which this device computes now. */
  readonly computing: Set<string>
}
interface Sitting { readonly attempt: number, readonly run: KeptRun, readonly seat: SplitSeat, end: SplitEnd | null, endedAt: number, readonly over: Promise<void> }

/** A seat says no, with one of the program's words. */
class SeatRefuses extends Error {
  readonly why: SplitReason
  constructor(why: SplitReason, detail: string) {
    super(`SPLIT_SEAT_REFUSES: ${why}: ${detail}`)
    this.name = 'SeatRefuses'
    this.why = why
  }
}

/** What the log has to hear of an error, or null where it is this device's own and passes. */
const refusalIn = (error: unknown): SplitReason | null =>
  error instanceof SeatRefuses || error instanceof CircuitRefused ? error.why : error instanceof RunFormatError ? 'incomplete' : reasonOf(error)

/** What this device does for one request. One step at a time: each looks at what stands in the log, does what comes next, and the next look goes on from there. */
class RunAtSeat {
  readonly #house: House
  readonly #id: string
  readonly #key: Uint8Array
  #latest: SplitStanding | null = null
  #doing: Promise<void> | null = null
  #restsUntil = 0
  #sitting: Sitting | null = null
  /** The attempt about which this device said its word. */
  #said = -1
  #gave = false
  /** When this device saw that the attempt went wrong. */
  #wrong: { readonly attempt: number, readonly at: number } | null = null
  /** Nothing is left to do, and nothing of it is on the disk. */
  settled = false

  constructor(house: House, id: string) {
    this.#house = house
    this.#id = id
    this.#key = hexToBytes(id)
  }

  look(standing: SplitStanding): void {
    this.#latest = standing
    this.#do(() => this.#next(standing))
  }
  /** The log has the request no more. */
  gone(): void {
    this.#latest = null
    this.#do(async () => {
      await this.#leave()
      await this.#settle()
    })
  }
  #do(step: () => Promise<void>): void {
    if (this.#doing !== null || this.settled || this.#house.ends.aborted || performance.now() < this.#restsUntil) return
    this.#doing = step().catch((error: unknown) => {
      if (this.#house.ends.aborted) return
      this.#restsUntil = performance.now() + REST_MS
      this.#house.desk.report(`run ${this.#id} at this seat`, error)
    }).finally(() => { this.#doing = null })
  }
  /** The process ends, and the run goes on with the next one. */
  async stop(): Promise<void> {
    await this.#doing
    await this.#leave()
  }

  async #next(now: SplitStanding): Promise<void> {
    const { attempt } = now, phase = phaseOf(now), place = now.seats.indexOf(this.#house.desk.app.id)
    if (this.#sitting !== null && this.#sitting.attempt !== attempt) await this.#leave()
    if (phase === 'agreed') return this.#agreed(now, place)
    if (phase === 'failed' || phase === 'late') {
      await this.#leave()
      return this.#again(now, place)
    }
    if (now.words[place] != null || this.#said === attempt) return
    try {
      const run = await this.#vetted()
      if (phase === 'deals') return
      if (this.#sitting === null) await this.#sit(run, now)
      else await this.#report(this.#sitting)
    } catch (error) {
      const why = refusalIn(error)
      if (why === null) throw error
      this.#house.desk.report(`run ${this.#id} refused`, error)
      await this.#refuse(attempt, why)
    }
  }

  /** The run, once this device has seen for itself what it is asked to compute. */
  async #vetted(): Promise<KeptRun> {
    const { desk, options, keys, kept, compiler, engine, ends } = this.#house, had = await kept.get(this.#id)
    if (had !== null) return had
    const request = await desk.request(this.#id), maxFuel = options.maxFuel ?? LEAF_COMMAND_FUEL
    if (request.maxFuel > maxFuel) throw new SeatRefuses('too_much', `compiling may take ${request.maxFuel} units of fuel`)
    const all = await desk.keys(this.#id)
    // The request is final, so they are there
    if (all === null) throw new Error('SPLIT_KEYS_MISSING')
    if (keys.secretOf(all[request.runs.group.named.indexOf(desk.app.id)]!) === null) throw new SeatRefuses('unreadable', 'it was asked with a key of this seat that this disk doesn\'t have')
    const content = await desk.content(request.work)
    if (content === null) throw new SeatRefuses('incomplete', 'the program can\'t be had')
    const free = await options.slots.take(ends, false)
    if (free === null) throw new SeatRefuses('busy', 'too many programs wait here')
    let circuit: Uint8Array
    try { circuit = await compiler.circuitOf(readRunWork(content), request.run, { maxFuel: request.maxFuel, signal: ends }) } finally { free() }
    // Compared by name, so the one that the log has needn't be fetched
    if (await desk.store(circuit) !== request.circuit) throw new SeatRefuses('other_circuit', 'the program gives another circuit than was asked for')
    const { bytes } = await engine.get().cost(circuit), most = options.maxTraffic ?? SEAT_TRAFFIC
    if (bytes > BigInt(most)) throw new SeatRefuses('too_much', `it takes ${bytes} bytes from each seat`)
    const run = { request, circuit, seatKeys: all }
    await kept.keep(this.#id, run)
    return run
  }

  /** This seat in one attempt, as the disk knows it. */
  #seatIn({ request, circuit, seatKeys }: KeptRun, attempt: number): KeptSeat {
    const { desk, options, keys } = this.#house, place = request.runs.group.named.indexOf(desk.app.id), secretKey = keys.secretOf(seatKeys[place]!)
    // It stays as long as such a run is kept
    if (secretKey === null) throw new Error('SPLIT_KEY_MISSING')
    return { run: { request, attempt, circuit }, place, secretKey, store: options.journal }
  }

  /** Takes the seat, or goes on in it after a restart. */
  async #sit(run: KeptRun, { attempt, owners, dealtMs, deadlineMs }: SplitStanding): Promise<void> {
    const { desk, ways, engine, computing } = this.#house
    const dealings = await Promise.all(owners.map(async (_, owner) => {
      const dealt = await desk.dealt(this.#id, attempt, owner)
      // It is final that all have dealt, so the row is there
      if (dealt === null) throw new Error('SPLIT_DEALING_MISSING')
      const dealing = await desk.content(dealt.file)
      if (dealing === null) throw new SeatRefuses('incomplete', 'a dealing can\'t be had')
      // The log goes by these names, so a key that serves twice shows there
      if (!dealingNames(dealing).every((name, i) => equalBytes(name, dealt.names[i]!))) throw new SeatRefuses('unreadable', 'a dealing names other keys than its entry')
      return dealing
    }))
    if (computing.size >= MOST_RUNS) throw new SeatRefuses('busy', 'this device computes in too many runs')
    const seat = takeSplitSeat({
      ...this.#seatIn(run, attempt), seatKeys: run.seatKeys, dealings, carrier: ways.among(run.request.runs.group.named), engine: engine.get(), againMs: ASK_AGAIN_MS,
      waitMs: Math.max(LEAST_WAIT_MS, (deadlineMs - dealtMs!) / 4),
    })
    computing.add(this.#id)
    const ended = (end: SplitEnd) => {
      computing.delete(this.#id)
      sitting.end = end
      sitting.endedAt = performance.now()
    }
    const failed = (error: unknown) => {
      computing.delete(this.#id)
      if (this.#sitting !== sitting) return
      // Nothing is lost on the disk, so it is taken again. What can't be right at all is said in the log then
      this.#sitting = null
      this.#restsUntil = performance.now() + REST_MS
      if (!this.#house.ends.aborted) desk.report(`run ${this.#id} at this seat`, error)
      const why = refusalIn(error)
      if (why !== null) void this.#refuse(attempt, why).catch((cause: unknown) => { desk.report(`run ${this.#id} at this seat`, cause) })
    }
    const sitting: Sitting = { attempt, run, seat, end: null, endedAt: 0, over: seat.done.then(ended, failed) }
    this.#sitting = sitting
    // What it came to goes into the log at once
    void sitting.over.then(() => { if (this.#sitting === sitting && this.#latest !== null) this.look(this.#latest) })
  }

  /** Enters what came of the computing. */
  async #report({ attempt, run, end, endedAt }: Sitting): Promise<void> {
    if (end === null) return
    // Whoever stopped says in the log why, and one word ends the attempt
    if (end.ended === 'stopped' && end.why === 'told' && performance.now() - endedAt < TOLD_MS) return
    await this.#say(attempt, seatEntry(this.#seatIn(run, attempt).run, end))
  }

  #refuse(attempt: number, why: SplitReason): Promise<void> { return this.#say(attempt, ['fail', this.#key, BigInt(attempt), why]) }
  async #say(attempt: number, entry: readonly ['done' | 'fail' | 'gone', ...CborValue[]]): Promise<void> {
    await this.#enter(`word not taken in run ${this.#id}`, this.#house.desk.enter(`split.${entry[0]}.${this.#id}.${attempt}`, entry))
    this.#said = attempt
  }
  /** What the log says no to stays as it is: another seat was faster, or the time is up. */
  async #enter(what: string, entering: Promise<void>): Promise<void> {
    try { await entering } catch (error) {
      if (!(error instanceof RunEntryRefused)) throw error
      if (error.code !== 'over') this.#house.desk.report(what, error)
    }
  }

  /** Two said the same. This device gives its part, and stays until the others have given theirs: one may still lack a message. */
  async #agreed(now: SplitStanding, place: number): Promise<void> {
    const { desk, kept } = this.#house, run = await kept.get(this.#id)
    if (run !== null && now.given[place] === null && !this.#gave) {
      const given = await giveSplitOutput(this.#seatIn(run, now.attempt), now.agreed)
      if (given !== null) {
        const ref = await desk.store(given.output)
        await this.#enter(`output not taken in run ${this.#id}`, desk.enter(`split.give.${this.#id}`, ['give', this.#key], [ref]))
        this.#gave = true
      } else if (this.#sitting === null) await this.#sit(run, now)
      // It computed to its end, and the other two agreed on something else
      else if (this.#sitting.end !== null) this.#gave = true
    }
    if (now.given.includes(null) && run !== null && now.atMs <= now.deadlineMs + KEPT_MS) return
    await this.#leave()
    await this.#settle()
  }

  /** The attempt went wrong. Somebody asks for the next one, if the request allows it and it may go better. */
  async #again(now: SplitStanding, place: number): Promise<void> {
    const { attempt, redos, atMs, deadlineMs } = now
    if (attempt >= redos || atMs > deadlineMs + KEPT_MS) return this.#settle()
    if (!worthAgain(now)) return
    if (this.#wrong?.attempt !== attempt) this.#wrong = { attempt, at: performance.now() }
    if (performance.now() - this.#wrong.at < REDO_MS * (place + 1)) return
    await this.#enter(`no other attempt of run ${this.#id}`, this.#house.desk.again(now))
  }

  async #leave(): Promise<void> {
    const sitting = this.#sitting
    if (sitting === null) return
    this.#sitting = null
    sitting.seat.close()
    await sitting.over
    this.#house.computing.delete(this.#id)
  }
  async #settle(): Promise<void> {
    await this.#forget()
    this.settled = true
  }
  /** Only where no attempt can go on: one that is begun again afterwards has another seed. */
  async #forget(): Promise<void> {
    const { kept } = this.#house, run = await kept.get(this.#id)
    if (run !== null) for (let attempt = 0; attempt <= run.request.runs.redos; attempt++) await forgetSplitSeat(this.#seatIn(run, attempt))
    await kept.drop(this.#id)
  }
}
