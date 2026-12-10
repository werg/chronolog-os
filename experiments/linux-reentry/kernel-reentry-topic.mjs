// SPDX-License-Identifier: MIT
import { derive } from 'chronolog:derive'

// The binding pins a bounded sequence of requests. A writer may adopt one
// edge or a prefix in one transaction, and may cancel only the current cut.
export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('writer', tx.author)) return { ok: false, code: 'reentry:writer_required' }
    const { derive: { descriptors: [fn] }, requests } = ctx.config
    const { logId, topic, notifyCompletion, maxTransitions } = ctx.config
    const from = state?.sequence ?? 0
    const invalid = { ok: false, code: 'reentry:stale_or_invalid_command' }
    if (logId !== ctx.logId || tx.importedFrom || tx.historyInclusion || requests.length > maxTransitions) return invalid
    if ((state !== null && state.status !== 'runnable') || from >= requests.length ||
        tx.payload?.predecessor !== requests[from].predecessor) return invalid
    const fields = Object.keys(tx.payload)
    if (tx.intent === 'cancel' && fields.length === 1) {
      return { ok: true, state: { status: 'cancelled', sequence: from, predecessor: tx.payload.predecessor,
        definition: requests[from].definition, stateRef: requests[from].stateRef, intentionsRef: null } }
    }
    const through = fields.length === 1 ? from + 1 : tx.payload.through
    if (tx.intent !== 'resume' || fields.length > 2 || !Number.isSafeInteger(through) ||
        through <= from || through > requests.length) return invalid
    for (let index = from; index < through; index++) {
      const inputs = requests[index]
      if (inputs.sequence !== index + 1 || (state !== null && (state.definition !== inputs.definition ||
          state.status !== 'runnable' || state.stateRef !== inputs.stateRef))) return invalid
      state = derive({ fn, inputs, context: null })
    }
    // Only the exact end of the approved prefix can produce a receipt.
    // The sealed effects topic decides release separately, after settlement.
    if (notifyCompletion && (through === maxTransitions || state.status === 'terminated')) {
      const payload = { logId, definition: state.definition, predecessor: state.predecessor,
        sequence: state.sequence, stateRef: state.stateRef }
      state = { ...state, completion: { id: ctx.effectId('prefix-complete'), topic, payload } }
    }
    return { ok: true, state }
  },
  query(state) { return state ?? null },
}
