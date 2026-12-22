// Apply only the current signed fact's staged writes. Each action runs with the
// original tx, never an identity supplied by Wasm or by the applyFrom payload.
/** @import { OsTx, Refusal, StagedWrites, TopicEvent } from './shapes.mjs' */
/**
 * @template S
 * @typedef {{ ok: true, state: S, events?: readonly TopicEvent[] } | Refusal} StagedOutcome
 */
/**
 * @template S
 * @param {S} state
 * @param {Pick<OsTx<unknown>, 'opId' | 'updates' | 'updateIndex'>} tx
 * @param {{ topic(name: string): unknown }} ctx
 * @param {{ source: unknown, code: string,
 *   apply(state: S, command: string | undefined, args: Record<string, unknown> | undefined, index: number): StagedOutcome<S> }} options
 * @returns {StagedOutcome<S>}
 */
export function applyStagedTopic(state, tx, ctx, { source, code, apply }) {
  const updates = tx.updates
  const index = tx.updateIndex
  const target = updates?.[index]?.topic
  if (typeof source !== 'string' || typeof target !== 'string' || source === target ||
      !updates.slice(0, index).some(update => update.topic === source)) {
    return { ok: false, code: `${code}:nothing_to_apply` }
  }
  const staged = /** @type {{ staged?: StagedWrites | null } | undefined} */ (ctx.topic(source))?.staged
  if (staged?.opId !== tx.opId || !staged.topics || typeof staged.topics !== 'object') {
    return { ok: false, code: `${code}:nothing_to_apply` }
  }
  const commands = Object.hasOwn(staged.topics, target) ? staged.topics[target] : []
  if (!Array.isArray(commands)) return { ok: false, code: `${code}:invalid_staged_write` }
  let next = state
  /** @type {TopicEvent[]} */
  const events = []
  for (const [i, write] of commands.entries()) {
    const result = apply(next, write?.command, write?.arguments, i)
    if (!result.ok) return result
    next = result.state
    if (result.events) events.push(...result.events)
  }
  return { ok: true, state: next, events }
}

/** @param {unknown} value @param {readonly string[]} fields @returns {value is Record<string, unknown>} */
export const fieldsMatch = (value, fields) => !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
