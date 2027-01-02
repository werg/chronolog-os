// SPDX-License-Identifier: MIT
// The run of one slot that asks the outside three things, one after the other: it reads something, asks for something that is paid, and asks for that once more, which
// its task doesn't allow. The device may crash at any point, also while a request is on its way. What is done next is what `askDoes` of
// packages/wasm-os/src/task-step.ts says, run here itself. tests/task-model.test.ts checks it, and once more with each rule left out.
// A run that is made again after a crash gets the answers that are on disk, and so asks the same as before.
import { askDoes } from '../../packages/wasm-os/src/task-step.ts'

type Ask = 'read' | 'paid' | 'more'
const MAX_TROUBLE = 3
/** How often the site is asked in a day at most. */
const PER_DAY = 3

/** On disk: that a request goes out, what came of it, and how many went out today. */
let marked: Record<Ask, boolean> = { read: false, paid: false, more: false }
let answered: Record<Ask, boolean> = { read: false, paid: false, more: false }
let counted = 0
/** What is on its way, and whether the site has it. */
let flying: Ask | 'none' = 'none'
let arrived = false
/** How often the site got each. */
let got: Record<Ask, number> = { read: 0, paid: 0, more: 0 }
let trouble = 0

const next = (): Ask | 'none' => !answered.read ? 'read' : !answered.paid ? 'paid' : !answered.more ? 'more' : 'none'

/**
 * @noDeadlock
 * @fair
 */
export const look = () => {
  const ask = next()
  if (flying !== 'none' || ask === 'none') return
  const does = askDoes({ sent: marked[ask], safe: ask === 'read', before: ask === 'more' ? 1 : 0, most: 1, today: counted, perDay: PER_DAY })
  if (does === 'send') {
    marked[ask] = true
    counted += 1
    flying = ask
    arrived = false
  } else answered[ask] = true
}
/** @fair */
export const arrive = () => {
  if (flying === 'none' || arrived) return
  const ask = flying
  got[ask] = got[ask] + 1
  arrived = true
}
/** @fair */
export const come = () => {
  if (flying === 'none' || !arrived) return
  const ask = flying
  answered[ask] = true
  flying = 'none'
  arrived = false
}
export const crash = () => {
  if (trouble >= MAX_TROUBLE || flying === 'none') return
  trouble += 1
  flying = 'none'
  arrived = false
}

/** What is paid for is never sent twice, whatever crashes. */
export const paidOnce = () => got.paid <= 1
/** No more of a kind goes out than the task allows. */
export const withinTask = () => got.more === 0
/** Nor more than this device allows in a day. */
export const withinDay = () => got.read + got.paid + got.more <= PER_DAY

const ended = () => answered.more
/**
 * The program gets to its end, whatever crashes.
 * @leadsTo ended
 */
export const goesOn = () => marked.read
