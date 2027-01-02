// SPDX-License-Identifier: MIT
//! Runs on hidden data as the log has them: its topic `groups`, which runs Chronolog's program of that name (its docs/PRIVATE_COMPUTE_PHASE2-4.md §6.6).
//! Here are the rows of runs among three named seats and the entries; what a seat does with them is `split-seat.ts`, and what an asker does `run-private.ts`.

import { parseSplitRequest, type SplitReason, type SplitRequest } from '@chronolog/derivations/split'
import { bytesToHex, hexToBytes, type CborValue } from '@chronolog/peer-session/canonical'
import { batchTopic, type BatchTopic } from './batch-topic.ts'
import { buildersDesk, type BuildersDesk } from './builders-desk.ts'
import { concatBytes } from './internal/util.ts'
import type { Session } from './shapes.ts'

/** What `openSession` returns as `split` for a log that has the program. */
export interface SplitSetup {
  /** The topic of the program: `groups` unless said otherwise. */
  readonly topic?: string
}

export type SeatWord = { readonly done: readonly Uint8Array[] } | { readonly fail: SplitReason } | { readonly gone: number }

/** One request among three named seats, as far as it is final. Seats are in the order of the request. */
export interface SplitStanding {
  readonly id: string
  readonly asker: string
  readonly seats: readonly string[]
  readonly owners: readonly string[]
  readonly redos: number
  readonly attempt: number
  /** When all owners had dealt for this attempt; null before. */
  readonly dealtMs: number | null
  /** When this attempt's time is up. */
  readonly deadlineMs: number
  /** The names of the three outputs, once two seats said the same. */
  readonly agreed: readonly Uint8Array[] | null
  /** What each seat said of this attempt. */
  readonly words: readonly (SeatWord | null)[]
  /** The seat that both others miss. */
  readonly missed: number | null
  /** The sealed output of each seat. */
  readonly given: readonly (string | null)[]
  /** Up to when this is final. */
  readonly atMs: number
}
export interface SeatOffer { readonly key: Uint8Array, readonly provider: Uint8Array | null }

/** `late`: final with a time after the deadline, so no word in time can come any more. */
export type SplitPhase = 'deals' | 'runs' | 'failed' | 'late' | 'agreed'
export const phaseOf = ({ agreed, words, atMs, deadlineMs, dealtMs }: SplitStanding): SplitPhase =>
  agreed !== null ? 'agreed' : words.some(word => word !== null && !('done' in word)) ? 'failed' : atMs > deadlineMs ? 'late' : dealtMs === null ? 'deals' : 'runs'

/** What may go better another time. Anything else a seat refuses each time. */
const PASSES: ReadonlySet<SplitReason> = new Set(['check', 'message', 'told', 'broken', 'busy'])
/** Whether another attempt could end better. */
export const worthAgain = (standing: SplitStanding): boolean => {
  const phase = phaseOf(standing)
  return standing.attempt < standing.redos && (phase === 'late' || phase === 'failed' && !standing.words.some(word => word !== null && 'fail' in word && !PASSES.has(word.fail)))
}

export interface GroupsDesk extends Pick<BuildersDesk, 'app' | 'topic' | 'report' | 'visibility' | 'passes' | 'store' | 'content'>, Pick<BatchTopic, 'enter'> {
  /** How long owners have to deal, and seats to compute. Null while nothing is final. */
  times(): Promise<{ readonly dealMs: number, readonly runMs: number } | null>
  /** The ids of all requests. Null while nothing is final. */
  requests(): Promise<readonly string[] | null>
  /** Null where there is none, and for a request to a drawn group. */
  standing(id: string): Promise<SplitStanding | null>
  /** What was asked. Throws `SplitFormatError` for what no seat can do yet. */
  request(id: string): Promise<SplitRequest>
  seat(id: string): Promise<SeatOffer | null>
  /** The keys that the three served with when it was asked. They stay those of this request, whatever a seat does since. */
  keys(id: string): Promise<readonly Uint8Array[] | null>
  dealt(id: string, attempt: number, owner: number): Promise<{ readonly file: string, readonly names: readonly Uint8Array[] } | null>
  /** Another attempt, by whoever may ask for one. */
  again(standing: SplitStanding): Promise<void>
}

export function groupsDesk(app: Session, setup: SplitSetup, options: { readonly pollMs?: number, readonly report?: BuildersDesk['report'] } = {}): GroupsDesk {
  const { topic = 'groups' } = setup, desk = buildersDesk(app, { ...options, topic }), program = batchTopic(app, topic, 'groups')
  const { report, visibility, passes, store, content } = desk, ids = (value: CborValue) => (value as readonly Uint8Array[]).map(bytesToHex)
  const times = async () => {
    const config = await program.config() as readonly CborValue[] | null
    return config === null ? null : { dealMs: Number(config[0]), runMs: Number(config[1]) }
  }
  return {
    app, topic, times, report, visibility, passes, store, content, enter: (operationId, entry, contents) => program.enter(operationId, entry, contents),
    requests: async () => (await program.ids())?.ids.map(bytesToHex) ?? null,
    async standing(id) {
      const key = hexToBytes(id), run = await program.row('run', key), goesBy = await times()
      if (run === null || goesBy === null) return null
      const [asker, seats, owners, , redos, at, began, dealt, , outputs] = run.value as readonly CborValue[], attempt = Number(at), dealtMs = dealt === null ? null : Number(dealt)
      const words = (await program.row('words', key, Uint8Array.of(attempt)))?.value as readonly [readonly (readonly CborValue[] | null)[], bigint | null] | undefined
      const given = await Promise.all([0, 1, 2].map(async place => (await program.row('given', key, Uint8Array.of(place)))?.value as string | undefined ?? null))
      return {
        id, asker: bytesToHex(asker as Uint8Array), seats: ids(seats!), owners: ids(owners!), redos: Number(redos), attempt, dealtMs, deadlineMs: dealtMs === null ? Number(began) + goesBy.dealMs : dealtMs + goesBy.runMs,
        agreed: outputs as readonly Uint8Array[] | null, words: words === undefined ? [null, null, null] : words[0].map(wordOf), missed: words === undefined || words[1] === null ? null : Number(words[1]), given, atMs: run.atMs,
      }
    },
    async request(id) {
      const pieces: Uint8Array[] = []
      // It has 8,192 bytes at most, 4,096 in a piece
      for (let n = 0; n < 2; n++) {
        const piece = await program.row('request', hexToBytes(id), Uint8Array.of(n))
        if (piece === null) break
        pieces.push(piece.value as Uint8Array)
      }
      return parseSplitRequest(concatBytes(pieces))
    },
    async seat(id) {
      const row = (await program.row('seat', hexToBytes(id)))?.value as readonly [Uint8Array, Uint8Array | null] | undefined
      return row === undefined ? null : { key: row[0], provider: row[1] }
    },
    keys: async id => (await program.row('keys', hexToBytes(id)))?.value as readonly Uint8Array[] | undefined ?? null,
    async dealt(id, attempt, owner) {
      const row = (await program.row('dealt', hexToBytes(id), Uint8Array.of(attempt, owner)))?.value as readonly [string, readonly Uint8Array[]] | undefined
      return row === undefined ? null : { file: row[0], names: row[1] }
    },
    again: ({ id, attempt }) => program.enter(`split.again.${id}.${attempt}`, ['again', hexToBytes(id), BigInt(attempt)]),
  }
}

function wordOf(word: readonly CborValue[] | null): SeatWord | null {
  if (word === null) return null
  const [what, first] = word
  return what === 'done' ? { done: word.slice(1) as Uint8Array[] } : what === 'fail' ? { fail: first as SplitReason } : { gone: Number(first) }
}
