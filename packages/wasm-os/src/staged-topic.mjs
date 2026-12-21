// Apply only the current signed fact's staged writes. Each action runs with the
// original tx, never an identity supplied by Wasm or by the applyFrom payload.
export function applyStagedTopic(state, tx, ctx, /** @type {{ source?: any, code?: any, apply?: any }} */ { source, code, apply }) {
  const updates = tx.updates
  const index = tx.updateIndex
  const target = updates?.[index]?.topic
  if (typeof source !== 'string' || typeof target !== 'string' || source === target ||
      !updates.slice(0, index).some(update => update.topic === source)) {
    return { ok: false, code: `${code}:nothing_to_apply` }
  }
  const staged = ctx.topic(source)?.staged
  if (staged?.opId !== tx.opId || !staged.topics || typeof staged.topics !== 'object') {
    return { ok: false, code: `${code}:nothing_to_apply` }
  }
  const commands = Object.hasOwn(staged.topics, target) ? staged.topics[target] : []
  if (!Array.isArray(commands)) return { ok: false, code: `${code}:invalid_staged_write` }
  let next = state
  const events = []
  for (const [i, write] of commands.entries()) {
    const result = apply(next, write?.command, write?.arguments, i)
    if (!result.ok) return result
    next = result.state
    if (result.events) events.push(...result.events)
  }
  return { ok: true, state: next, events }
}

export const fieldsMatch = (value, fields) => !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
