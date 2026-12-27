/**
 * The live process of a tree, in the tree's reducer. While it runs live its input is ticks, which go over direct links between the players' devices
 * (Chronolog docs/LIVE_TOPICS.md) and come here a stretch at a time: `live { from, runs, digest }` runs the process through them again and is refused if the
 * program comes to another digest or others sit there by now (`liveDigest`). The process stays an ordinary one, with a checkpoint, a history and forks.
 */
import { liveAnswer, liveDigest, liveLines, MAX_LIVE_SEATS, type LiveRows } from './live-lines.ts'
import type { ProcCommand, ProcContext, ProcOutcome, ProcTx, TreeState } from './proc-tree-topic.ts'

/** Who sits in a seat: the key that plays, whose it is, and when the log last saw it play. */
export interface LiveSeat { key: string, who: string, atMs: number }
export interface LiveTree {
  pid: string
  /** The ticks run so far, in the log. */
  tick: number
  /** Of the game then, as the program says it. */
  digest: string
  seats: (LiveSeat | null)[]
}
/** A seat whose holder did nothing for so long is free to take. */
export const LIVE_IDLE_MS = 10 * 60_000
/** Of one command. More is refused, whatever it would cost. */
const MAX_TICKS = 100_000

/** Asked in the log: the digest, and a small picture, which the process keeps for whoever looks at it without running it (a preview, its history). */
const SEEN = { draw: 0, preview: true, digest: true }

const refuse = (code: string) => ({ ok: false as const, code: 'proc:' + code })
const natural = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0
const principal = (tx: ProcTx): string => tx.account || tx.author

function readRows(runs: unknown): LiveRows | null {
  if (!Array.isArray(runs)) return null
  let ticks = 0
  for (const run of runs as unknown[]) {
    if (!Array.isArray(run) || run.length !== 2 || !natural(run[0]) || run[0] < 1 || !Array.isArray(run[1])) return null
    if ((ticks += run[0]) > MAX_TICKS) return null
  }
  return runs as unknown as LiveRows
}

/** What the reducer lends: `run` delivers `data` to the live process and lets it take a step. */
export interface LiveTools {
  readonly run: (state: TreeState, pid: string, data: string) => ProcOutcome
  readonly may: (state: TreeState, pid: string, what: 'owner' | 'deliver') => boolean
}

/** Runs the lines and gives what the program came to, or why not. */
function go(state: TreeState, pid: string, lines: string, tick: number, tools: LiveTools): { ran: Extract<ProcOutcome, { ok: true }>, digest: string } | ReturnType<typeof refuse> {
  const ran = tools.run(state, pid, lines)
  if (!ran.ok) return ran
  const proc = ran.state.procs[pid]
  // It has to have taken all of it, and to wait for more
  if (proc?.status === 'yielded') return refuse('live_unfinished')
  if (proc?.status !== 'waiting' || proc.waitReason !== 'stdin') return refuse('live_ended')
  const said = liveAnswer(proc.stdoutDelta)
  if (said?.digest === undefined || said.tick !== tick) return refuse('live_protocol')
  return { ran, digest: said.digest }
}

export const LIVE_ACTIONS: ReadonlySet<unknown> = new Set(['openLive', 'seat', 'live'])

export function liveAction(state: TreeState, tx: ProcTx, ctx: ProcContext, tools: LiveTools): ProcOutcome {
  const input: ProcCommand = tx.payload, { action } = input, nowMs = Number(tx.clockMs) || 0
  const live = state?.live
  if (action === 'openLive') {
    // A game that goes on from a checkpoint of another one is at that one's tick, which the program checks
    const { pid, seats, tick = 0 } = input
    if (typeof pid !== 'string' || !natural(tick) || !natural(seats) || seats < 1 || seats > MAX_LIVE_SEATS) return refuse('invalid_live')
    if (live !== undefined) return refuse('live_already')
    if (!tools.may(state, pid, 'owner')) return refuse('live_denied')
    if (state.procs[pid]?.waitReason !== 'stdin') return refuse('live_not_ready')
    const out = go(state, pid, liveLines(tick, [], seats, SEEN), tick, tools)
    if ('ok' in out) return out
    return { ...out.ran, state: { ...out.ran.state, live: { pid, tick, digest: out.digest, seats: Array<null>(seats).fill(null) } } }
  }
  if (live === undefined) return refuse('not_live')
  const { pid, seats } = live
  const sits = (seat: LiveSeat | null): boolean => seat !== null && seat.key === tx.author

  if (action === 'seat') {
    const { slot, leave, of } = input
    if ((slot !== undefined && (!natural(slot) || slot >= seats.length)) || (of !== undefined && (typeof of !== 'string' || leave !== true))) return refuse('invalid_seat')
    const set = (at: number, seat: LiveSeat | null): ProcOutcome => ({ ok: true, state: { ...state, live: { ...live, seats: seats.map((s, i) => i === at ? seat : s) } } })
    const mine = seats.findIndex(sits)
    if (leave === true) {
      const at = slot === undefined ? mine : slot as number, held = seats[at]
      // Whoever has sat down there since keeps it
      if (held == null || (of !== undefined && held.key !== of)) return { ok: true, state }
      if (held.who !== principal(tx) && !tools.may(state, pid, 'owner')) return refuse('seat_denied')
      return set(at, null)
    }
    if (!tools.may(state, pid, 'deliver')) return refuse('seat_denied')
    if (mine >= 0 && (slot === undefined || slot === mine)) return { ok: true, state }
    if (mine >= 0) return refuse('seated')
    // One's own seat of another device, or of a tab that is gone, is free to its owner
    const free = (seat: LiveSeat | null | undefined): boolean => seat == null || seat.who === principal(tx) || nowMs - seat.atMs > LIVE_IDLE_MS
    const empty = seats.indexOf(null), at = slot === undefined ? (empty >= 0 ? empty : seats.findIndex(free)) : slot as number
    if (at < 0 || !free(seats[at])) return refuse('seat_taken')
    return set(at, { key: tx.author, who: principal(tx), atMs: nowMs })
  }

  const { from, digest } = input, rows = readRows(input.runs)
  if (rows === null || rows.length === 0 || typeof digest !== 'string') return refuse('invalid_live')
  if (!seats.some(sits)) return refuse('live_denied')
  if (from !== live.tick) return refuse('live_tick')
  const tick = rows.reduce((sum, [count]) => sum + count, live.tick)
  const out = go(state, pid, liveLines(live.tick, rows, seats.length, SEEN), tick, tools)
  if ('ok' in out) return out
  if (liveDigest(out.digest, seats.map(seat => seat?.key ?? null)) !== digest) return refuse('live_digest')
  const played = seats.map((seat, i) => seat !== null && rows.some(([, row]) => typeof row[i] === 'string' && row[i] !== '-') ? { ...seat, atMs: nowMs } : seat)
  return { ...out.ran, state: { ...out.ran.state, live: { ...live, tick, digest: out.digest, seats: played } } }
}
