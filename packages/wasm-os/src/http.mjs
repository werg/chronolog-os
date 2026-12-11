// SPDX-License-Identifier: MIT
// Host-side only. A staged file is untrusted data and never authorizes network I/O.
import { readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { canonicalJson, signMLDSA65Sync, verifyMLDSA65Sync } from '@chronolog/peer-session'
import { bindLogEffects, effectPayloadDigest, isVerifiedEffectRelease } from '@chronolog/peer-session/effects'
import { putPackageDag } from '@chronolog/peer-session/kernel'
import { osTopic } from './os.mjs'
import { authorizeHttp, validId, credentialHeaders, casRefPattern } from './http-policy.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const inFlight = new WeakMap()
const limit = 16 * 1024 * 1024
const witness = body => Buffer.from('chronolog/http/witness/v1:' + canonicalJson(body, 16384))

export async function bindHttpEffects(app, { osName = 'dev', destinations, topic = 'effects' }) {
  const source = 'http/' + osName
  const domain = app.session.domainOfTopic(osTopic(osName))
  const { ref: module } = await putPackageDag(app.cas, {
    name: 'chronolog-os/http-topic', version: '2.0.0', runtime: 'esm-quickjs',
    files: { 'index.mjs': readFileSync(new URL('./http-topic.mjs', import.meta.url), 'utf8') },
    exports: { '.': 'index.mjs' }, builtins: ['chronolog:crypto'],
  }, 'public')
  const bound = await app.session.bindTopic({ domain, topic: source, module, initialState: { http: {} } })
  if (!bound.ok) throw new Error('HTTP_BIND_REFUSED:' + bound.code)
  await app.sync()
  await bindLogEffects(app, {
    format: 'chronolog-effect-program/v1',
    source: { topic: source, query: 'intention' },
    capability: 'administrator',
    destinations: [...new Set(destinations)].sort(),
  }, topic)
  await app.sync()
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

/** Check the witness against a trusted gateway key, log and optional intent. */
export function verifyHttpReceipt(receipt, { signer, logId, payload } = {}) {
  try {
    const { signature, ...body } = receipt
    return body.format === 'chronolog-http-response/v1' && body.logId === logId && body.signer === signer &&
      typeof signer === 'string' && /^[a-f0-9]{3904}$/u.test(signer) && /^[a-f0-9]{6618}$/u.test(signature) &&
      (!payload || (payload.id === body.id && effectPayloadDigest(payload) === body.requestDigest)) &&
      verifyMLDSA65Sync(Buffer.from(signer, 'hex'), witness(body), Buffer.from(signature, 'hex'))
  } catch { return false }
}

/** Resolve an already verified receipt and check the plaintext digest as well. */
export async function readHttpBody(app, receipt, { maxBytes = limit, signal } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > limit) throw new Error('HTTP_LIMIT_INVALID')
  const ref = receipt.bodyRef
  if (ref && (!casRefPattern.test(ref) || ref !== 'cas:sha256-' + (receipt.content?.hash ?? receipt.content?.id))) {
    throw new Error('HTTP_BODY_REF_INVALID')
  }
  const bytes = ref ? await app.content.get(receipt.content, { maxBytes, signal }) : Buffer.from(receipt.base64, 'base64')
  if (!bytes || bytes.length > maxBytes || digest(bytes) !== receipt.sha256) throw new Error('HTTP_BODY_MISMATCH')
  return bytes
}

function releaseOnce(app, options, proc) {
  const { id, osName = 'dev' } = options
  if (!validId(id)) throw new Error('HTTP_ID_INVALID')
  const key = osTopic(osName) + '/' + id + (proc ? '/' + effectPayloadDigest(proc.httpRequest) : '')
  if (!inFlight.has(app)) inFlight.set(app, new Map())
  const requests = inFlight.get(app)
  if (!requests.has(key)) requests.set(key, release(app, options, proc).finally(() => requests.delete(key)))
  return requests.get(key)
}

export function releaseHttpRequest(app, options) {
  return releaseOnce(app, options, null)
}

async function release(app, {
  id, osName = 'dev', effectsTopic = 'effects', approve, fetchFn = globalThis.fetch,
  credentials = new Map(), maxBytes = limit, maxRequestBytes = 1024 * 1024,
  signal = AbortSignal.timeout(30000),
}, proc) {
  for (const n of [maxBytes, maxRequestBytes]) {
    if (!Number.isSafeInteger(n) || n < 1 || n > limit) throw new Error('HTTP_LIMIT_INVALID')
  }
  const topic = 'http/' + osName
  await app.sync()
  const { drive, policy } = await settled(app, osTopic(osName), { query: 'environment' })
  const domain = app.session.domainOfTopic(topic)
  const label = app.session.domains.find(d => d.domain === domain)?.label
  if (!label || [drive, osTopic(osName)].some(t => app.session.domainOfTopic(t) !== domain)) throw new Error('HTTP_DOMAIN_MISMATCH')
  let payload = proc?.httpRequest
  if (!proc) {
    const file = await settled(app, drive, { query: 'readRange', arguments: {
      path: '/.chronolog/requests/' + id + '.json', encoding: 'utf8', length: 8192,
    } })
    if (!file?.text || file.size > 8192) throw new Error('HTTP_REQUEST_MISSING')
    payload = JSON.parse(file.text)
  }
  if (payload?.id !== id) throw new Error('HTTP_ID_MISMATCH')
  const { url, method } = authorizeHttp(payload, policy.egress)
  const requestDigest = effectPayloadDigest(payload)
  const key = digest(topic + '/' + id)
  const lookup = () => settled(app, topic, { query: 'http', id })
  let entry = await lookup()
  if (entry && effectPayloadDigest(entry.payload) !== requestDigest) throw new Error('HTTP_ID_CONFLICT')
  if (entry?.receipt) return entry.receipt
  if (entry?.dispatch) throw new Error('HTTP_DISPATCH_UNCERTAIN')
  if (!entry) {
    // Completed requests rotate out of the small reducer window. A surviving
    // VFS file can suppress another dispatch, but only a valid observation
    // from this gateway may be returned to a suspended caller.
    const prior = await settled(app, drive, { query: 'readRange', arguments: {
      path: '/.chronolog/responses/' + id + '.json', encoding: 'utf8', length: 16384,
    } })
    if (prior) {
      let receipt
      try { if (prior.size <= 16384) receipt = JSON.parse(prior.text) } catch { /* fail closed */ }
      if (!verifyHttpReceipt(receipt, { signer: app.publicKeyHex, logId: app.logId, payload })) {
        throw new Error('HTTP_ID_CONFLICT')
      }
      return receipt
    }
  }
  if (typeof approve !== 'function' || await approve(structuredClone(payload), { pid: proc?.pid ?? null, osName }) !== true) {
    throw new Error('HTTP_APPROVAL_REQUIRED')
  }
  let requestBody
  if (payload.bodyRef) {
    // Guest references name public blobs only. Never interpret a guest-provided
    // hash as permission to open arbitrary private attachments on the host.
    requestBody = await app.content.get(payload.bodyRef.slice(11), { maxBytes: maxRequestBytes, signal })
    if (!requestBody) throw new Error('HTTP_REQUEST_BODY_MISSING')
  } else if ('body' in payload) requestBody = Buffer.from(canonicalJson(payload.body))
  if (requestBody?.length > maxRequestBytes) throw new Error('HTTP_REQUEST_TOO_LARGE')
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
  const auth = payload.secret ? await credentialHeaders(credentials.get(payload.secret), url.hostname, signal) : null
  const headers = auth?.headers ?? new Headers()
  if ('body' in payload) headers.set('content-type', 'application/json')
  if (method !== 'GET') {
    // One durable winner across replicas. A crash after this transition leaves
    // an uncertain write for operator reconciliation, never an automatic retry.
    const nonce = randomUUID()
    await commit(app, await app.submit({
      updates: [{ topic, command: 'dispatchHttp', input: { id, nonce, effectId: entry.effectId } }],
    }), signal)
    if ((await lookup())?.dispatch !== nonce) throw new Error('HTTP_DISPATCH_UNCERTAIN')
    headers.set('idempotency-key', entry.effectId)
  }
  const current = await settled(app, osTopic(osName), { query: 'environment' })
  authorizeHttp(payload, current.policy.egress)
  const response = await fetchFn(url, { method, body: requestBody, redirect: 'error', credentials: 'omit', headers, signal })
  if (response.redirected || (response.status >= 300 && response.status < 400)) throw new Error('HTTP_REDIRECT_DENIED')
  const raw = await readBody(response, maxBytes)
  const body = auth ? await auth.project(raw, response.status) : raw
  if (body.length > maxBytes) throw new Error('HTTP_RESPONSE_TOO_LARGE')
  const receipt = {
    format: 'chronolog-http-response/v1', id, effectId: entry.effectId, requestDigest,
    status: response.status, sha256: digest(body), fetchedAtMs: Date.now(), signer: app.publicKeyHex, logId: app.logId,
    headers: auth ? {} : { 'content-type': (response.headers.get('content-type') ?? '').slice(0, 256) },
  }
  if (body.length <= 4096) receipt.base64 = body.toString('base64')
  if (body.length > 4096 || Buffer.byteLength(canonicalJson(receipt, 16384)) + 6650 > 16384) {
    delete receipt.base64
    const content = await app.content.put(body, label === 'public' ? { visibility: 'public', signal }
      : { visibility: 'private', group: label, deduplicate: true, signal })
    receipt.bodyRef = 'cas:sha256-' + (content.hash ?? content.id)
    receipt.content = content
  }
  receipt.signature = Buffer.from(signMLDSA65Sync(app.identity.signingSeed, witness(receipt))).toString('hex')
  await commit(app, await app.submit({
    operationId: 'receipt.' + key,
    updates: [
      { topic, command: 'completeHttp', input: receipt },
      { topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } },
    ],
  }), signal)
  return (await lookup()).receipt
}

/** React to log changes without an idle polling loop. Only final views may
 * cause network I/O. A failed delivery retries the receipt, never the write. */
export function createEgressGateway(app, {
  osName = 'dev', procTopic = 'procs', watchFiles = true, onError = null, ...options
} = {}) {
  if (typeof options.approve !== 'function') throw new Error('HTTP_APPROVAL_REQUIRED')
  let unsubscribe, running, dirty = false
  const os = osTopic(osName)
  async function scan() {
    await app.sync()
    const { drive } = await settled(app, os, { query: 'environment' })
    const domain = app.session.domainOfTopic(os)
    const jobs = []
    if (procTopic && app.session.domainOfTopic(procTopic) === domain &&
        app.session.bindings().some(binding => binding.topic === procTopic && binding.domain === domain)) {
      const state = await settled(app, procTopic, { query: 'list', arguments: {} })
      for (const proc of Object.values(state?.procs ?? {})) {
        if (proc.status === 'waiting' && proc.httpRequest && proc.waitReason === 'http:' + proc.httpRequest.id) {
          jobs.push({ id: proc.httpRequest.id, proc })
        }
      }
    }
    if (watchFiles) {
      const list = path => settled(app, drive, { query: 'readdir', arguments: { path } })
      const [requests, responses] = await Promise.all([
        list('/.chronolog/requests'),
        list('/.chronolog/responses'),
      ])
      const completed = new Set((responses ?? []).map(row => row.path.split('/').at(-1)))
      for (const row of requests ?? []) {
        const name = row.path.split('/').at(-1)
        const id = name.slice(0, -5)
        if (row.kind === 'file' && name.endsWith('.json') && validId(id) && !completed.has(name)) jobs.push({ id })
      }
    }
    const released = [], errors = []
    for (const { id, proc } of jobs) {
      try {
        const receipt = await releaseOnce(app, { ...options, osName, id }, proc)
        if (proc) {
          if (!verifyHttpReceipt(receipt, { signer: app.publicKeyHex, logId: app.logId, payload: proc.httpRequest })) {
            throw new Error('HTTP_WITNESS_INVALID')
          }
          const { incarnation, checkpointRoot, stepId } = proc.pendingContinuation
          const updates = [
            { topic: procTopic, input: { command: 'deliver', arguments: {
              pid: proc.pid, kind: 'http', requestId: id, data: receipt, step: true,
              fence: { incarnation, expectedCheckpointRoot: checkpointRoot, consumedStepId: stepId },
            } } },
          ]
          // applyFrom rejects an empty driveOutput. Include the drive only when
          // the resumed quantum actually staged files, keeping the fact atomic.
          const operationId = `http-deliver:${id}`
          const authorTimeMs = Date.now()
          const preview = await app.simulate({ updates, operationId, authorTimeMs })
          if (preview.states?.[procTopic]?.driveOutput?.commands?.length) {
            updates.push({ topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: procTopic } } })
          }
          await commit(app, await app.submit({ domain, operationId, authorTimeMs, updates }), options.signal ?? AbortSignal.timeout(30000))
        }
        released.push({ id, pid: proc?.pid ?? null })
      } catch (error) {
        const code = /^HTTP_[A-Z_]+/u.exec(error.message)?.[0] ?? 'HTTP_GATEWAY_FAILED'
        errors.push({ id, code })
        onError?.(new Error(code), id)
      }
    }
    return { released, errors }
  }
  function tick() {
    if (!running) running = scan().finally(() => {
      running = null
      if (dirty && unsubscribe) schedule()
    })
    return running
  }
  const relevantTopics = new Set([os, 'http/' + osName, options.effectsTopic ?? 'effects', ...(procTopic ? [procTopic] : [])])
  function schedule(event) {
    if (event?.changedTopics && !event.changedTopics.some(t => relevantTopics.has(t) || (watchFiles && t === 'vfs'))) return
    dirty = true
    if (running) return
    queueMicrotask(() => {
      if (!unsubscribe || !dirty || running) return
      dirty = false
      void tick().catch(() => onError?.(new Error('HTTP_GATEWAY_SCAN_FAILED')))
    })
  }
  return {
    tick,
    start() {
      if (unsubscribe) return
      unsubscribe = app.onChange(schedule)
      schedule()
    },
    stop() { unsubscribe?.(); unsubscribe = null; dirty = false },
  }
}
