/**
 * The live protocol: how a program that goes on by ticks (a game, a simulation) is told its ticks and asked for what they came to, on standard
 * input and output. It is the same while a live run drives the process on somebody's device and when the log runs a stretch of it again.
 *
 *     <tick> <count> <ask> <seat 0> <seat 1> …\n
 *
 * The program is at `tick` and runs `count` ticks (or none) in which every seat holds its input. An input is what the page made of the player's keys, in the
 * program's own words and without a space, or `-` for none. It comes from a player, so a program takes one it can't read as none. `ask` is `-`, or a seat's
 * number for the picture as that seat sees it (`present_frame`), `p` for that picture as a preview, `e` for what happened in these ticks (sounds) and `d` for the
 * digest of the game. A preview is for the log, whose steps have a limit (64 KiB in all): coarser, but of 32 KiB at most whatever is on the picture. For a line that
 * asks for something the program writes one line of JSON: `{"tick":N,"digest":"…","events":[…], …}`, with whatever else a page shows beside the picture.
 *
 * What it was asked for is never part of the game, so two devices that asked for different things still come to the same digest.
 */

/** So many equal rows after another, one input for each seat: Chronolog's `LiveRows` (docs/LIVE_TOPICS.md there). */
export type LiveRows = readonly (readonly [count: number, row: readonly unknown[]])[]

export interface LiveLinesAsk {
  /** Tell what happened from this tick on. */
  readonly events?: number
  /** The seat to draw for, after the last row. */
  readonly draw?: number
  /** That picture as a preview. */
  readonly preview?: boolean
  readonly digest?: boolean
}
/** What a program answered: the last line has the picture's tick, and the events of all lines are put together. */
export interface LiveAnswer { readonly tick: number, readonly digest?: string, readonly events: readonly unknown[], readonly shown: Readonly<Record<string, unknown>> }

export const LIVE_NONE = '-'
const MAX_INPUT = 64
export const MAX_LIVE_SEATS = 16

/** A player's input as the line has it: anything but a short word is none. */
export const liveInput = (input: unknown): string =>
  typeof input === 'string' && input.length > 0 && input.length <= MAX_INPUT && /^[\x21-\x7e]+$/u.test(input) ? input : LIVE_NONE

/** The lines for `rows`, which begin at tick `from`, and what to ask after them. */
export function liveLines(from: number, rows: LiveRows, seats: number, ask: LiveLinesAsk = {}): string {
  const lines: [count: number, ask: string, row: string][] = []
  const events = ask.events ?? Infinity
  let at = from
  for (const [count, row] of rows) {
    const inputs = Array.from({ length: seats }, (_, seat) => liveInput(row[seat])).join(' ')
    // Ticks that nobody has to hear of, then those that are told
    const quiet = Math.max(0, Math.min(count, events - at))
    if (quiet > 0) lines.push([quiet, '', inputs])
    if (count > quiet) lines.push([count - quiet, 'e', inputs])
    at += count
  }
  const last = (ask.draw === undefined ? '' : String(ask.draw) + (ask.preview === true ? 'p' : '')) + (ask.digest === true ? 'd' : '')
  if (last !== '') {
    if (lines.length === 0) lines.push([0, '', Array(seats).fill(LIVE_NONE).join(' ')])
    const line = lines[lines.length - 1]!
    line[1] = last + line[1]
  }
  let text = ''
  at = from
  for (const [count, asked, row] of lines) {
    text += `${at} ${count} ${asked === '' ? '-' : asked} ${row}\n`
    at += count
  }
  return text
}

/**
 * What a stretch has to come to: the game, and who sits where, by their keys. Somebody who sits down changes no game, but the players have to go on from there
 * with them.
 */
export const liveDigest = (game: string, seats: readonly (string | null)[]): string => [game, ...seats.map(key => key === null ? '-' : key.slice(0, 16))].join(' ')

/** What the program wrote since: null if it isn't the protocol. */
export function liveAnswer(stdout: string): LiveAnswer | null {
  let last: Record<string, unknown> | null = null
  const events: unknown[] = []
  for (const line of stdout.split('\n')) {
    if (line === '') continue
    let said: unknown
    try { said = JSON.parse(line) } catch { return null }
    if (said === null || typeof said !== 'object') return null
    last = said as Record<string, unknown>
    if (Array.isArray(last.events)) events.push(...last.events)
  }
  if (last === null || !Number.isSafeInteger(last.tick)) return null
  const { tick, digest, events: _, ...shown } = last
  return { tick: tick as number, ...(typeof digest === 'string' ? { digest } : {}), events, shown }
}
