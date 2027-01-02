// SPDX-License-Identifier: MIT
//! Has three named members run a program on hidden data that none of them can read alone (Chronolog's docs/PRIVATE_COMPUTE_PHASE2-4.md §5; docs/PRIVATE_RUNS.md here).
//!
//!   const id = await askPrivate(desk, program, hidden, { seats: ['a', 'b', 'c'], compiler, asks, confirm })
//!   const { values } = await collectPrivate(desk, id, { asks })                       // also after a restart
//!   await forgetPrivate(desk, asks, id)
//!
//! **Nothing here takes another way by itself.** With fewer seats, or with others than were named, the program isn't run. Who can read the input together is said
//! with their names before anything is dealt. The input is dealt once for each attempt that is allowed, and then it is nowhere on this device's disk.

import { generateMlKemKeyPair } from '@chronolog/crypto'
import {
  circuitShape, dealingNames, openSplitOutput, parseSplitRequest, sealDealing, splitDraftId, splitEngine, SplitFormatError, splitRequest, splitRequestId, splitRequestText, type SplitDraft,
  type SplitReason,
} from '@chronolog/derivations/split'
import { equalBytes, hexToBytes } from '@chronolog/peer-session/canonical'
import { base64ToBytes, bytesToBase64 } from './base64.ts'
import { hashOfRef } from './batch-topic.ts'
import { RunEntryRefused } from './builders-desk.ts'
import type { RunJournal } from './executor.ts'
import { phaseOf, worthAgain, type GroupsDesk, type SeatOffer, type SplitStanding } from './groups-desk.ts'
import { LEAF_COMMAND_FUEL } from './program-limits.ts'
import { devicesOf, FINAL_MS, pathLine, RunOnError, shownIn, type RunPath } from './run-on.ts'
import { CircuitRefused, type SecretCompiler, type SecretProgram } from './split-circuit.ts'

// --- Numbers as they lie in a file ---------------------------------------------------------------

const bytesIn = (widths: readonly number[]): number => widths.reduce((sum, width) => sum + width / 8, 0)

/** Numbers of these widths as they lie in `bytes`, each with its lowest byte first. */
export function numbersIn(bytes: Uint8Array, widths: readonly number[]): bigint[] {
  let at = 0
  return widths.map(width => {
    let value = 0n
    for (let i = width / 8 - 1; i >= 0; i--) value = value << 8n | BigInt(bytes[at + i]!)
    at += width / 8
    return value
  })
}
/** The other way round. */
export const bytesOfNumbers = (values: readonly bigint[], widths: readonly number[]): Uint8Array =>
  Uint8Array.from(values.flatMap((value, n) => Array.from({ length: widths[n]! / 8 }, (_, i) => Number(value >> BigInt(8 * i) & 0xffn))))

// --- What is kept until the output is here ---------------------------------------------------------

interface KeptPrivate {
  readonly v: 1
  readonly logId: string
  readonly topic: string
  readonly askedMs: number
  /** All in base64. `reply` opens the outputs, and nothing else here can. */
  readonly request: string
  readonly reply: string
  /** What may not be in the log yet. None of it can be read here: the input is in the dealings, sealed to the seats. */
  readonly unsent: { readonly work: string, readonly circuit: string, readonly dealings: readonly string[] } | null
}
const KEPT = 'chronolog-run-private-'
const keep = (asks: RunJournal, id: string, kept: KeptPrivate) => asks.put(KEPT + id, new TextEncoder().encode(JSON.stringify(kept)), { durability: 'strict' })

// --- Asking --------------------------------------------------------------------------------------

export interface AskPrivateOptions {
  /** Three key ids, or account ids of members who take seats. */
  readonly seats: readonly string[]
  readonly compiler: SecretCompiler
  /** Where what is needed to read the output is kept: `askFiles` of `run-on.ts`. */
  readonly asks: RunJournal
  /** Shown who can read what, before anything is dealt or sent. Only `true` goes on. */
  readonly confirm: (readers: readonly string[]) => boolean | Promise<boolean>
  /** How often it is tried again where a seat fails: twice unless said otherwise, 7 times at most. */
  readonly redos?: number
  /** For compiling the program, here and at each seat. */
  readonly maxFuel?: number
  readonly path?: RunPath
  readonly signal?: AbortSignal
}

/** Deals the hidden input to three members and asks them to run the program. Gives the request's id once the log took it. Throws `RunOnError` where it isn't sent. */
export async function askPrivate(desk: GroupsDesk, program: SecretProgram, hidden: Uint8Array, options: AskPrivateOptions): Promise<string> {
  const { app } = desk, { compiler, asks, redos = 2, maxFuel = LEAF_COMMAND_FUEL, signal = new AbortController().signal } = options
  if (!Number.isInteger(redos) || redos < 0 || redos > 7) throw new RunOnError('RUN_REDOS_INVALID', 'it can be tried again up to 7 times')
  const { runMs } = await untilFinal(desk, signal)
  const named = await seatsNamed(desk, options.seats), ids = named.map(([id]) => id)

  // Compiled before anybody is asked: a program that isn't fit for hidden data shows here
  const { work, bytes, runId } = await compiler.workOf(program, maxFuel)
  let circuit: Uint8Array
  try { circuit = await compiler.circuitOf(work, runId, { maxFuel, signal }) } catch (error) {
    if (!(error instanceof CircuitRefused)) throw error
    throw new RunOnError('RUN_PROGRAM_UNFIT', `the program can't be run on hidden data: ${error.message}`, { cause: error })
  }
  const { inputs, outputs } = circuitShape(circuit)
  if (hidden.length !== bytesIn(inputs)) throw new RunOnError('RUN_INPUT_INVALID', `the program takes ${bytesIn(inputs)} bytes of hidden input, and this has ${hidden.length}`)
  if (outputs.length > MOST_OUTPUTS) throw new RunOnError('RUN_OUTPUT_INVALID', `${outputs.length} numbers would come out, and it can be ${MOST_OUTPUTS} at most`)
  const cost = await (await splitEngine()).cost(circuit)

  if (await options.confirm(readersOf(desk, named, { redos, runMs, bytes: cost.bytes, rounds: cost.rounds, path: options.path })) !== true) throw new RunOnError('RUN_NOT_CONFIRMED', 'nothing was sent')

  const reply = generateMlKemKeyPair(), circuitRef = await desk.store(circuit)
  const draft: SplitDraft = {
    run: runId, sealed: false, maxFuel, circuit: circuitRef, gives: [inputs.length], reply: bytesToBase64(reply.publicKey),
    runs: { mode: 'split', scheme: 'rep3-v1', group: { named: ids }, redos, owners: [app.id], opens: outputs.map((_, n) => ({ name: `out${n}`, to: 'reply' as const })) },
  }
  const request = splitRequest(draft, await desk.store(bytes)), id = splitRequestId(request), values = numbersIn(hidden, inputs), dealings: string[] = []
  // For every attempt now, so this device may be off later. Each has keys of its own: with the same ones a seat would learn more from two
  for (let attempt = 0; attempt <= redos; attempt++) dealings.push(bytesToBase64(await sealDealing({ draft: splitDraftId(draft), owner: app.id, attempt }, inputs, values, named.map(([, { key }]) => key))))
  const kept: KeptPrivate = {
    v: 1, logId: app.logId, topic: desk.topic, askedMs: Date.now(), request: bytesToBase64(splitRequestText(request)), reply: bytesToBase64(reply.secretKey),
    unsent: { work: bytesToBase64(bytes), circuit: bytesToBase64(circuit), dealings },
  }
  // On disk before it is asked: without the key nobody can read what comes back
  await keep(asks, id, kept)
  try { await send(desk, asks, id, kept) } catch (error) {
    if (error instanceof RunOnError && error.over) await asks.delete?.(KEPT + id)
    throw error
  }
  return id
}
/** So many a request can open. */
const MOST_OUTPUTS = 16

const NOT_ASKED: Readonly<Record<string, string>> = {
  author: 'this device may not ask for such runs', seat: 'one of the three doesn\'t serve any more', below: 'this log asks for more protection than these three give', full: 'there are too many open requests',
  opens: 'some of the output would go to somebody else than this device, and no seat does that yet',
}

/** Enters what may not be in the log yet. After a stop in the middle the same entries go out again, and count once. */
async function send(desk: GroupsDesk, asks: RunJournal, id: string, kept: KeptPrivate): Promise<KeptPrivate> {
  if (kept.unsent === null) return kept
  const { work, circuit, dealings } = kept.unsent, key = hexToBytes(id)
  const contents = [await desk.store(base64ToBytes(work)), await desk.store(base64ToBytes(circuit))]
  try { await desk.enter(`split.ask.${id}`, ['ask', base64ToBytes(kept.request)], contents) } catch (error) {
    if (!(error instanceof RunEntryRefused)) throw error
    throw new RunOnError('RUN_REQUEST_REFUSED', `the log doesn't take the request: ${NOT_ASKED[error.code] ?? error.code}. The input was not sent`, { over: true, cause: error })
  }
  for (const [attempt, text] of dealings.entries()) {
    const dealing = base64ToBytes(text), file = await desk.store(dealing)
    try { await desk.enter(`split.deal.${id}.${attempt}`, ['deal', key, BigInt(attempt), dealingNames(dealing), hashOfRef(file)], [file]) } catch (error) {
      if (!(error instanceof RunEntryRefused)) throw error
      // Too late for this attempt, say. What becomes of the request the log tells
      desk.report(`dealing for attempt ${attempt} not taken`, error)
    }
  }
  const sent = { ...kept, unsent: null }
  await keep(asks, id, sent)
  return sent
}

async function untilFinal(desk: GroupsDesk, signal: AbortSignal): Promise<{ readonly runMs: number }> {
  const until = Date.now() + FINAL_MS
  for await (const _ of desk.passes(signal)) {
    const times = await desk.times()
    if (times !== null) return times
    if (Date.now() > until) break
  }
  throw new RunOnError('RUN_LOG_NOT_FINAL', `nothing of "${desk.topic}" is final here, so nobody can be asked. Does this log have that topic?`)
}

/** The three who are meant, in the order in which they were named. */
async function seatsNamed(desk: GroupsDesk, names: readonly string[]): Promise<readonly (readonly [string, SeatOffer])[]> {
  const { app } = desk
  if (names.length !== 3) throw new RunOnError('RUN_SEATS_INVALID', `it takes three members, and ${names.length} ${names.length === 1 ? 'was' : 'were'} named`)
  const seats: (readonly [string, SeatOffer])[] = []
  for (const name of names) {
    const serving: (readonly [string, SeatOffer])[] = []
    for (const id of devicesOf(app, name)) {
      const offer = await desk.seat(id)
      if (offer !== null) serving.push([id, offer])
    }
    const [seat, ...more] = serving
    if (seat === undefined) throw new RunOnError('RUN_SEAT_UNKNOWN', `${name} doesn't take seats in this log`)
    if (more.length > 0) throw new RunOnError('RUN_SEAT_AMBIGUOUS', `several devices of ${name} take seats. Name one by its key id: ${serving.map(([id]) => id).join(', ')}`)
    if (seat[0] === app.id) throw new RunOnError('RUN_SEAT_SELF', 'that is this device. Name three others')
    seats.push(seat)
  }
  const accounts = new Map(app.members().map(({ principalHex, accountId }) => [String(principalHex), accountId]))
  // One person with two seats reads the input alone
  const people = seats.map(([id]) => accounts.get(id) ?? id)
  if (new Set(people).size !== people.length) throw new RunOnError('RUN_SEATS_INVALID', 'two of the seats belong to the same account, which could read the input alone')
  return seats
}

/** Who will be able to read what, in lines for a person. */
function readersOf({ app, visibility }: GroupsDesk, seats: readonly (readonly [string, SeatOffer])[], { redos, runMs, bytes, rounds, path }: { readonly redos: number, readonly runMs: number, readonly bytes: bigint, readonly rounds: bigint, readonly path: RunPath | undefined }): string[] {
  const named = shownIn(app), [a, b, c] = seats.map(([id]) => named(id)), pairs = [[0, 1], [0, 2], [1, 2]] as const
  const provider = (place: number) => seats[place]![1].provider, together = pairs.filter(([x, y]) => provider(x) !== null && provider(y) !== null && equalBytes(provider(x)!, provider(y)!))
  return [
    `${a}, ${b} and ${c} run it together on shares of your input. None of them alone can read the input or the output.`,
    `ANY TWO OF THEM TOGETHER CAN: ${a} with ${b}, ${a} with ${c}, or ${b} with ${c}. You would not notice.`,
    ...together.map(([x, y]) => `${named(seats[x]![0])} and ${named(seats[y]![0])} say that their machines are with the same provider, who could then read it alone.`),
    `${visibility === 'public' ? 'Everybody' : 'Every reader of this log'} sees the program, its public input, how many hidden numbers go in and come out, whom you asked and when.`,
    `If one of them lies, you get the right output or none. It is tried again up to ${redos} times, with the same three. Each of them has ${runMs / 60_000} minutes for an attempt.`,
    `Each of them sends about ${megabytes(bytes)} to the others, in ${rounds} rounds.`,
    'The protocol and its code are new, and nobody outside the project has reviewed them.',
    pathLine(path),
  ]
}
const megabytes = (bytes: bigint): string => bytes < 1_000_000n ? `${Math.ceil(Number(bytes) / 1_000)} kB` : `${Math.ceil(Number(bytes) / 1_000_000)} MB`

// --- Getting the output --------------------------------------------------------------------------

export interface CollectPrivateOptions {
  readonly asks: RunJournal
  readonly signal?: AbortSignal
  /** Told in words what it waits for. */
  readonly note?: (text: string) => void
}
export interface CollectedPrivate {
  readonly request: string
  readonly seats: readonly string[]
  /** Which attempt it was, from 0 on. */
  readonly attempt: number
  readonly values: readonly bigint[]
  /** The same numbers as the program left them in its memory. */
  readonly output: Uint8Array
}

/** After the seats agreed: how long two parts of the output that fit together are waited for. */
const GIVE_MS = 10 * 60_000

/** Waits for the output of a request that this device made, and opens it. What was kept stays until `forgetPrivate`, or until nothing can come of the request any more. */
export async function collectPrivate(desk: GroupsDesk, id: string, options: CollectPrivateOptions): Promise<CollectedPrivate> {
  const bytes = /^[0-9a-f]{64}$/u.test(id) ? await options.asks.get(KEPT + id) : null
  if (bytes === null) throw new RunOnError('RUN_NOT_KEPT', `this device has no open request ${id}`)
  const kept = JSON.parse(new TextDecoder().decode(bytes)) as KeptPrivate
  if (kept.logId !== desk.app.logId || kept.topic !== desk.topic) throw new RunOnError('RUN_OTHER_LOG', `the request was made in the topic "${kept.topic}" of the log ${kept.logId}`)
  try { return await collect(desk, id, kept, options) } catch (error) {
    if (error instanceof RunOnError && error.over) await forgetPrivate(desk, options.asks, id)
    throw error
  }
}

/** Takes the request out of the log, which makes room for others, and erases what was kept: after this nobody can open the output. */
export async function forgetPrivate(desk: GroupsDesk, asks: RunJournal, id: string): Promise<void> {
  await asks.delete?.(KEPT + id)
  try { await desk.enter(`split.clear.${id}`, ['clear', hexToBytes(id)]) } catch (error) { desk.report('the request stays in the log', error) }
}

async function collect(desk: GroupsDesk, id: string, asked: KeptPrivate, { asks, signal = new AbortController().signal, note = () => undefined }: CollectPrivateOptions): Promise<CollectedPrivate> {
  const request = parseSplitRequest(base64ToBytes(asked.request)), named = shownIn(desk.app), later = `Ask for it again with: chronolog run fetch ${id} --private`
  const names = (places: readonly number[]) => places.map(place => named(request.runs.group.named[place]!)).join(', ')
  let kept = asked, told = '', agreedAt: number | null = null, asking = -1
  const tell = (text: string) => { if (text !== told) { told = text; note(text) } }

  for await (const _ of desk.passes(signal)) {
    try {
      kept = await send(desk, asks, id, kept)
      const now = await desk.standing(id)
      if (now === null) {
        if (Date.now() > kept.askedMs + FINAL_MS) throw new RunOnError('RUN_NO_ANSWER', `the log doesn't say yet whether it took the request. ${later}`)
        tell('waiting until the request is final')
        continue
      }
      const phase = phaseOf(now)
      if (phase === 'deals' || phase === 'runs') {
        if (Date.now() > now.deadlineMs + FINAL_MS) throw new RunOnError('RUN_NO_ANSWER', `the time is up, and the log doesn't say yet what became of the run. ${later}`)
        tell(phase === 'deals' ? 'waiting until the dealt input is final' : `the three compute${now.attempt === 0 ? '' : `, attempt ${now.attempt + 1}`}`)
        continue
      }
      if (phase !== 'agreed') {
        const why = wentWrong(now, names)
        if (!worthAgain(now)) throw new RunOnError('RUN_PRIVATE_FAILED', `${why}. There is no output, and nobody else was asked`, { over: true })
        if (asking < now.attempt) {
          tell(`${why}. The same three try again`)
          // A seat may have asked for it first
          try { await desk.again(now) } catch (error) { if (!(error instanceof RunEntryRefused)) throw error }
          asking = now.attempt
        }
        continue
      }

      agreedAt ??= Date.now()
      const sealed = await Promise.all(now.given.map(ref => ref === null ? null : desk.content(ref))), lacking = sealed.flatMap((part, place) => part === null ? [place] : [])
      const circuit = await desk.content(request.circuit)
      if (circuit === null) throw new Error('RUN_CIRCUIT_MISSING')
      const opened = await openSplitOutput({ request, attempt: now.attempt, circuit }, sealed, base64ToBytes(kept.reply))
      if (!('values' in opened)) {
        if (lacking.length === 0) throw new RunOnError('RUN_OUTPUT_WRONG', 'no two parts of the output fit together, so more than one of the three gave a wrong one. There is no output', { over: true })
        const apart = lacking.length === 1
        if (Date.now() > agreedAt + GIVE_MS) throw new RunOnError('RUN_NO_ANSWER', `the run is done, and ${names(lacking)} didn't give their part of the output yet. ${apart ? 'The two others don\'t fit together, and only the third shows which is wrong' : 'It takes two of the three'}. ${later}`)
        tell(apart ? 'done: two parts of the output don\'t fit together. Waiting for the third, which shows which is wrong' : 'done: waiting for two parts of the output')
        continue
      }
      // The two others fit, which is enough
      if (opened.misfits.length > 0) tell(`${names(opened.misfits)} gave a wrong part of the output. The two others show the right one`)
      return { request: id, seats: now.seats, attempt: now.attempt, values: opened.values, output: bytesOfNumbers(opened.values, circuitShape(circuit).outputs.map(({ width }) => width)) }
    } catch (error) {
      if (error instanceof RunOnError || error instanceof SplitFormatError || signal.aborted) throw error
      // The network, or this device
      desk.report('the run was not followed', error)
    }
  }
  throw new RunOnError('RUN_STOPPED', `it was stopped here, not at the three. ${later}`)
}

const REFUSED: Readonly<Record<SplitReason, string>> = {
  check: 'found that somebody lied or is broken, and nobody can tell who', message: 'got something from another seat that is no message', told: 'heard from another seat that it stopped', broken: 'broke down while it computed',
  unreadable: 'can\'t open what was dealt, as after its key changed or its store was lost', other_circuit: 'gets another circuit from the program, as with another compiler', incomplete: 'lacks some of the content',
  too_much: 'allows less fuel or traffic than it takes', terms: 'doesn\'t agree to it', busy: 'has too much to do',
}
/** What became of an attempt. Who is at fault is only known where both others say the same, and even then it may have been the network. */
function wentWrong(now: SplitStanding, names: (places: readonly number[]) => string): string {
  if (now.missed !== null) return `both others didn't hear from ${names([now.missed])}`
  const said = now.words.flatMap((word, place) => word === null || 'done' in word ? [] : [`${names([place])} ${'fail' in word ? REFUSED[word.fail] : `didn't hear from ${names([word.gone])}`}`])
  return said.length > 0 ? said.join('; ') : 'the time was up'
}
