// SPDX-License-Identifier: MIT
// The sealed effects program queries this read-only projection. It cannot
// invoke chronolog:derive or supply its own result, guest or predecessor.
export default {
  reduce() { return { ok: false, code: 'reentry:read_only' } },
  query(_state, input, ctx) {
    const { logId, topic, definition, maxTransitions } = ctx.config
    if (input?.query !== 'intention' || ctx.logId !== logId) return null
    const output = ctx.topic(topic)
    const receipt = output?.completion
    if (!receipt?.payload || typeof receipt.id !== 'string' || receipt.id.length === 0 ||
        typeof output.stateRef !== 'string' || typeof output.predecessor !== 'string' ||
        !Number.isSafeInteger(output.sequence) || output.sequence < 1 ||
        receipt.id !== input.arguments?.effectId || receipt.topic !== topic ||
        output.definition !== definition || output.sequence > maxTransitions ||
        (output.status !== 'terminated' && (output.status !== 'runnable' || output.sequence !== maxTransitions)) ||
        receipt.payload.logId !== logId || receipt.payload.definition !== definition ||
        receipt.payload.sequence !== output.sequence || receipt.payload.predecessor !== output.predecessor ||
        receipt.payload.stateRef !== output.stateRef) return null
    return receipt
  },
}
