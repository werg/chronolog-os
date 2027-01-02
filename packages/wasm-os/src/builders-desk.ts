// SPDX-License-Identifier: MIT
//! Runs for others over a log: its topic `builders` (the program `chronolog/builders`) as the desk of an executor, an asker and a
//! checker (Chronolog's docs/PRIVATE_COMPUTE_PHASE1.md §4).
//!
//!   const desk = buildersDesk(app)
//!   await serveRuns(desk, { journal, signal })          // runs what members ask this device for, and checks what others claimed
//!
//! What is read here is final, so nobody works on, pays attention to or disputes something that the log may still drop.

import { generateMlKemKeyPair, type MlKemKeyPair } from '@chronolog/crypto'
import { MAX_RUN_CONTENT_BYTES, saidUndelivered, type RunAsk, type RunDesk, type RunRequest } from '@chronolog/derivations/runs'
import { bytesToHex, hexToBytes } from '@chronolog/peer-session/canonical'
import { casRef, parseCasRef, putBlobDag, readBlobDag } from '@chronolog/peer-session/kernel'
import { base64ToBytes, bytesToBase64 } from './base64.ts'
import { evaluateRequests, executor, RunSlots, type RunJournal, type RunToCheck } from './executor.ts'
import { write } from './operation.ts'
import { LEAF_COMMAND_FUEL } from './program-limits.ts'
import { runSandbox, type RunSandbox } from './run-sandbox.ts'
import type { Session } from './shapes.ts'

/** What claims and votes say they were made with. */
const RUNTIME = 'chronolog-os'
/** The longest that a request can be open: 30 days. */
export const MAX_REQUEST_MS = 30 * 24 * 3_600_000

// --- The topic's rows, as far as they are read here ------------------------------------------------

/** What an executor offers. `key`: ML-KEM-768, in base64. */
export interface ExecutorOffer { readonly key: string, readonly maxFuel: number, readonly atMs: number, readonly opId: string }
export interface ExecutionClaim {
  readonly signer: string
  readonly kind: string
  /** The request's id. */
  readonly drvRef: string
  /** The 40 bytes that are claimed, in hex. */
  readonly outputRef: string
  /** Only an execution has these. */
  readonly output: string
  readonly untilMs: number
  readonly asked: 'no' | 'open' | 'answered'
}
export interface RequestRow {
  readonly request: RunRequest
  readonly asker: string
  readonly deadlineMs: number
  readonly opId: string
  readonly openings: { readonly asker?: string, readonly executor?: string }
  readonly phase: 'open' | 'claimed' | 'refused'
  readonly code?: string
  readonly claim?: string
}
export type RequestState = 'open' | 'late' | 'refused' | 'claimed' | 'disputed' | 'refuted' | 'withheld' | 'doubted' | 'accepted'
/** One request as it stands at the time up to which its domain is final. */
export interface RequestStanding extends RequestRow { readonly id: string, readonly state: RequestState, readonly said?: ExecutionClaim }
export interface RunChallenge {
  readonly kind: string
  readonly drvRef: string
  readonly signer: string
  readonly challenger: string
  readonly status: string
  readonly votes: Readonly<Record<string, string>>
  readonly rounds: readonly unknown[]
}
export interface BuildersState {
  readonly builders: readonly string[]
  readonly auditors: readonly string[]
  readonly verifiers: readonly string[]
  readonly distrusted: Readonly<Record<string, unknown>>
  readonly executors: Readonly<Record<string, ExecutorOffer>>
  readonly requests: Readonly<Record<string, RequestRow>>
  readonly claims: Readonly<Record<string, ExecutionClaim>>
  readonly challenges: Readonly<Record<string, RunChallenge>>
}

/** Who is named to settle disputes and is trusted. Whoever may `bind` can vote as well, and is in no list. */
export const namedCheckers = (state: BuildersState): string[] =>
  [...new Set([...state.builders, ...state.auditors, ...state.verifiers])].filter(id => !Object.hasOwn(state.distrusted, id))

// --- The desk ------------------------------------------------------------------------------------

export interface BuildersDeskOptions {
  /** The topic that runs `chronolog/builders`. */
  readonly topic?: string
  /** How often the log is asked for news, besides whenever this device hears of some. */
  readonly pollMs?: number
  /** Told what went wrong here. It has no part of any input or output. */
  readonly report?: (problem: string, error: unknown) => void
}

/** The log said no for good to an entry of this device. */
export class RunEntryRefused extends Error {
  readonly code: string
  constructor(command: string, code: string) {
    super(`RUN_ENTRY_REFUSED: the log refused "${command}": ${code}`)
    this.name = 'RunEntryRefused'
    this.code = code
  }
}

export interface BuildersDesk extends RunDesk {
  readonly app: Session
  readonly topic: string
  readonly report: (problem: string, error: unknown) => void
  /** Whether everybody can read the topic, or only the readers of its domain. */
  readonly visibility: 'public' | 'private'
  /** Comes at once, then whenever there may be something new, until `signal`. */
  passes(signal: AbortSignal): AsyncGenerator<void>
  /** All that is final, or null while nothing is. */
  state(): Promise<BuildersState | null>
  /** One request as far as it is final; null where it isn't there, or not yet. */
  standing(id: string): Promise<RequestStanding | null>
  challengeOf(claim: string): Promise<RunChallenge | null>
  /** Stores content where the topic's readers find it, once an entry declares it. */
  store(bytes: Uint8Array): Promise<string>
  /** Enters a command, and declares the contents that it names. The same id again is the same entry. Throws `RunEntryRefused`. */
  enter(operationId: string, command: string, input: Readonly<Record<string, unknown>>, contents?: readonly string[]): Promise<void>
  /** What a judge of a request's claim needs. */
  toCheck(requestId: string): Promise<RunToCheck | null>
}

/** The shortest time between two looks at the log. */
const SETTLE_MS = 100

export function buildersDesk(app: Session, { topic = 'builders', pollMs = 2_000, report = () => undefined }: BuildersDeskOptions = {}): BuildersDesk {
  const final = async (input: unknown): Promise<unknown> => {
    const answer = await app.queryFinal(topic, input)
    return answer.kind === 'final' ? answer.value : null
  }
  const state = async () => await final({}) as BuildersState | null
  const visibility = app.content.visibilityFor(topic)
  const store = async (bytes: Uint8Array) => casRef((await putBlobDag(app.cas, bytes, visibility)).hash)
  const enter: BuildersDesk['enter'] = async (operationId, command, input, contents = []) => {
    const { accepted, reason } = await write(app, { operationId, updates: [{ topic, command, input }], ...(contents.length === 0 ? {} : { content: contents.map(parseCasRef) }) })
    if (!accepted) throw new RunEntryRefused(command, String(reason))
  }

  async function content(ref: string): Promise<Uint8Array | null> {
    const hash = parseCasRef(ref)
    try {
      // What is here in part only is fetched as well: reading it says which node is missing
      const here = await readBlobDag(app.cas, hash, 'any', { maxBytes: MAX_RUN_CONTENT_BYTES }).catch((error: unknown) => {
        if (tooLarge(error)) throw error
        return null
      })
      if (here !== null) return here
      await app.session.fetchContent([hash])
      return await readBlobDag(app.cas, hash, 'any', { maxBytes: MAX_RUN_CONTENT_BYTES })
    } catch (error) {
      // Nobody has it, or it is more than one content may be. That the service couldn't be reached is neither
      if (tooLarge(error) || error instanceof Error && error.message.startsWith('CONTENT_MISSING:')) return null
      throw error
    }
  }

  async function* passes(signal: AbortSignal): AsyncGenerator<void> {
    let changed = false, wake: () => void = () => undefined
    const leave = app.onChange(() => { changed = true; wake() }), ended = () => { wake() }
    signal.addEventListener('abort', ended, { once: true })
    try {
      while (!signal.aborted) {
        await app.sync().catch((error: unknown) => { report('the log could not be reached', error) })
        if (signal.aborted) return
        changed = false
        yield
        // So that what comes close together is one pass
        await new Promise(resolve => { setTimeout(resolve, SETTLE_MS) })
        if (signal.aborted || changed) continue
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, pollMs)
          wake = () => { clearTimeout(timer); resolve() }
        })
      }
    } finally {
      leave()
      signal.removeEventListener('abort', ended)
    }
  }

  /** The executor shows an output again that its asker couldn't get. */
  async function show(claimId: string, claim: ExecutionClaim): Promise<void> {
    await enter(`run.show.${claimId}`, 'show', { request: claim.drvRef, output: claim.output }, [claim.output])
  }
  /** An answer that comes too late, or that was given already, is nothing to try again. */
  const settled = async (what: string, entering: Promise<void>): Promise<void> => {
    try { await entering } catch (error) {
      if (!(error instanceof RunEntryRefused)) throw error
      report(what, error)
    }
  }

  return {
    app, topic, report, visibility, passes, state, store, enter, content,
    standing: async id => {
      const { finalThroughMs } = app.finality(topic)
      return await final({ kind: 'request', id, ...(finalThroughMs === null ? {} : { atMs: finalThroughMs }) }) as RequestStanding | null
    },
    challengeOf: async id => await final({ kind: 'challenge', id }) as RunChallenge | null,
    toCheck: async id => {
      const now = await state(), row = now?.requests[id], claim = row?.claim === undefined ? undefined : now?.claims[row.claim]
      if (row === undefined || claim === undefined) return null
      const openings: Uint8Array[] = []
      for (const ref of Object.values(row.openings)) {
        const opening = await content(ref)
        if (opening !== null) openings.push(opening)
      }
      return { request: row.request, said: hexToBytes(claim.outputRef), work: await content(row.request.work), openings, output: await content(claim.output) }
    },
    offer: async (key, maxFuel) => {
      const mine = (await app.query<BuildersState>(topic, {})).executors[app.id], offered = { key: bytesToBase64(key), maxFuel }
      if (mine?.key === offered.key && mine.maxFuel === maxFuel) return
      await enter('run.serve.' + globalThis.crypto.randomUUID(), 'serve', offered)
    },
    async *asks(signal) {
      const shown = new Set<string>()
      for await (const _ of passes(signal)) {
        let now: BuildersState | null = null
        try {
          now = await state()
          for (const [id, claim] of Object.entries(now?.claims ?? {})) {
            if (claim.signer !== app.id || claim.kind !== 'execution' || claim.asked !== 'open' || shown.has(id)) continue
            await settled('output not shown', show(id, claim))
            shown.add(id)
          }
        } catch (error) {
          // It is tried again at the next pass
          report('asks not read', error)
        }
        for (const [id, { request, deadlineMs, opId, phase }] of Object.entries(now?.requests ?? {})) {
          // The entry belongs to the place, since a request that ended can be made again under the same id
          if (phase === 'open' && request.runs.executor === app.id) yield { place: `${app.logId}/${topic}/${opId}`, id, request, deadlineMs }
        }
      }
    },
    claim: async (ask: RunAsk, said, output) => {
      const ref = await store(output)
      await settled('claim refused', enter(`run.claim.${ask.id}.${ask.deadlineMs}`, 'claim',
        { kind: 'execution', drvRef: ask.id, outputRef: bytesToHex(said), mode: ask.request.runs.mode, output: ref, runtime: RUNTIME }, [ref]))
    },
    refuse: (ask, code) => settled('refusal refused', enter(`run.refuse.${ask.id}.${ask.deadlineMs}`, 'refuse', { request: ask.id, code })),
  }
}

const tooLarge = (error: unknown) => error instanceof Error && error.message === 'CAS_BLOB_READ_LIMIT_EXCEEDED'

// --- Serving -------------------------------------------------------------------------------------

export interface ServeRunsOptions {
  /** Keys and words of this device. **One process to a journal:** `NativeBytesStore` sees to that. */
  readonly journal: RunJournal
  readonly signal: AbortSignal
  /** Do runs that members ask this device for. */
  readonly execute?: boolean
  /** Vote in disputes where this device is named for it, and check some of the public runs of others. */
  readonly check?: boolean
  /** What share of the others' public runs is checked: 0.02 unless said otherwise. */
  readonly part?: number
  readonly maxFuel?: number
  /** Runs at once, over executing and checking. */
  readonly parallel?: number
  readonly memoryBytes?: number
  /** Offer a new key from now on. The old one goes on opening what was sealed to it. */
  readonly newKey?: boolean
  readonly sandbox?: RunSandbox
}

/** Does runs for others, checks those of others, or both, until `signal`. */
export async function serveRuns(desk: BuildersDesk, options: ServeRunsOptions): Promise<void> {
  const { journal, signal, execute = true, check = true, maxFuel = LEAF_COMMAND_FUEL } = options
  const sandbox = options.sandbox ?? await runSandbox(options.memoryBytes === undefined ? {} : { memoryBytes: options.memoryBytes })
  const keys = await serveKeys(journal, { renew: options.newKey === true }), slots = new RunSlots(options.parallel ?? 1)
  const ended = new AbortController(), ends = AbortSignal.any([signal, ended.signal])
  const parts = [
    ...(execute ? [executor(desk, { publicKey: keys.current.publicKey, secretKeys: keys.secretKeys, journal, signal: ends, sandbox, maxFuel, slots, report: desk.report })] : []),
    ...(check ? [checkRuns(desk, { secretKeys: keys.secretKeys, signal: ends, sandbox, maxFuel, slots, part: options.part ?? 0.02 })] : []),
  ]
  // If one of them fails, the other one doesn't go on alone
  try { await Promise.all(parts) } finally {
    ended.abort()
    await Promise.allSettled(parts)
  }
}

const KEYS = 'chronolog-run-keys/v1'
/** A little more than the longest deadline, for clocks that differ. */
const OLD_KEY_MS = MAX_REQUEST_MS + 24 * 3_600_000

interface KeptKeys { readonly current: string, readonly old: readonly { readonly seed: string, readonly untilMs: number }[] }

/** The ML-KEM keys of this device's offer: made for this and used for nothing else. An old seed is kept until the last deadline of what was sealed to it has passed, and then erased. */
export async function serveKeys(journal: RunJournal, { renew = false, nowMs = Date.now() }: { readonly renew?: boolean, readonly nowMs?: number } = {}): Promise<{ readonly current: MlKemKeyPair, readonly secretKeys: readonly Uint8Array[] }> {
  const bytes = await journal.get(KEYS), kept = bytes === null ? null : JSON.parse(new TextDecoder().decode(bytes)) as KeptKeys
  const old = (kept?.old ?? []).filter(({ untilMs }) => untilMs > nowMs)
  const next: KeptKeys = kept === null || renew
    ? { current: bytesToBase64(generateMlKemKeyPair().secretKey), old: kept === null ? [] : [{ seed: kept.current, untilMs: nowMs + OLD_KEY_MS }, ...old] }
    : { current: kept.current, old }
  // On disk before it is offered: what is sealed to a key that is gone can't be opened by anybody
  if (kept === null || renew || old.length !== kept.old.length) await journal.put(KEYS, new TextEncoder().encode(JSON.stringify(next)), { durability: 'strict' })
  const current = generateMlKemKeyPair(base64ToBytes(next.current))
  return { current, secretKeys: [current.secretKey, ...next.old.map(({ seed }) => base64ToBytes(seed))] }
}

export interface CheckRunsOptions {
  readonly secretKeys: readonly Uint8Array[]
  readonly signal: AbortSignal
  readonly sandbox: RunSandbox
  readonly maxFuel: number
  readonly slots: RunSlots
  readonly part: number
}

/** After an attempt that said nothing, the same claim rests so long. */
const AGAIN_MS = 60_000

/**
 * Runs again what is disputed, where this device is named to vote, and some of the public runs that others claimed, and challenges one
 * that came out otherwise. It is silent about everything that it couldn't run or read.
 */
export async function checkRuns(desk: BuildersDesk, { secretKeys, signal, sandbox, maxFuel, slots, part }: CheckRunsOptions): Promise<void> {
  const { app, report } = desk, me = app.id
  const evaluate = evaluateRequests(id => desk.toCheck(id), { id: me, secretKeys }, { sandbox, maxFuel, signal })
  const evaluated = async (request: string): Promise<string | null> => {
    const free = await slots.take(signal, true)
    if (free === null) return null
    try {
      const said = await evaluate(hexToBytes(request))
      return said === null ? null : bytesToHex(said)
    } finally { free() }
  }
  /** Whether a claim was drawn to be checked, once for each. */
  const drawn = new Map<string, boolean>(), restsUntil = new Map<string, number>()
  const attempt = async (what: string, key: string, doing: () => Promise<boolean>) => {
    if ((restsUntil.get(key) ?? 0) > Date.now()) return
    restsUntil.set(key, Date.now() + AGAIN_MS)
    try {
      if (await doing()) restsUntil.set(key, Infinity)
    } catch (error) {
      if (signal.aborted) return
      // The log's answer to an entry stays the same
      if (error instanceof RunEntryRefused) restsUntil.set(key, Infinity)
      report(what, error)
    }
  }
  const undelivered = bytesToHex(saidUndelivered())

  for await (const _ of desk.passes(signal)) {
    let now: BuildersState | null
    try { now = await desk.state() } catch (error) { report('claims not read', error); continue }
    if (now === null || Object.hasOwn(now.distrusted, me)) continue
    for (const id of drawn.keys()) if (!Object.hasOwn(now.claims, id)) drawn.delete(id)

    const named = namedCheckers(now).includes(me)
    for (const [id, { kind, drvRef, signer, challenger, status, votes, rounds }] of Object.entries(now.challenges)) {
      if (!named || kind !== 'execution' || status !== 'open' || signer === me || challenger === me || Object.hasOwn(votes, me)) continue
      // An opening or an output that came since is a reason to look at once
      const seen = [id, rounds.length, ...Object.values(now.requests[drvRef]?.openings ?? {}), now.claims[id]?.output].join('/')
      await attempt('dispute not judged', seen, async () => {
        const outputRef = await evaluated(drvRef)
        if (outputRef === null) return false
        await desk.enter(`run.vote.${id}.${rounds.length}`, 'vote', { challenge: id, outputRef, runtime: RUNTIME })
        return true
      })
    }

    for (const [request, row] of Object.entries(now.requests)) {
      const { claim: id } = row, claim = id === undefined ? undefined : now.claims[id]
      if (id === undefined || claim === undefined || row.request.sealed || row.asker === me || claim.signer === me || claim.untilMs <= Date.now() || Object.hasOwn(now.challenges, id)) continue
      if (!drawn.has(id)) drawn.set(id, Math.random() < part)
      if (drawn.get(id) !== true) continue
      await attempt('claim not checked', `spot/${id}`, async () => {
        const said = await evaluated(request)
        if (said === null) return false
        // That an output can't be had is for its asker to say, whom the executor then has to answer
        if (said !== claim.outputRef && said !== undelivered) await desk.enter(`run.challenge.${id}`, 'challenge', { claim: id, recomputedOutput: said })
        return true
      })
    }
  }
}
