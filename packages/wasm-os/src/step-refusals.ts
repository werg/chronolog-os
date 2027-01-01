// SPDX-License-Identifier: MIT
// Portable: browsers and Workers load it.
// When to submit a refused process step again. A refusal leaves the process as it was, and is itself
// a write that updates the page: whoever steps a process on each update would submit the same step
// for ever.

import type { ProcFence, ProcRecord } from './shapes.ts'

/** What a step has to find, to go on from `at` and nothing else. The checkpoint's bare hash: a `cas:` reference would bring the process's memory along with each step. */
export const stepFence = (at: NonNullable<ProcRecord['pendingContinuation']>): ProcFence =>
  ({ incarnation: at.incarnation, checkpoint: String(at.checkpointRoot).slice('cas:sha256-'.length), consumedStepId: at.stepId })

/** The longest a refused step waits before it is submitted once more. */
export const MAX_REFUSED_WAIT_MS = 300_000

/**
 * Whether the program itself makes this step fail: its output is too large, it crashed
 * (`proc:wasi:…`), or what it wrote takes more than one write may (`vm:fuel_exhausted`). Every
 * device refuses it, now and later; `proc:wasi:another_writer` (a first step that would write for
 * another account) every time this device signs it.
 */
export function failsAlways(error: unknown) {
  const { code, reason, message } = ((error ?? {}) as { code?: unknown, reason?: unknown, message?: unknown })
  return [code, reason, message].some(text => typeof text === 'string' && /(?:^|:)proc:wasi:/u.test(text)) || overBudget(error)
}

/** Whether what a step wrote takes more than one write of the page may, so the process can never go on. */
export function overBudget(error: unknown) {
  const { code, reason, message } = ((error ?? {}) as { code?: unknown, reason?: unknown, message?: unknown })
  return [code, reason, message].some(text => typeof text === 'string' && /(?:^|:)vm:fuel_exhausted(?::|$)/u.test(text))
}

/** Whether the log refused the step, as opposed to a write lost on its way. */
function wasRefused(error: unknown) {
  const { outcome, refused, code, reason } = ((error ?? {}) as { outcome?: unknown, refused?: unknown, code?: unknown, reason?: unknown })
  return outcome === 'rejected' || refused === true || [code, reason].some(text => typeof text === 'string' && text.startsWith('proc:'))
}

/**
 * Whether the log refused this because the process is no longer where it was: another device stepped it, an answer from outside
 * did (then its input is read already), or it ended.
 */
export function movedOn(error: unknown): boolean {
  const { outcome, reason } = ((error ?? {}) as { outcome?: unknown, reason?: unknown })
  return outcome === 'rejected' && /^proc:(?:continuation_fenced|input_pending|terminated|already_terminated|unknown_pid)$/u.test(String(reason))
}

/** What a step of `proc` starts from: a refused step is the same step while this is the same. */
export function stepBasis(proc: object) {
  const { incarnation, step, checkpointRoot, stateRoot, status, pendingContinuation, nextDeadlineMs } = (proc as Partial<import('./shapes.ts').ProcRecord>)
  return JSON.stringify([incarnation, step, checkpointRoot, stateRoot, status, pendingContinuation?.stepId, nextDeadlineMs])
}

/**
 * The refused steps of the processes one driver steps, by a key of its own (a pid) and the step's
 * basis. A step that fails always waits for ever, any other refused one twice as long each time, and
 * one lost on its way always `retryMs`.
 */
export function stepRefusals({ now = () => Date.now(), retryMs = 1000 }: { now?: () => number, retryMs?: number } = {}) {
  const refused: Map<string, { basis: string, count: number, until: number }> = new Map()
  const of = (key: string, basis: string) => {
    const held = refused.get(key)
    return held?.basis === basis ? held : null
  }
  return {
    /**
     * Note a failed step; returns when it may be submitted again (`Infinity`: never). With `moved`,
     * the first time at once: the process is said to have moved on, so the next look shows another.
     */
    note(key: string, basis: string, error: unknown, { moved = false }: { moved?: boolean } = {}) {
      const count = (of(key, basis)?.count ?? 0) + (moved || wasRefused(error) ? 1 : 0)
      const until = failsAlways(error) ? Infinity
        : now() + (moved && count === 1 ? 0 : Math.min(MAX_REFUSED_WAIT_MS, retryMs * 2 ** Math.max(0, count - 1)))
      refused.set(key, { basis, count, until })
      return until
    },
    /** When this step may be submitted; null: now. */
    waits(key: string, basis: string) {
      const until = of(key, basis)?.until ?? 0
      return until > now() ? until : null
    },
    /** How often this step was refused. */
    count: (key: string, basis: string) => of(key, basis)?.count ?? 0,
    /** Forget what was refused of `key`: it went through, or is not tried again. */
    forget(key: string) { refused.delete(key) },
    /** Forget every key not in `keys`. */
    keep(keys: { has(key: string): boolean }) { for (const key of refused.keys()) if (!keys.has(key)) refused.delete(key) },
  }
}
