// SPDX-License-Identifier: MIT
//! What an executor or a checker does next about one ask. A pure function without imports: `executor.ts` only
//! carries out its effects, and `verification/tla/RunExecutor.tla` takes its answers from this very text
//! (docs/VERIFICATION.md, "Models"). Each rule that `RunExecutor.observations.ts` leaves out as a control is one line here.
//!
//! An effect is answered by one event. What is said is on disk before it is sent, and what is on disk is all that is
//! ever sent: so a crash, a lost answer or a second look at the desk can't bring about a second word.

import type { RunRefusal } from '@chronolog/derivations/runs'

/** An executor owes an answer: a claim or a refusal. A checker reports what it ran itself, or that it was given nothing to run; else it keeps silent. */
export type RunRole = 'executor' | 'checker'

/** What is said of an ask: the 40 bytes of `saidOf` in hex, why not, or (a checker) that the opening gives no work. */
export type RunWord = { readonly kind: 'claim', readonly said: string } | { readonly kind: 'refuse', readonly code: RunRefusal } | { readonly kind: 'unopened' }

export type RunState =
  | { readonly phase: 'idle' }
  /** `tries`: how often this device failed at it. */
  | { readonly phase: 'running', readonly request: string, readonly tries: number }
  | { readonly phase: 'keeping' | 'sending', readonly request: string, readonly word: RunWord }
  | { readonly phase: 'over' }

export type RunEvent =
  /** The desk shows it, so it is final and open. `kept`: the word on disk from before, or null. */
  | { readonly type: 'asked', readonly request: string, readonly kept: RunWord | null }
  /** The sandbox ran this request to its end. */
  | { readonly type: 'ran', readonly request: string, readonly said: string }
  /** A checker's opening gives no work. */
  | { readonly type: 'unopened', readonly request: string }
  /** It can't be done, and trying again won't help. */
  | { readonly type: 'failed', readonly request: string, readonly code: RunRefusal }
  /** This device failed, which says nothing about the request. */
  | { readonly type: 'hitch', readonly request: string }
  | { readonly type: 'kept' | 'unkept' | 'sent' | 'unsent' }
  /** The deadline has passed. */
  | { readonly type: 'past' }

export type RunEffect =
  | { readonly do: 'run', readonly tries: number }
  | { readonly do: 'keep' | 'send', readonly word: RunWord }

/** How often a request is tried where this device fails at it. */
export const RUN_TRIES = 3

export const IDLE: RunState = { phase: 'idle' }
const OVER: RunState = { phase: 'over' }

/** The next state, and what is to be done. Null: nothing new, and what is being done goes on. */
export function step(state: RunState, event: RunEvent, role: RunRole): readonly [RunState, RunEffect | null] {
  if (state.phase === 'over') return [state, null]
  if (event.type === 'past') return [OVER, null]
  switch (state.phase) {
    case 'idle':
      if (event.type !== 'asked') return [state, null]
      if (event.kept !== null) return [{ phase: 'sending', request: event.request, word: event.kept }, { do: 'send', word: event.kept }]
      return [{ phase: 'running', request: event.request, tries: 0 }, { do: 'run', tries: 0 }]
    case 'running':
      if (event.type !== 'ran' && event.type !== 'unopened' && event.type !== 'failed' && event.type !== 'hitch') return [state, null]
      if (event.request !== state.request) return [state, null]
      if (event.type === 'ran') return keep(state.request, { kind: 'claim', said: event.said })
      if (event.type === 'unopened') return keep(state.request, { kind: 'unopened' })
      if (event.type === 'hitch' && state.tries + 1 < RUN_TRIES) return [{ ...state, tries: state.tries + 1 }, { do: 'run', tries: state.tries + 1 }]
      if (role === 'checker') return [OVER, null]
      return keep(state.request, { kind: 'refuse', code: event.type === 'failed' ? event.code : 'busy' })
    case 'keeping':
      if (event.type === 'unkept') return [state, { do: 'keep', word: state.word }]
      if (event.type === 'kept') return [{ ...state, phase: 'sending' }, { do: 'send', word: state.word }]
      return [state, null]
    case 'sending':
      if (event.type === 'unsent') return [state, { do: 'send', word: state.word }]
      if (event.type === 'sent') return [OVER, null]
      return [state, null]
  }
}

function keep(request: string, word: RunWord): readonly [RunState, RunEffect] {
  return [{ phase: 'keeping', request, word }, { do: 'keep', word }]
}
