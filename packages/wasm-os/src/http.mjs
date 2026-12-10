// SPDX-License-Identifier: MIT
// Host-side only. A staged file is untrusted data and never authorizes network I/O.
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { bindLogEffects, effectPayloadDigest, isVerifiedEffectRelease } from '@chronolog/peer-session/effects'
import { osTopic } from './os.mjs'

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const inFlight = new WeakMap()

export async function bindHttpEffects(app, { osName = 'dev', destinations, topic = 'effects' }) {
  const source = 'http/' + osName
  const domain = app.session.domainOfTopic(osTopic(osName))
  const module = 'cas:sha256-' + await app.cas.put(readFileSync(new URL('./http-topic.mjs', import.meta.url)), [], 'public')
  const bound = await app.session.bindTopic({ domain, topic: source, module, initialState: { http: {} } })
  if (!bound.ok) throw new Error('HTTP_BIND_REFUSED:' + bound.code)
  await app.sync()
  await bindLogEffects(app, {
    format: 'chronolog-effect-program/v1',
    source: { topic: source, query: 'intention' },
    capability: 'administrator',
    destinations,
  }, topic)
  await app.sync()
}

function authorize(payload, allow) {
  if (payload?.format !== 'chronolog-http/v1' || !idPattern.test(payload.id) ||
      typeof payload.url !== 'string' || payload.url.length > 4096 || /[\s\\#]/u.test(payload.url) ||
      (payload.secret !== undefined && (typeof payload.secret !== 'string' ||
        !payload.secret.startsWith('secret:') || !idPattern.test(payload.secret.slice(7)))) ||
      Object.keys(payload).some(k => !['format', 'id', 'url', 'secret'].includes(k))) throw new Error('HTTP_INVALID')
  const url = new URL(payload.url)
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !Array.isArray(allow) || !allow.includes(url.hostname)) throw new Error('HTTP_DESTINATION_DENIED')
  return url
}

async function settled(app, topic, input) {
  const result = await app.session.queryFinal(app.session.domainOfTopic(topic), topic, input)
  if (result.kind !== 'final') throw new Error('HTTP_NOT_FINAL:' + topic)
  return result.value
}

async function commit(app, op, signal) {
  await app.sync()
  const result = await op.finalized({ signal })
  if (result.outcome !== 'accepted') throw new Error('HTTP_REFUSED:' + result.rejectionCode)
}

async function readBody(response, maxBytes) {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel()
    throw new Error('HTTP_RESPONSE_TOO_LARGE')
  }
  const chunks = []
  let bytes = 0
  if (response.body) {
    for await (const chunk of response.body) {
      bytes += chunk.length
      if (bytes > maxBytes) throw new Error('HTTP_RESPONSE_TOO_LARGE')
      chunks.push(chunk)
    }
  }
  return Buffer.concat(chunks, bytes)
}

/** Review one GET by ID, record a sealed release and commit a bounded response.
 * Provide a host-controlled fetch implementation for DNS and network-level policy.
 * Identical calls on one session share a request. GETs may repeat after a crash. */
export function releaseHttpRequest(app, options) {
  const { id, osName = 'dev' } = options
  if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('HTTP_ID_INVALID')
  const key = osTopic(osName) + '/' + id
  if (!inFlight.has(app)) inFlight.set(app, new Map())
  const requests = inFlight.get(app)
  if (!requests.has(key)) requests.set(key, release(app, options).finally(() => requests.delete(key)))
  return requests.get(key)
}

async function release(app, {
  id, osName = 'dev', effectsTopic = 'effects', approve, fetchFn = globalThis.fetch,
  credentials = new Map(), maxBytes = 16 * 1024, signal = AbortSignal.timeout(30000),
}) {
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 16384) throw new Error('HTTP_LIMIT_INVALID')
  const topic = 'http/' + osName
  await app.sync()
  const { drive, policy } = await settled(app, osTopic(osName), { query: 'environment' })
  const file = await settled(app, drive, { query: 'readRange', arguments: {
    path: '/.chronolog/requests/' + id + '.json', encoding: 'utf8', length: 8192,
  } })
  if (!file?.text || file.size > 8192) throw new Error('HTTP_REQUEST_MISSING')
  const payload = Object.freeze(JSON.parse(file.text))
  if (payload.id !== id) throw new Error('HTTP_ID_MISMATCH')
  const url = authorize(payload, policy.egress?.allow)
  const requestDigest = effectPayloadDigest(payload)
  const key = digest(topic + '/' + id)
  const lookup = () => settled(app, topic, { query: 'http', id })
  let entry = await lookup()
  if (entry && effectPayloadDigest(entry.payload) !== requestDigest) throw new Error('HTTP_ID_CONFLICT')
  if (entry?.receipt) return entry.receipt
  if (typeof approve !== 'function' || await approve(payload) !== true) throw new Error('HTTP_APPROVAL_REQUIRED')
  if (!entry) {
    await commit(app, await app.submit({
      operationId: 'http.' + key,
      updates: [{ topic, command: 'intendHttp', input: payload }],
    }), signal)
    entry = await lookup()
  }
  if (!entry || effectPayloadDigest(entry.payload) !== requestDigest) throw new Error('HTTP_ID_CONFLICT')
  const effects = app.effects({ topic: effectsTopic })
  await commit(app, await effects.request({
    effectId: entry.effectId, destination: url.hostname, payloadDigest: requestDigest,
  }, { operationId: 'release.' + key }), signal)
  const { release } = await effects.release(entry.effectId)
  if (!isVerifiedEffectRelease(release) || release.record.payloadDigest !== requestDigest ||
      release.record.topic !== topic || release.record.destination !== url.hostname) throw new Error('HTTP_NOT_RELEASED')
  const current = await settled(app, osTopic(osName), { query: 'environment' })
  authorize(payload, current.policy.egress?.allow)
  const headers = new Headers()
  // Each credential is scoped to a single host and requires an explicit, trusted response projection.
  const binding = payload.secret ? credentials.get(payload.secret) : null
  if (payload.secret) {
    if (binding?.hostname !== url.hostname || typeof binding.project !== 'function') throw new Error('HTTP_HANDLE_DENIED')
    const token = await binding.resolve()
    if (typeof token !== 'string' || !token) throw new Error('HTTP_HANDLE_DENIED')
    headers.set('authorization', 'Bearer ' + token)
  }
  const response = await fetchFn(url, { method: 'GET', redirect: 'error', credentials: 'omit', headers, signal })
  if (response.redirected || (response.status >= 300 && response.status < 400)) throw new Error('HTTP_REDIRECT_DENIED')
  const raw = await readBody(response, maxBytes)
  const body = binding ? Buffer.from(await binding.project(raw, response.status)) : raw
  if (body.length > maxBytes) throw new Error('HTTP_RESPONSE_TOO_LARGE')
  const receipt = {
    format: 'chronolog-http-response/v1', id, effectId: entry.effectId, requestDigest,
    status: response.status, sha256: digest(body), base64: body.toString('base64'),
    headers: binding ? {} : { 'content-type': (response.headers.get('content-type') ?? '').slice(0, 256) },
  }
  await commit(app, await app.submit({
    operationId: 'receipt.' + key,
    updates: [
      { topic, command: 'completeHttp', input: receipt },
      { topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } },
    ],
  }), signal)
  return (await lookup()).receipt
}
