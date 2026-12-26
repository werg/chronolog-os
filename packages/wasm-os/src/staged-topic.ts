// Apply what another topic of the domain sent with this write (`applies`). Each command runs with the
// original tx, never an identity supplied by Wasm.
import type { Refusal, StagedCommand, TopicEvent } from './shapes.ts'
export type StagedOutcome<S> = { ok: true, state: S, events?: readonly TopicEvent[] } | Refusal
/**
 * The commands of an `applyFrom`, in order, all or none. The fold alone makes one, from a topic the
 * binding names (`config.takesFrom`); `tx.from` says which.
 */
export function applySent<S>(state: S, tx: { payload: object }, apply: (state: S, command: string | undefined, args: Record<string, unknown> | undefined, index: number) => StagedOutcome<S>): StagedOutcome<S> {
  let next = state
  const events: TopicEvent[] = []
  for (const [i, write] of (tx.payload as { commands: readonly StagedCommand[] }).commands.entries()) {
    const result = apply(next, write?.command, write?.arguments, i)
    if (!result.ok) return result
    next = result.state
    if (result.events) events.push(...result.events)
  }
  return { ok: true, state: next, events }
}

export const fieldsMatch = (value: unknown, fields: readonly string[]): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
