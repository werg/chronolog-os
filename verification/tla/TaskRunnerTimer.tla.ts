// SPDX-License-Identifier: MIT
// When the runner of standing tasks looks again: one timer, and one look at a time (`Bell` of packages/wasm-os/src/task-runner.ts). The rules are the functions
// of packages/wasm-os/src/task-step.ts, run here themselves. tests/task-model.test.ts checks it, and once more with each rule left out.
import { restAfter, sooner, wakeAt } from '../../packages/wasm-os/src/task-step.ts'

const END = 12
const LEAST = 1
const MOST = 4

let now = 0
let timer: number | null = null
let looking = false
let vain = 0
let restsUntil = 0
/** Since or from when something is due; null: nothing. */
let owed: number | null = null
/** When something came up that no look has begun after; null: nothing. Nothing of the runner's: it is what `owed` has to cover. */
let news: number | null = null
/** Whether a look succeeds: the disk may be full, or the log out of reach. */
let possible = true
/** All looks. */
let looks = 0
/** Looks in a row that failed, and when the first of them was. */
let failed = 0
let firstAt = 0

const plan = () => { if (!looking && owed !== null) timer = wakeAt(owed, restsUntil) }

/**
 * Time stands still while a timer that rang is not heard, and during a look.
 * @noDeadlock
 */
export const tick = () => { if (now < END && !looking && !(timer !== null && timer <= now)) now += 1 }
/** News of the log, or a run that ended: at any time, also during a look. */
export const change = () => {
  if (news === null) news = now
  owed = sooner(owed, now)
  plan()
}
export const breaks = () => { if (possible) possible = false }
export const mends = () => { if (!possible) possible = true }
export const rings = () => {
  if (timer === null || timer > now || looking) return
  timer = null
  owed = null
  news = null
  looking = true
  looks += 1
}
/** A look ends, and says what is due next: in so many steps (0: already, and again each time), or 9 for nothing. */
export const looked = (next: 0 | 1 | 3 | 9) => {
  if (!looking) return
  looking = false
  if (possible) {
    vain = 0
    failed = 0
    if (next !== 9) owed = sooner(owed, now + next)
  } else {
    if (failed === 0) firstAt = now
    failed += 1
    vain = Math.min(vain + 1, 3)
    owed = sooner(owed, now)
  }
  restsUntil = restAfter(vain, now, LEAST, MOST)
  plan()
}

/** What is due is never forgotten. */
export const remembered = () => owed === null || looking || timer !== null
/** Where nothing failed, a look comes as soon as something is due, or after the least rest. */
export const soon = () => vain > 0 || ((owed === null || now <= owed + LEAST) && (news === null || now <= news + LEAST))
/** After a failure too it never takes longer than the longest rest. */
export const again = () => timer === null || owed === null || timer <= Math.max(owed, now + MOST)
/** However often something is due at once, there are no more looks than least rests. */
export const neverSpins = () => looks <= now + 1
/** What keeps failing is tried more and more seldom. */
export const seldom = () => (failed - 2) * 3 <= now - firstAt
