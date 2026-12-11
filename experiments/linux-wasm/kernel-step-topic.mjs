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
    const { requests, logId } = ctx.config
    if (ctx.logId !== logId || tx.importedFrom || tx.historyInclusion ||
        tx.intent !== 'runTo' || !Number.isSafeInteger(target) || target <= step || target > requests.length ||
        target - step > 8 || target > ctx.config.maxSteps) return { ok: false, code: 'linux:invalid_target' }
    if (predecessor !== initial || (state && state.fn !== fn)) return { ok: false, code: 'linux:stale_predecessor' }
    let next = initial
    const steps = [...(state?.steps ?? [])]
    for (let index = step; index < target; index++) {
      const inputs = requests[index]
      if (inputs.sequence !== index + 1 || inputs.stateRef !== next) return { ok: false, code: 'linux:stale_predecessor' }
      const result = derive({ fn, inputs, context: null })
      if (result.rejected) return { ok: false, code: result.rejected }
      steps.push({ predecessor: next, continuationRef: result.predecessor, resultRef: result.stateRef })
      next = result.stateRef
    }
    return { ok: true, state: { fn, step: target, resultRef: next, steps } }
  },
  query(state) { return state ?? null },
}
