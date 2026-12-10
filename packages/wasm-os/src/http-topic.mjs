// SPDX-License-Identifier: MIT
// Separate source for the sealed effects reducer, which cannot import chronolog:derive.
export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('administrator', tx.author)) return { ok: false, code: 'http:admin_only' }
    const input = tx.payload
    if (tx.intent === 'intendHttp' || tx.intent === 'completeHttp') {
      const id = input?.id
      if (typeof id !== 'string' || Object.hasOwn(Object.prototype, id) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(id)) return { ok: false, code: 'os:invalid_http_id' }
      const http = { ...state.http }
      if (tx.intent === 'intendHttp') {
        if (http[id]) return { ok: false, code: 'os:duplicate_http_id' }
        const ids = Object.keys(http)
        if (ids.length >= 16) {
          const completed = ids.find(k => http[k].receipt)
          if (!completed) return { ok: false, code: 'os:http_queue_full' }
          delete http[completed]
        }
        http[id] = { effectId: ctx.effectId('http'), topic: tx.updates[tx.updateIndex].topic, payload: input }
        return { ok: true, state: { ...state, http, driveOutput: null, staged: null } }
      }
      if (!http[id] || http[id].effectId !== input.effectId || http[id].receipt ||
          typeof input.base64 !== 'string' || input.base64.length > 21848) return { ok: false, code: 'os:invalid_receipt' }
      http[id] = { ...http[id], receipt: input }
      const commands = [{ command: 'writeFile', arguments: {
        path: '/.chronolog/responses/' + id + '.json', text: JSON.stringify(input), expectedVersion: 0, onConflict: 'reject',
      } }]
      return { ok: true, state: { ...state, http, driveOutput: { opId: tx.opId, commands }, staged: null } }
    }

    return { ok: false, code: 'http:unknown_command' }
  },
  query(state, q) {
    if (q?.query === 'http') return Object.hasOwn(state.http ?? {}, q.id) ? state.http?.[q.id] ?? null : null
    if (q?.query === 'intention') {
      const item = Object.values(state.http ?? {}).find(v => v.effectId === q.arguments?.effectId)
      return item ? { id: item.effectId, topic: item.topic, payload: item.payload } : null
    }
    return null
  },
}
