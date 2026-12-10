// SPDX-License-Identifier: MIT
// A writer authorizes a finite prefix. Neither per-poll nor per-IRQ log facts
// are required, and an unrelated client cannot supply the next machine state.
import { derive } from 'chronolog:derive'

export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('writer', tx.author)) return { ok: false, code: 'linux:writer_required' }
    const { target, predecessor } = tx.payload ?? {}
    const step = state?.step ?? 0
    const initial = state?.resultRef ?? ctx.config.seed
    const fn = ctx.config.derive.descriptors[0]
    if (tx.intent !== 'runTo' || !Number.isSafeInteger(target) || target <= step ||
        target - step > 8 || target > ctx.config.maxSteps) return { ok: false, code: 'linux:invalid_target' }
    if (predecessor !== initial || (state && state.fn !== fn)) return { ok: false, code: 'linux:stale_predecessor' }
    let next = initial
    const steps = [...(state?.steps ?? [])]
    for (let index = step; index < target; index++) {
      const result = derive({ fn, inputs: { state: next }, context: null })
      if (result.rejected) return { ok: false, code: result.rejected }
      steps.push({ predecessor: next, derivationRef: result.derivationRef, resultRef: result.resultRef })
      next = result.resultRef
    }
    return { ok: true, state: { fn, step: target, resultRef: next, steps } }
  },
  query(state) { return state ?? null },
}
