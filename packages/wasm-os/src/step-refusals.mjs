// SPDX-License-Identifier: MIT
// Portable: browsers and Workers load it.
// When to submit a refused process step again. A refusal leaves the process as it was, and is itself
// a write that updates the page: whoever steps a process on each update would submit the same step
// for ever.

/** The longest a refused step waits before it is submitted once more. */
export const MAX_REFUSED_WAIT_MS = 300_000

/**
 * Whether the program itself makes this step fail: its output is too large, it crashed
 * (`proc:wasi:…`), or what it wrote takes more than one write may (`vm:fuel_exhausted`). Every
 * device refuses it, now and later.
 * @param {unknown} error
 */
export function failsAlways(error) {
  const { code, reason, message } = /** @type {{ code?: unknown, reason?: unknown, message?: unknown }} */ (error ?? {})
  return [code, reason, message].some(text => /(?:^|:)proc:wasi:/u.test(String(text ?? ''))) || overBudget(error)
}

/**
 * Whether what a step wrote takes more than one write of the page may, so the process can never go on.
 * @param {unknown} error
 */
export function overBudget(error) {
  const { code, reason, message } = /** @type {{ code?: unknown, reason?: unknown, message?: unknown }} */ (error ?? {})
  return [code, reason, message].some(text => /(?:^|:)vm:fuel_exhausted(?::|$)/u.test(String(text ?? '')))
}

/** Whether the log refused the step, as opposed to a write lost on its way. @param {unknown} error */
function wasRefused(error) {
  const { outcome, refused, code, reason } = /** @type {{ outcome?: unknown, refused?: unknown, code?: unknown, reason?: unknown }} */ (error ?? {})
  return outcome === 'rejected' || refused === true || [code, reason].some(text => String(text ?? '').startsWith('proc:'))
}

/** What a step of `proc` starts from: a refused step is the same step while this is the same. @param {object} proc */
export function stepBasis(proc) {
  const { incarnation, step, checkpointRoot, stateRoot, status, pendingContinuation, nextDeadlineMs } = /** @type {Partial<import('./shapes.mjs').ProcRecord>} */ (proc)
  return JSON.stringify([incarnation, step, checkpointRoot, stateRoot, status, pendingContinuation?.stepId, nextDeadlineMs])
}

/**
 * The refused steps of the processes one driver steps, by a key of its own (a pid) and the step's
 * basis. A step that fails always waits for ever, any other refused one twice as long each time, and
 * one lost on its way always `retryMs`.
 * @param {{ now?: () => number, retryMs?: number }} [options]
 */
export function stepRefusals({ now = () => Date.now(), retryMs = 1000 } = {}) {
  /** @type {Map<string, { basis: string, count: number, until: number }>} */
  const refused = new Map()
  const of = (/** @type {string} */ key, /** @type {string} */ basis) => {
    const held = refused.get(key)
    return held?.basis === basis ? held : null
  }
  return {
    /**
     * Note a failed step; returns when it may be submitted again (`Infinity`: never). With `moved`,
     * the first time at once: the process is said to have moved on, so the next look shows another.
     * @param {string} key @param {string} basis @param {unknown} error @param {{ moved?: boolean }} [options]
     */
    note(key, basis, error, { moved = false } = {}) {
      const count = (of(key, basis)?.count ?? 0) + (moved || wasRefused(error) ? 1 : 0)
      const until = failsAlways(error) ? Infinity
        : now() + (moved && count === 1 ? 0 : Math.min(MAX_REFUSED_WAIT_MS, retryMs * 2 ** Math.max(0, count - 1)))
      refused.set(key, { basis, count, until })
      return until
    },
    /** When this step may be submitted; null: now. @param {string} key @param {string} basis */
    waits(key, basis) {
      const until = of(key, basis)?.until ?? 0
      return until > now() ? until : null
    },
    /** How often this step was refused. @param {string} key @param {string} basis */
    count: (key, basis) => of(key, basis)?.count ?? 0,
    /** Forget every key not in `keys`. @param {{ has(key: string): boolean }} keys */
    keep(keys) { for (const key of refused.keys()) if (!keys.has(key)) refused.delete(key) },
  }
}
