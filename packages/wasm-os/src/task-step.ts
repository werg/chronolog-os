// SPDX-License-Identifier: MIT
//! When a seat of a standing task runs a slot, when its results go out together as a beat, and when it looks again.
//! `task-runner.ts` carries out what is said here, and `verification/tla/TaskRunner*.tla.ts` run these very functions in every
//! order of events, crashes included (tests/task-model.test.ts). So: no imports, no loops, whole numbers only, and each rule
//! that the tests leave out to see the model fail is one line.
//!
//! Nothing is remembered between two looks but what is on disk and in the log, so going on after a crash is no case of its own.

/** How often a slot is tried where it fails. */
export const TASK_TRIES = 3

// --- Periods ---------------------------------------------------------------------------------------

/** The period of a seat's beats that `atMs` lies in. */
export const periodOf = (atMs: number, beatMs: number): number => Math.floor(atMs / beatMs)
/** When that period is over: its beat is made then. */
export const endOf = (period: number, beatMs: number): number => (period + 1) * beatMs
/** When the log takes that beat no longer: it does so in the next period alone. */
export const tooLate = (period: number, beatMs: number): number => (period + 2) * beatMs
/**
 * When a seat begins whose turn comes at `turnMs`, after one whose leaf goes in the beat of the period `before`. Not before half of the time in which that beat
 * may come has passed: else it would run what was done already.
 */
export const stepsInAt = (turnMs: number, before: number, beatMs: number): number => Math.max(turnMs, endOf(before, beatMs) + Math.floor(beatMs / 2))
/**
 * Up to when a seat goes on that began at `beginsMs`: so that its beat is there before the next seat begins at `nextMs`, and before the log takes it no longer. A next one
 * that begins with it, or a moment later, changes nothing.
 */
export const goesOnUntil = (beginsMs: number, nextMs: number | null, period: number, beatMs: number): number => {
  const rest = Math.floor(beatMs / 8)
  const last = tooLate(period, beatMs) - rest
  return nextMs !== null && nextMs - rest > beginsMs ? Math.min(nextMs - rest, last) : last
}

// --- One slot ----------------------------------------------------------------------------------------

export interface SlotSeen {
  /** For a standby the time up to which the log is final, if that is earlier: only then it knows that no beat is there. */
  readonly now: number
  /** From when on it is this seat's. */
  readonly begins: number
  /** Up to when (`goesOnUntil`). */
  readonly until: number
  /** The beat of its period is made. */
  readonly closed: boolean
  /** Its result is on disk. */
  readonly kept: boolean
  /** A seat before this one wrote the beat in which it had the slot. */
  readonly earlier: boolean
  /** How often it failed here. */
  readonly tries: number
}

/** `run` as long as it is to be done, also while it is being done. */
export function slotDoes(s: SlotSeen): 'wait' | 'run' | 'leave' {
  if (s.closed) return 'leave'
  if (s.kept) return 'leave'
  if (s.now < s.begins) return 'wait'
  if (s.earlier) return 'leave'
  if (s.now >= s.until) return 'leave'
  if (s.tries >= TASK_TRIES) return 'leave'
  return 'run'
}

/** Whether what a run brought is kept. One that ends after its beat was made is dropped: no later beat has it. */
export const keeps = (closed: boolean): boolean => !closed

// --- One beat ----------------------------------------------------------------------------------------

export interface BeatSeen {
  readonly now: number
  /** When its period is over. */
  readonly ends: number
  /** Its file is on disk, whole. */
  readonly made: boolean
  /** The log has it. */
  readonly said: boolean
  /** One of an earlier period is still to be made or said. */
  readonly older: boolean
  /** How many slots of its period are still to be run. */
  readonly open: number
  /** How many results of its period are on disk. */
  readonly kept: number
}

/** `over`: nothing is to be done, and where nothing came of its period, nothing is said either. */
export function beatDoes(b: BeatSeen): 'wait' | 'make' | 'say' | 'over' {
  if (b.said) return 'over'
  if (b.older) return 'wait'
  if (b.made) return 'say'
  if (b.now < b.ends) return 'wait'
  if (b.open > 0) return 'wait'
  if (b.kept === 0) return 'over'
  return 'make'
}

// --- The next look -------------------------------------------------------------------------------------

/** What is due first. Null is nothing. */
export const sooner = (owed: number | null, due: number): number => owed === null || due < owed ? due : owed

/** When to look for what is due at `due`. */
export const wakeAt = (due: number, restsUntil: number): number => Math.max(due, restsUntil)

/** Until when no look comes after one that ended now, `vain` of them in a row having failed. There always is a rest, so a look that finds the same thing due for ever can't spin. */
export const restAfter = (vain: number, now: number, least: number, most: number): number => now + Math.min(most, least * 2 ** vain)
