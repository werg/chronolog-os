// SPDX-License-Identifier: MIT
// Two seats of a task that goes by a row: who shows the log that the row has changed, and when. The rules are the functions of
// packages/wasm-os/src/task-step.ts, run here themselves. tests/task-model.test.ts checks it, and once more with each rule left out.
// Each device looks once in each step of time, in any order. What a seat shows the log has at once: that it is final later costs an entry too many, and no more,
// since the program makes a slot only of another value.
import { noticedAt, rowDoes } from '../../packages/wasm-os/src/task-step.ts'

type Seat = 'first' | 'standby'
type Value = 0 | 1 | 2
type Wrong = 'nothing' | 'after the end' | 'nothing new' | 'needless'
const END = 8
const GRACE = 2
const MAX_CHANGES = 3
/** Later than this nothing changes, so that there is time to see it. */
const LAST_CHANGE = 4

let now = 0
/** The row's value in the newest signed state, and the one that the log goes by. */
let signed: Value = 0
let held: Value = 0
/** The row went back to the value that the log had. A seat that looked before and after it can't tell this from a value that stayed. */
let returned = false
let changes = 0
/** How often the log was shown one. */
let shows = 0
let ended = false
/** The device of the first seat is off for good. */
let away = false
let noticed: Record<Seat, number | null> = { first: null, standby: null }
/** What `shows` was when a seat looked last. */
let knew: Record<Seat, number> = { first: 0, standby: 0 }
let looked: Record<Seat, boolean> = { first: false, standby: false }
let wrong: Wrong = 'nothing'

/**
 * @noDeadlock
 * @fair
 */
export const tick = () => {
  if (now >= END || !looked.standby || (!looked.first && !away)) return
  now += 1
  looked = { first: false, standby: false }
}
export const change = (to: Value) => {
  if (changes >= MAX_CHANGES || now > LAST_CHANGE || to === signed) return
  changes += 1
  signed = to
  if (to === held) returned = true
}
export const end = () => { if (!ended) ended = true }
export const leave = () => { if (!away) away = true }
/** @fair */
export const look = (s: Seat) => {
  if (looked[s] || (s === 'first' && away)) return
  const since = noticedAt(noticed[s], signed !== held, knew[s] !== shows, now)
  noticed[s] = since
  knew[s] = shows
  looked[s] = true
  if (rowDoes({ now, noticed: since, seat: s === 'first' ? 0 : 1, graceMs: GRACE, over: ended }) !== 'show') return
  if (ended) wrong = 'after the end'
  else if (signed === held) wrong = 'nothing new'
  else {
    if (s === 'standby' && !away && !returned) wrong = 'needless'
    shows += 1
    held = signed
  }
}

/** The log refuses a change of a task that has ended. */
export const notAfterEnd = () => wrong !== 'after the end'
/** Nobody shows the value that the log has. */
export const onlyNews = () => wrong !== 'nothing new'
/**
 * As long as the first seat is there nobody else shows anything. But for a row that went back in between: there the first seat may have found nothing new at each
 * of its looks, and the standby another value at each of its own. Then the standby can be the one that shows it, and it is shown once all the same (`onlyNews`).
 */
export const oneShows = () => wrong !== 'needless'

const settled = () => signed === held || ended
/**
 * The log gets to know of each change that stays, also if the first seat is away.
 * @leadsTo settled
 */
export const isShown = () => signed !== held
