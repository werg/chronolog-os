// SPDX-License-Identifier: MIT
import { derive } from 'chronolog:derive'

// This topic signs one resumption of an admitted checkpoint. No client field
// can select an image, execution budget, clock, or successor.
export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('writer', tx.author)) return { ok: false, code: 'reentry:writer_required' }
    const { fn, inputs } = ctx.config.request
    if (tx.intent !== 'resume' || Object.keys(tx.payload ?? {}).length !== 1 ||
        tx.payload?.predecessor !== inputs.predecessor || state !== null) {
      return { ok: false, code: 'reentry:stale_or_invalid_command' }
    }
    return { ok: true, state: derive({ fn, inputs, context: null }) }
  },
  query(state) { return state ?? null },
}
