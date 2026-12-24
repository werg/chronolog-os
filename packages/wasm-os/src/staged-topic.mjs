// Apply what another topic of the domain sent with this write (`applies`). Each command runs with the
// original tx, never an identity supplied by Wasm.
/** @import { OsTx, Refusal, StagedCommand, TopicEvent } from './shapes.mjs' */
/**
 * @template S
 * @typedef {{ ok: true, state: S, events?: readonly TopicEvent[] } | Refusal} StagedOutcome
 */
/**
 * The commands of an `applyFrom`, in order, all or none. The fold alone makes one, from a topic the
 * binding names (`config.takesFrom`); `tx.from` says which.
 * @template S
 * @param {S} state
 * @param {Pick<OsTx<{ commands?: unknown }>, 'payload'>} tx
 * @param {(state: S, command: string | undefined, args: Record<string, unknown> | undefined, index: number) => StagedOutcome<S>} apply
 * @returns {StagedOutcome<S>}
 */
export function applySent(state, tx, apply) {
  let next = state
  /** @type {TopicEvent[]} */
  const events = []
  for (const [i, write] of /** @type {readonly StagedCommand[]} */ (tx.payload.commands).entries()) {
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
