// SPDX-License-Identifier: MIT
// Separate source for the sealed effects reducer, which cannot import chronolog:derive.
import { canonicalJson, sha256, verifyMLDSA65 } from 'chronolog:crypto'

function validReceipt(input, item, author, logId) {
  const { signature, ...body } = input
  if (body.format !== 'chronolog-http-response/v1' || body.logId !== logId || body.signer !== author ||
      !Number.isSafeInteger(body.fetchedAtMs) || body.fetchedAtMs < 0 ||
      !Number.isInteger(body.status) || body.status < 100 || body.status > 599 ||
      !/^[0-9a-f]{64}$/u.test(body.sha256) || !/^[0-9a-f]{6618}$/u.test(signature) ||
      body.requestDigest !== sha256('chronolog/effects/v1/payload:' + canonicalJson(item.payload))) return false
  if (body.bodyRef !== undefined) {
    if (body.base64 !== undefined || !/^cas:sha256-[a-f0-9]{64}$/u.test(body.bodyRef) ||
        body.bodyRef !== 'cas:sha256-' + (body.content?.hash ?? body.content?.id)) return false
  } else if (typeof body.base64 !== 'string' || body.base64.length > 5464 || body.content !== undefined) return false
  return canonicalJson(input).length <= 16384 && verifyMLDSA65(author, 'chronolog/http/witness/v1:' + canonicalJson(body), signature)
}

export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('administrator', tx.author)) return { ok: false, code: 'http:admin_only' }
    const input = tx.payload
    if (['intendHttp', 'completeHttp', 'dispatchHttp'].includes(tx.intent)) {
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
      const item = http[id]
      if (!item || item.effectId !== input.effectId || item.receipt) return { ok: false, code: 'os:invalid_receipt' }
      if (tx.intent === 'dispatchHttp') {
        if (item.dispatch || typeof input.nonce !== 'string' || !/^[0-9a-f-]{36}$/u.test(input.nonce)) {
          return { ok: false, code: 'os:already_dispatched' }
        }
        http[id] = { ...item, dispatch: input.nonce, gateway: tx.author }
        return { ok: true, state: { ...state, http, driveOutput: null, staged: null } }
      }
      if ((item.gateway && item.gateway !== tx.author) || !validReceipt(input, item, tx.author, ctx.logId)) {
        return { ok: false, code: 'os:invalid_receipt' }
      }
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
