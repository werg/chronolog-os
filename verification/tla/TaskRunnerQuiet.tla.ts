// SPDX-License-Identifier: MIT
// A standby in a log in which nobody writes: no time is closed there unless somebody asks for it. The rules are the functions of
// packages/wasm-os/src/task-step.ts, run here themselves. tests/task-model.test.ts checks it, and once more with each rule left out.
import { asksFinal, knownAt, slotDoes } from '../../packages/wasm-os/src/task-step.ts'

type Wrong = 'nothing' | 'needless' | 'asked too early'
const END = 5
/** When the standby begins. What the seat before it says is there before. */
const BEGINS = 3
const UNTIL = 9

let now = 0
/** Up to when the log is final. */
let final = 0
/** Up to when those who vote were asked to close it. */
let asked = 0
/** When the seat before this one said that it did the slot; null: it didn't. */
let said: number | null = null
let ran = false
let wrong: Wrong = 'nothing'

/**
 * @noDeadlock
 * @fair
 */
export const tick = () => { if (now < END) now += 1 }
export const says = () => { if (said === null && now < BEGINS) said = now }
/** Somebody else writes, and that is final. */
export const write = () => { if (final < now) final = now }
/** @fair */
export const look = () => {
  const does = slotDoes({ now: knownAt(1, now, final), begins: BEGINS, until: UNTIL, closed: false, kept: ran, earlier: said !== null && said <= final, tries: 0 })
  if (does === 'run') {
    if (said !== null) wrong = 'needless'
    ran = true
  } else if (does === 'wait' && asksFinal(now, BEGINS)) {
    if (now < BEGINS) wrong = 'asked too early'
    asked = BEGINS
  }
}
/**
 * They close what was asked for, once it has passed.
 * @fair
 */
export const vote = () => { if (final < asked && asked <= now) final = asked }

/** What the seat before it said isn't done again, however late this one hears of it. */
export const notNeedless = () => wrong !== 'needless'
/** Nobody is asked for a time that is still to come. */
export const askedInTime = () => wrong !== 'asked too early'

const done = () => ran || said !== null
/**
 * Where nobody else did it the standby does.
 * @leadsTo done
 */
export const isRun = () => now >= BEGINS
