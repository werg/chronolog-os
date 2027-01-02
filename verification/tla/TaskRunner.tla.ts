// SPDX-License-Identifier: MIT
// One seat of standing tasks: three slots in two periods, what of them is on disk, the two beats, and a log that may lose an entry. What is done next is what
// the functions of packages/wasm-os/src/task-step.ts say, run here themselves. tests/task-model.test.ts checks it, and once more with each rule left out.
// Everything that isn't on disk is gone at a crash, which comes at any point. Slot `a` has a seat after this one, and `b` one before it.
// The log takes a beat in the next period alone. That is left out here: what comes to pass does so if the device is there in time.
import { beatDoes, endOf, goesOnUntil, keeps, periodOf, slotDoes, stepsInAt, type BeatSeen, type SlotSeen } from '../../packages/wasm-os/src/task-step.ts'

type Slot = 'a' | 'b' | 'c'
type Beat = 'first' | 'second'
type Wrong = 'nothing' | 'two outputs' | 'again' | 'too early' | 'too late' | 'needless' | 'cut short' | 'out of order' | 'empty'
const END = 24
/** Time goes on by half a period. */
const STEP = 4
const BEAT_MS = 8
const MAX_TROUBLE = 2
const BEGINS: Record<Slot, number> = { a: 0, b: 4, c: 8 }

let now = 0
/** What is run at the moment. */
let flying: Slot | 'none' = 'none'
/** Crashes, failures and lost entries. A slot that is run again after one brings other bytes: an output is never sealed twice to the same ones. */
let trouble = 0
/** On disk: which output of a slot is there, 0 for none, and up to which period the beats are made. */
let kept: Record<Slot, number> = { a: 0, b: 0, c: 0 }
let through = -1
let made: Record<Beat, boolean> = { first: false, second: false }
/** Which output of a slot the file of its beat has. */
let filed: Record<Slot, number> = { a: 0, b: 0, c: 0 }
/** In the log, and whether this device knows that it is there. */
let told: Record<Slot, number> = { a: 0, b: 0, c: 0 }
let arrived: Record<Beat, boolean> = { first: false, second: false }
let known: Record<Beat, boolean> = { first: false, second: false }
/** The seat before this one has said that it did `b`. */
let earlier = false
let wrong: Wrong = 'nothing'

/** When the seat after this one begins with `a`. */
const NEXT = stepsInAt(8, 0, BEAT_MS)

const closed = (s: Slot) => periodOf(BEGINS[s], BEAT_MS) <= through
const slot = (s: Slot): SlotSeen => ({
  now, begins: BEGINS[s], until: goesOnUntil(BEGINS[s], s === 'a' ? NEXT : null, periodOf(BEGINS[s], BEAT_MS), BEAT_MS), closed: closed(s), kept: kept[s] > 0, earlier: s === 'b' && earlier, tries: 0,
})
const open = (s: Slot) => slotDoes(slot(s)) === 'run' ? 1 : 0
const has = (s: Slot) => kept[s] > 0 ? 1 : 0
const first = (): BeatSeen => ({ now, ends: endOf(0, BEAT_MS), made: made.first, said: known.first, older: false, open: open('a') + open('b'), kept: has('a') + has('b') })
const second = (): BeatSeen => ({ now, ends: endOf(1, BEAT_MS), made: made.second, said: known.second, older: beatDoes(first()) !== 'over', open: open('c'), kept: has('c') })

/**
 * @noDeadlock
 * @fair
 */
export const tick = () => { if (now < END) now += STEP }

/** @fair */
export const start = (s: Slot) => {
  if (flying !== 'none' || slotDoes(slot(s)) !== 'run') return
  if (now < BEGINS[s]) wrong = 'too early'
  if (s === 'a' && now >= NEXT) wrong = 'too late'
  if (s === 'b' && earlier) wrong = 'needless'
  if (kept[s] > 0 || filed[s] > 0) wrong = 'again'
  flying = s
}
/** @fair */
export const finish = () => {
  if (flying === 'none') return
  const s = flying
  if (keeps(closed(s))) kept[s] = trouble + 1
  flying = 'none'
}
export const stepsIn = () => { if (!earlier) earlier = true }
/** The run fails, or the device does. */
export const crash = () => {
  if (trouble >= MAX_TROUBLE) return
  trouble += 1
  flying = 'none'
}

/** @fair */
export const make = (b: Beat) => {
  if (beatDoes(b === 'first' ? first() : second()) !== 'make') return
  if (b === 'first') {
    if (kept.a === 0 && kept.b === 0) wrong = 'empty'
    if (open('a') + open('b') > 0) wrong = 'cut short'
    if (now < 8) wrong = 'too early'
    filed = { ...filed, a: kept.a, b: kept.b }
    kept = { ...kept, a: 0, b: 0 }
    through = 0
  } else {
    if (kept.c === 0) wrong = 'empty'
    if (open('c') > 0) wrong = 'cut short'
    if (now < 16) wrong = 'too early'
    filed = { ...filed, c: kept.c }
    kept = { ...kept, c: 0 }
    through = 1
  }
  made[b] = true
}
/** @fair */
export const say = (b: Beat, lost: boolean) => {
  if (beatDoes(b === 'first' ? first() : second()) !== 'say') return
  if (lost && trouble >= MAX_TROUBLE) return
  if (lost) trouble += 1
  else {
    if (b === 'first') {
      if (arrived.first && (told.a !== filed.a || told.b !== filed.b)) wrong = 'two outputs'
      told = { ...told, a: filed.a, b: filed.b }
    } else {
      if (arrived.second && told.c !== filed.c) wrong = 'two outputs'
      if (!arrived.first && (made.first || kept.a + kept.b > 0)) wrong = 'out of order'
      told = { ...told, c: filed.c }
    }
    arrived[b] = true
  }
}
/**
 * The log's answer comes, or its state that is final: at any time after it took the entry, so the same may be said again before.
 * @fair
 */
export const learn = (b: Beat) => { if (arrived[b] && !known[b]) known[b] = true }

/** No slot stands in beats with two outputs. */
export const oneOutput = () => wrong !== 'two outputs'
/** What is on disk or in a beat is not run again. */
export const notAgain = () => wrong !== 'again'
/** Nothing is run before it is due, and no beat is made before its period is over. */
export const notEarly = () => wrong !== 'too early'
/** Once it is the next seat's, this one doesn't begin with it. */
export const notLate = () => wrong !== 'too late'
/** What a seat before this one did isn't done again. */
export const notNeedless = () => wrong !== 'needless'
/** No beat is made while one of its slots can still be run. */
export const whole = () => wrong !== 'cut short'
/** Beats come in the order of their periods. */
export const inOrder = () => wrong !== 'out of order'
export const neverEmpty = () => wrong !== 'empty'
/** Nothing stays on disk for a beat that is made already. */
export const nothingLeft = () => !(kept.a > 0 && through >= 0) && !(kept.b > 0 && through >= 0) && !(kept.c > 0 && through >= 1)

const aTold = () => told.a > 0
const cTold = () => told.c > 0
/**
 * What was kept gets into the log, whatever crashes.
 * @leadsTo aTold
 */
export const aComes = () => kept.a > 0
/** @leadsTo cTold */
export const cComes = () => kept.c > 0
