// SPDX-License-Identifier: MIT
// Portable HTTP egress for the owner of a request. One implementation runs in a
// browser tab, a Worker and Node: Web Crypto, Uint8Array and the session's own
// methods (query, simulate, submit, content.put, onChange) or a branch's of them, no Node built-ins.
//
// A guest process asks with `chronolog_proc.await_http`, or `chronolog fetch`
// stages a request file. Only the device of the account that made the request
// releases it: it asks the person per origin, fetches with its own fetch, falls
// back to a host relay only when the origin refuses cross-origin requests, and
// records the decision and the response in one receipt. The receipt travels in
// the owner device's signed fact, so every replica replays the same response.
import { queryOptionalTopic, refusalReason, writeAndWatch } from './operation.mjs'
import { principalOf } from './principal.mjs'
import { canonicalJson } from '@chronolog/peer-session/browser'
import { casRefPattern, checkHttpRequest, credentialHeaders, httpRequestOrigin, validId } from './http-policy.mjs'
import { readDriveRange } from './drive-read.mjs'
import { base64ToBytes, bytesToBase64 } from './base64.mjs'
import { failsAlways, stepRefusals } from './step-refusals.mjs'

export { httpRequestOrigin } from './http-policy.mjs'

/** @import { OsApp, ProcRecord, ProcHttpRequest, VfsEntry, LogBranch, LogTopicUpdate, OsSubmission } from './shapes.mjs' */
/** @import { HttpCredentialBinding, HttpMethod, HttpRequestPayload } from './http-policy.mjs' */
/** @typedef {import('./shapes.mjs').Session} Session */
/** @typedef {OsApp & { content: Pick<Session['content'], 'get' | 'put'> }} HttpApp */
/** `operations`: without it a gateway cannot tell which deliveries are final, so it keeps every journal row. */
/** @typedef {HttpApp & Pick<Session, 'simulate' | 'onChange'> & Partial<Pick<Session, 'operations'>>} GatewayApp */
/** A fork whose requests a gateway releases. @typedef {Pick<LogBranch, 'query' | 'simulate' | 'submit' | 'subscribe'>} GatewayBranch */
/** A request as a guest staged it (`checkHttpRequest` decides). @typedef {HttpRequestPayload | ProcHttpRequest} HttpRequest */
/** @typedef {'once' | 'origin' | 'denied'} HttpApproval */
/**
 * `urls`: all the request asks for, of the one `origin`; `url` is the first.
 * @typedef {(release: { origin: string, request: HttpRequest, program: string | null, pid: string | null, method: HttpMethod, url: string, urls: string[] }) =>
 *   HttpApproval | Promise<HttpApproval>} ApproveHttp
 */
/** @typedef {(sent: { url: URL, method: string, body: BodyInit | null | undefined, contentType: string | null, accept?: string, signal: AbortSignal }) =>
 *   Promise<{ status: number, contentType: string, body: ReadableStream<Uint8Array> | null, length: string | null }>} HttpRelay */
/** @typedef {Awaited<ReturnType<Session['content']['put']>>} ContentReference */
/**
 * What a release records, and the guest's wait receives. With `error`, no response was recorded.
 * @typedef {object} HttpReceipt
 * @property {string} format `chronolog-http-response/v2`
 * @property {string} id
 * @property {string} requestDigest
 * @property {string | null} origin
 * @property {string} [signer] the id of the releasing device
 * @property {string} [logId]
 * @property {HttpApproval} approval
 * @property {string} [error]
 * @property {string} [via] `direct` or `tendriller-relay`
 * @property {number} fetchedAtMs
 * @property {number} [status]
 * @property {string} [sha256]
 * @property {Record<string, string>} [headers]
 * @property {string} [base64] the body, when small
 * @property {string} [bodyRef] else a blob
 * @property {ContentReference} [content]
 * @property {HttpReceiptPart[]} [parts] what each address of a request with `also` answered, in its order; the body is theirs one after the other
 */
/** `deferred`: the body was full, so the program asks again. @typedef {{ via?: string, status?: number, headers?: Record<string, string>, length?: number, error?: string }} HttpReceiptPart */
/**
 * `delivery` is the operation id of the write that delivers the receipt to the log. A row without
 * one (a dispatch, a response only a fork took) is kept.
 * @typedef {{ phase: 'dispatching' | 'receipt', receipt?: HttpReceipt, delivery?: string }} HttpJournalRow
 */
/**
 * @typedef {object} HttpJournal
 * @property {(key: string) => Promise<HttpJournalRow | null | undefined>} get
 * @property {(key: string, value: HttpJournalRow) => Promise<unknown>} set
 * @property {(key: string) => Promise<unknown>} delete
 * @property {() => Promise<readonly string[]>} keys every row's key, of any log
 */
export const HTTP_RECEIPT_FORMAT = 'chronolog-http-response/v2'
/** Limits shared with the Tendriller relay: request body 1 MiB, response 8 MiB, 30 s. All responses to one request: 16 MiB, a public blob. */
export const HTTP_LIMITS = Object.freeze({ requestBytes: 1024 * 1024, responseBytes: 8 * 1024 * 1024, allBytes: 16 * 1024 * 1024, timeoutMs: 30_000 })
/** Fetches of one request under way at a time. */
const FETCHES = 16
const INLINE_BYTES = 4096
const REQUESTS = '/.chronolog/requests'
const RESPONSES = '/.chronolog/responses'
const encoder = new TextEncoder()

const hex = (/** @type {ArrayBuffer} */ bytes) => Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('')
export const sha256Hex = async (/** @type {Uint8Array} */ bytes) =>
  hex(await crypto.subtle.digest('SHA-256', /** @type {Uint8Array<ArrayBuffer>} */ (bytes))) // never a SharedArrayBuffer view


/** The digest a receipt binds: SHA-256 of `chronolog/http/request/v2:` and the canonical request. */
export const httpRequestDigest = (/** @type {unknown} */ request) => sha256Hex(encoder.encode('chronolog/http/request/v2:' + canonicalJson(request)))

/** The processes with an HTTP request that waits for its answer, whatever else of the same job goes on or waits beside it: owned by `owner` (an account id, or a device's id without one) or started by the device `ownerKey`. */
/**
 * @template {Partial<ProcRecord>} P
 * @param {Readonly<Record<string, P>> | null | undefined} procs
 * @param {string} owner
 * @param {string | null} [ownerKey]
 * @returns {P[]}
 */
export function ownedHttpWaits(procs, owner, ownerKey = null) {
  /** @type {P[]} */
  const out = []
  for (const proc of Object.values(procs ?? {})) {
    const request = proc?.httpRequest
    if ((proc.owner === owner || (ownerKey !== null && proc.ownerKey === ownerKey)) && (proc.status === 'waiting' || proc.status === 'yielded') && request && proc.pendingContinuation?.stepId) out.push(proc)
  }
  return out
}

class HttpFailure extends Error {
  /** @param {string} code @param {string} [detail] */
  constructor(code, detail) {
    super(detail ?? code)
    this.code = code
    /** The route the failure happened on once a relay was tried; absent for a direct request. @type {string | undefined} */
    this.via = undefined
  }
}

/** Map a relay refusal to the receipt's error code. */
/** @param {number} status @param {string | null} code */
function relayError(status, code) {
  if (status === 429) return 'rate_limited'
  if (status === 504) return 'timeout'
  if (code === 'fetch_destination_blocked' || status === 403) return 'blocked'
  if (code === 'fetch_response_too_large' || code === 'fetch_request_too_large' || status === 413) return 'too_large'
  if (code === 'fetch_redirect_refused') return 'redirect'
  return 'network'
}

/**
 * The Tendriller relay client: `POST <page>/_tendril/peers/fetch`. The page
 * host forwards no cookies or credentials and refuses private destinations.
 * The target travels in `Tendril-Fetch-Url` / `Tendril-Fetch-Method` (the host
 * strips the `X-Tendril-*` namespace from incoming requests); errors are
 * `{ error: { code, message } }`.
 * @returns {HttpRelay}
 */
export function tendrillerRelay(/** @type {string | URL} */ endpoint, /** @type {{ fetchFn?: typeof fetch, credentials?: RequestCredentials, headers?: Record<string, string> }} */ { fetchFn = globalThis.fetch, credentials = 'same-origin', headers = {} } = {}) {
  return async ({ url, method, body, contentType, accept, signal }) => {
    const response = await fetchFn(endpoint, {
      method: 'POST', credentials, signal, body: body ?? null,
      headers: { ...headers, 'tendril-fetch-url': url.href, 'tendril-fetch-method': method,
        ...(contentType ? { 'content-type': contentType } : {}), ...(accept ? { accept } : {}) },
    })
    const upstream = Number(response.headers.get('x-tendril-upstream-status'))
    if (response.status !== 200 || !Number.isSafeInteger(upstream)) {
      /** @type {string | null} */
      let code = null
      try { const error = (await response.json())?.error; code = typeof error === 'string' ? error : error?.code ?? null } catch { /* no JSON */ }
      throw new HttpFailure(relayError(response.status, code), `relay refused: ${response.status} ${code ?? ''}`.trim())
    }
    return { status: upstream, contentType: response.headers.get('content-type') ?? '', body: response.body, length: response.headers.get('content-length') }
  }
}

/** @param {ReadableStream<Uint8Array> | null} body @param {string | null} length @param {number} maxBytes */
async function readBounded(body, length, maxBytes) {
  if (Number(length) > maxBytes) { await body?.cancel?.(); throw new HttpFailure('too_large') }
  /** @type {Uint8Array[]} */
  const chunks = []
  let bytes = 0
  if (body) {
    const reader = body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.length
      if (bytes > maxBytes) { await reader.cancel(); throw new HttpFailure('too_large') }
      chunks.push(value)
    }
  }
  return joined(chunks, bytes)
}

/** Whether a fetch failure is the browser refusing a cross-origin request (or an unreachable host). */
const crossOriginRefusal = (/** @type {unknown} */ error) => error instanceof TypeError

/**
 * @typedef {object} PerformOptions
 * @property {URL} url
 * @property {HttpMethod} method
 * @property {HttpRequest} request
 * @property {Uint8Array | undefined} body
 * @property {Awaited<ReturnType<typeof credentialHeaders>> | null} auth
 * @property {typeof fetch} fetchFn
 * @property {HttpRelay | null} relay
 * @property {number} maxBytes
 * @property {AbortSignal} signal
 */
/**
 * Perform one approved request: direct first, then the relay only when the
 * direct fetch failed with the browser's cross-origin/network `TypeError`.
 * Returns `{ via, status, contentType, bytes }` or throws an `HttpFailure`.
 */
async function perform(/** @type {PerformOptions} */ { url, method, request, body, auth, fetchFn, relay, maxBytes, signal }) {
  const headers = auth?.headers ?? new Headers()
  // Every write carries a non-safelisted content type, so the browser asks the
  // origin first (CORS preflight). A refused preflight means the write was not
  // sent, and only then may the relay send it.
  let contentType = null
  if ('body' in request) contentType = 'application/json'
  else if (method !== 'GET') contentType = 'application/octet-stream'
  if (contentType) headers.set('content-type', contentType)
  const accept = /** @type {HttpRequestPayload} */ (request).accept
  if (accept) headers.set('accept', accept)
  let response
  try {
    response = await fetchFn(url.href, { method, headers, body: /** @type {Uint8Array<ArrayBuffer> | undefined} */ (body) ?? undefined, redirect: 'manual', credentials: 'omit', mode: 'cors', signal })
  } catch (error) {
    if (signal.aborted) throw signal.reason?.name === 'TimeoutError' ? new HttpFailure('timeout') : signal.reason
    // A credential is never sent to the relay.
    if (!crossOriginRefusal(error) || !relay || auth) throw new HttpFailure('network', /** @type {Error | null} */ (error)?.message)
    try {
      const relayed = await relay({ url, method, body: /** @type {Uint8Array<ArrayBuffer> | undefined} */ (body), contentType, accept, signal })
      if (relayed.status >= 300 && relayed.status < 400) throw new HttpFailure('redirect')
      return { via: 'tendriller-relay', status: relayed.status, contentType: relayed.contentType, bytes: await readBounded(relayed.body, relayed.length, maxBytes) }
    } catch (failure) {
      const wrapped = failure instanceof HttpFailure ? failure
        : signal.aborted && signal.reason?.name === 'TimeoutError' ? new HttpFailure('timeout')
          : signal.aborted ? null : new HttpFailure('network', /** @type {Error | null} */ (failure)?.message)
      if (!wrapped) throw signal.reason
      wrapped.via = 'tendriller-relay'
      throw wrapped
    }
  }
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel?.()
    throw new HttpFailure('redirect')
  }
  const raw = await readBounded(response.body, response.headers.get('content-length'), maxBytes)
  const bytes = auth ? await auth.project(raw, response.status) : raw
  return { via: 'direct', status: response.status, contentType: auth ? null : response.headers.get('content-type') ?? '', bytes }
}

/**
 * @typedef {object} ReleaseHttpRequestOptions
 * @property {ApproveHttp} approve
 * @property {string | null} [program]
 * @property {string | null} [pid]
 * @property {typeof fetch} [fetchFn]
 * @property {HttpRelay | null} [relay]
 * @property {Map<string, HttpCredentialBinding>} [credentials] by `secret:<name>`
 * @property {Omit<NonNullable<Parameters<Session['content']['put']>[1]>, 'signal'>} [contentOptions]
 * @property {number} [maxBytes]
 * @property {number} [timeoutMs]
 * @property {() => number} [now]
 * @property {AbortSignal | null} [signal]
 * @property {(() => unknown) | null} [onDispatch]
 */
/**
 * Release one request for its owner. `approve({ origin, request, program, pid })`
 * resolves to `'once'`, `'origin'` (remembered for that origin) or `'denied'`.
 * Always resolves to a receipt: a refusal or failed fetch is an error receipt
 * that ends the guest's wait instead of leaving it pending.
 * A request with `also` is one approval, one receipt and one body: its addresses are fetched beside
 * each other and answered in the order it names them.
 * @param {Pick<HttpApp, 'content' | 'publicKeyHex' | 'logId'>} app
 * @param {HttpRequest} request
 * @returns {Promise<HttpReceipt | null>} the receipt (its `error` set when it refused or failed); null for
 *   an invalid request with no origin to name
 */
export async function releaseHttpRequest(app, request, /** @type {ReleaseHttpRequestOptions} */ {
  approve, program = null, pid = null, fetchFn = globalThis.fetch, relay = null, credentials = new Map(),
  contentOptions = { visibility: 'public' }, maxBytes = HTTP_LIMITS.responseBytes, timeoutMs = HTTP_LIMITS.timeoutMs,
  now = Date.now, signal: outer = null, onDispatch = null,
} = /** @type {ReleaseHttpRequestOptions} */ ({})) {
  if (typeof approve !== 'function') throw new Error('HTTP_APPROVAL_REQUIRED')
  const payload = /** @type {HttpRequestPayload} */ (request) // checked by checkHttpRequest before it is used
  const base = {
    format: HTTP_RECEIPT_FORMAT, id: request?.id, requestDigest: await httpRequestDigest(request),
    origin: httpRequestOrigin(request?.url), signer: principalOf(app.publicKeyHex), logId: app.logId,
  }
  const refuse = (/** @type {string} */ error) => ({ ...base, approval: /** @type {const} */ ('denied'), error, fetchedAtMs: now() })
  let checked
  try {
    checked = checkHttpRequest(request)
    if (payload.secret !== undefined && !credentials.has(payload.secret)) throw new Error('HTTP_INVALID')
  } catch { return base.origin ? refuse('invalid') : null }
  const { url, urls, method, origin } = checked
  const approval = await approve({ origin, request: structuredClone(request), program, pid, method, url: url.href, urls: urls.map(each => each.href) })
  if (approval !== 'once' && approval !== 'origin') return refuse('denied')
  const limit = () => AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(outer ? [outer] : [])])
  if (payload.also) {
    await onDispatch?.()
    const { parts, bytes } = await performAll(urls, each => {
      const signal = limit()
      return perform({ url: each, method, request, body: undefined, auth: null, fetchFn, relay, maxBytes, signal })
        .catch(error => { throw failureOf(error, signal, outer) })
    })
    return { ...base, approval, fetchedAtMs: now(), parts, ...await recordBody(app, bytes, { ...contentOptions, signal: outer ?? undefined }) }
  }
  const signal = limit()
  try {
    /** @type {Uint8Array | undefined} */
    let body
    if (payload.bodyRef) {
      // A guest reference names a public blob only, never a private attachment.
      body = (await app.content.get(payload.bodyRef.slice(11), { maxBytes: HTTP_LIMITS.requestBytes, signal })) ?? undefined
      if (!body) throw new HttpFailure('network', 'request body missing')
    } else if ('body' in request) body = encoder.encode(canonicalJson(request.body))
    if (body && body.length > HTTP_LIMITS.requestBytes) throw new HttpFailure('too_large')
    let auth = null
    if (payload.secret) {
      try { auth = await credentialHeaders(credentials.get(payload.secret), url.hostname, signal) } catch { return refuse('invalid') }
    }
    await onDispatch?.()
    const result = await perform({ url, method, request, body, auth, fetchFn, relay, maxBytes, signal })
    return {
      ...base, approval, via: result.via, fetchedAtMs: now(), status: result.status,
      headers: /** @type {Record<string, string>} */ (result.contentType === null ? {} : { 'content-type': result.contentType.slice(0, 256) }),
      ...await recordBody(app, result.bytes, { ...contentOptions, signal }),
    }
  } catch (error) {
    const failure = failureOf(error, signal, outer)
    if (!(failure instanceof HttpFailure)) throw failure
    return { ...base, approval, via: failure.via ?? 'direct', error: failure.code, fetchedAtMs: now() }
  }
}

/** What a receipt says of a failed fetch, or the error itself when the gateway stopped or the fetch is not at fault. */
function failureOf(/** @type {unknown} */ error, /** @type {AbortSignal} */ signal, /** @type {AbortSignal | null} */ outer) {
  if (outer?.aborted || error instanceof HttpFailure) return error
  if (/** @type {Error | null} */ (error)?.message === 'HTTP_PROJECTION_DENIED') return new HttpFailure('blocked')
  return signal.aborted ? new HttpFailure('timeout') : error
}

/** The body of a receipt: in it when small, else a blob. */
async function recordBody(/** @type {Pick<HttpApp, 'content'>} */ app, /** @type {Uint8Array} */ bytes, /** @type {Parameters<Session['content']['put']>[1]} */ options) {
  const sha256 = await sha256Hex(bytes)
  if (bytes.length <= INLINE_BYTES) return { sha256, base64: bytesToBase64(bytes) }
  const content = await app.content.put(bytes, options)
  const stored = /** @type {{ hash?: string, id?: string }} */ (content)
  return { sha256, bodyRef: 'cas:sha256-' + (stored.hash ?? stored.id), content }
}

/**
 * Fetch every URL, `FETCHES` at a time, and put the answers together in the order of `urls`. What has no
 * room in the body is `deferred`; the first answer always has.
 * @param {readonly URL[]} urls @param {(url: URL) => ReturnType<typeof perform>} fetchOne it throws an HttpFailure for what a part records
 */
async function performAll(urls, fetchOne) {
  /** @type {(Awaited<ReturnType<typeof perform>> | HttpFailure)[]} */
  const answers = []
  let next = 0, fetched = 0
  await Promise.all(Array.from({ length: Math.min(FETCHES, urls.length) }, async () => {
    while (next < urls.length && fetched < HTTP_LIMITS.allBytes) {
      const at = next++
      try {
        const answer = answers[at] = await fetchOne(urls[at])
        fetched += answer.bytes.length
      } catch (error) {
        if (!(error instanceof HttpFailure)) throw error
        answers[at] = error
      }
    }
  }))
  let length = 0
  /** @type {Uint8Array[]} */
  const bodies = []
  const parts = urls.map((_, at) => {
    const answer = answers[at]
    if (answer instanceof HttpFailure) return { via: answer.via ?? 'direct', error: answer.code }
    if (!answer || length + answer.bytes.length > HTTP_LIMITS.allBytes) return { error: 'deferred' }
    bodies.push(answer.bytes)
    length += answer.bytes.length
    const type = answer.contentType?.slice(0, 60) // 64 of them fit a receipt
    return { via: answer.via, status: answer.status, length: answer.bytes.length, ...(type ? { headers: { 'content-type': type } } : {}) }
  })
  return { parts, bytes: joined(bodies, length) }
}

function joined(/** @type {readonly Uint8Array[]} */ chunks, /** @type {number} */ length) {
  const out = new Uint8Array(length)
  let at = 0
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length }
  return out
}

/**
 * Resolve a receipt's response bytes (those of its `parts` one after the other) and check them against its digest.
 * @param {{ content: Pick<Session['content'], 'get'> }} app
 * @param {HttpReceipt} receipt
 * @param {{ maxBytes?: number, signal?: AbortSignal }} [options]
 */
export async function readHttpBody(app, receipt, { maxBytes = receipt?.parts ? HTTP_LIMITS.allBytes : HTTP_LIMITS.responseBytes, signal } = {}) {
  if (receipt?.error !== undefined) throw new Error('HTTP_NO_RESPONSE:' + receipt.error)
  const ref = receipt.bodyRef
  const stored = /** @type {{ hash?: string, id?: string } | undefined} */ (receipt.content)
  if (ref && (!casRefPattern.test(ref) || ref !== 'cas:sha256-' + (stored?.hash ?? stored?.id))) {
    throw new Error('HTTP_BODY_REF_INVALID')
  }
  const bytes = ref ? await app.content.get(/** @type {ContentReference} */ (receipt.content), { maxBytes, signal }) // a matching bodyRef has one
    : base64ToBytes(/** @type {string} */ (receipt.base64))
  if (!bytes || bytes.length > maxBytes || await sha256Hex(bytes) !== receipt.sha256) throw new Error('HTTP_BODY_MISMATCH')
  return bytes
}

/**
 * @typedef {object} VerifyHttpResponseFileOptions
 * @property {HttpRequest} request
 * @property {Pick<VfsEntry, 'createdBy'> | null | undefined} requestEntry
 * @property {Pick<VfsEntry, 'createdBy'> | null | undefined} responseEntry
 * @property {HttpReceipt | null | undefined} receipt
 * @property {string} logId
 */
/**
 * Check a response file written by the gateway: the drive entry's `createdBy`
 * (set by the VFS reducer from the signed fact) must be the receipt's signer
 * and the device that staged the request.
 */
export async function verifyHttpResponseFile(/** @type {VerifyHttpResponseFileOptions} */ { request, requestEntry, responseEntry, receipt, logId }) {
  return Boolean(receipt && requestEntry && responseEntry && receipt.format === HTTP_RECEIPT_FORMAT && receipt.logId === logId &&
    receipt.id === request?.id && receipt.signer === responseEntry.createdBy && receipt.signer === requestEntry.createdBy &&
    receipt.requestDigest === await httpRequestDigest(request) && receipt.origin === httpRequestOrigin(request.url))
}

/** An in-memory dispatch journal. A browser passes a durable one (IndexedDB). */
/** @returns {HttpJournal} */
export function memoryHttpJournal() {
  /** @type {Map<string, HttpJournalRow>} */
  const rows = new Map()
  return {
    async get(key) { return rows.get(key) ?? null }, async set(key, value) { rows.set(key, value) }, async delete(key) { rows.delete(key) },
    async keys() { return [...rows.keys()] },
  }
}

/**
 * @template T
 * @param {string} name
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
const withLock = (name, fn) => globalThis.navigator?.locks?.request
  ? /** @type {Promise<T>} */ (globalThis.navigator.locks.request('chronolog-http:' + name, fn)) : fn() // lib types wrap the promise twice

/** Running fork gateways by journal: a fork's requests share the parent's keys, so its rows stay meanwhile. */
/** @type {WeakMap<HttpJournal, number>} */
const forksOf = new WeakMap()
/** Refused deliveries of one answer before the gateway writes no other. */
const DELIVERY_ATTEMPTS = 8
/**
 * Whether a process never takes this answer: its program fails on it, it does not fit a step, what
 * the program does with it is not allowed, or is more than one write may (`vm:fuel_exhausted`). The
 * process waits as before, so the same step fails again.
 */
const neverTaken = (/** @type {unknown} */ error) => failsAlways(error) ||
  /^(?:proc:(?:invalid_receipt|inbox_full|path_denied|topic_denied|halt_budget_exceeded)$)/u.test(String(/** @type {{ reason?: unknown } | null} */ (error)?.reason ?? ''))

/**
 * The rest are `releaseHttpRequest`'s options.
 * @typedef {Partial<ReleaseHttpRequestOptions> & {
 *   owner: string, approve: ApproveHttp, branch?: GatewayBranch | null, procTopic?: string, driveTopic?: string, domain?: string | null, watchFiles?: boolean,
 *   journal?: HttpJournal, onError?: ((error: unknown, key: string) => void) | null,
 *   onReceipt?: ((receipt: HttpReceipt, about: { pid: string | null, id: string, requestEntry?: VfsEntry }) => void) | null,
 *   programOf?: (proc: ProcRecord) => string, submitOptions?: Omit<Partial<import('./shapes.mjs').LogSubmission>, 'updates'> }} CreateEgressGatewayOptions
 */
/**
 * Release this owner's requests as they appear, without polling. `owner` is the
 * account id the process tree records as `proc.owner` (a device key for a device
 * without an account). What this device started is its own under any name: a log that admitted a
 * device by key records the key, also when the person is signed in. `approve` asks the person. Request files in the drive are
 * released only for the device that staged them.
 *
 * The gateway acts on what this device has folded, provisional or not, and never
 * waits for finality. A journal row, keyed by the intent (process incarnation,
 * request id and digest), marks a dispatch before the network call and then keeps
 * the receipt: a reordered history that moves the wait, or a refused delivery,
 * gets the same response again rather than a second fetch. After a reload, a GET
 * is fetched again, but an uncertain write is completed with `error: 'uncertain'`
 * instead of being sent twice. A delivery that loses its fence is dropped.
 *
 * No wait goes on for ever. A delivery the log refuses is written again, later each time, while it may
 * still pass. An answer the process never takes (`neverTaken`) is replaced by the error `undeliverable`,
 * which the program reads like a failed connection; a program that fails on that too is killed.
 *
 * A row is deleted once its delivery is final: until then the log can still refuse the delivery (as
 * `late`, say), and the same response is delivered again as a new write. That happens in the
 * background, and `start` picks up what an earlier gateway left behind.
 * `submitOptions` is spread into each submission (a page passes `{ attest: true }`).
 *
 * With `branch`, the gateway releases what waits on that fork: requests are read and receipts
 * written there, while `app` stays the owner's session, which signs, stores the bodies and names
 * the log. The same checks apply, `approve` included. A fork inherits the requests that waited
 * when it was made, so pass the parent gateway's `journal` to send each of those once. A fork has no
 * finality: it deletes no row, and until it stops no gateway on that `journal` object does. A request
 * whose row was deleted before the fork's gateway began is a dispatch of unknown outcome to the fork.
 */
export function createEgressGateway(/** @type {GatewayApp} */ app, /** @type {CreateEgressGatewayOptions} */ {
  owner, approve, branch = null, procTopic = 'procs', driveTopic = 'vfs', domain = null, watchFiles = true,
  journal = memoryHttpJournal(), onError = null, onReceipt = null, programOf = proc => proc.argv?.[0] ?? proc.pid,
  submitOptions = {},
  ...options
} = /** @type {CreateEgressGatewayOptions} */ ({})) {
  if (typeof approve !== 'function') throw new Error('HTTP_APPROVAL_REQUIRED')
  if (typeof owner !== 'string' || !owner) throw new Error('HTTP_OWNER_REQUIRED')
  /** Where requests wait and their receipts go: the session, or the fork. */
  const target = branch ?? app
  const log = writeAndWatch(target)
  /** @type {Map<string, Promise<unknown>>} */
  const running = new Map()
  const controller = new AbortController()
  /** @type {(() => void) | null} */
  let unsubscribe = null
  /** @type {Promise<string[]> | null} */
  let scanning = null
  let dirty = false
  /** Refused deliveries, by job. */
  const refusals = stepRefusals()
  /** The scan that delivers the next of them. @type {{ at: number, timer: ReturnType<typeof setTimeout> | undefined }} */
  let again = { at: Infinity, timer: undefined }
  if (branch) forksOf.set(journal, (forksOf.get(journal) ?? 0) + 1)

  // Act on this device's fold, like any write: the delivery is done when it folds here. A later
  // refusal (say a `late` write) leaves the process waiting, and the next scan delivers the
  // journaled response again; nothing waits for finality.
  const write = async (/** @type {OsSubmission} */ submission) => {
    const { op, accepted, outcome, reason: refusal } = await log.write(submission)
    if (accepted) return
    const reason = refusal ?? outcome
    throw Object.assign(new Error('HTTP_REFUSED:' + reason), {
      phase: 'materialized', operationId: op.operationId ?? submission.operationId, outcome, reason,
    })
  }

  /**
   * The write that delivers one answer. Its operation id is stable across retries, and a new one only
   * after the last was refused (submitting that id again would answer with the refusal) and another may
   * pass. The fence of a delivery lets one of them through at most.
   * `sent`: this device wrote one before. `stands`: the log holds the last one. `last`: no other follows.
   * @param {string} prefix @param {string} seed
   */
  async function deliveryOf(prefix, seed) {
    let id = '', sent = false
    for (let attempt = 0; attempt < DELIVERY_ATTEMPTS; attempt++) {
      id = prefix + (await sha256Hex(encoder.encode(attempt ? seed + '/' + attempt : seed))).slice(0, 32)
      const op = await app.operations?.get(id)
      const last = attempt === DELIVERY_ATTEMPTS - 1
      if (!op) return { id, sent, stands: false, last }
      sent = true
      const { status, materialized } = await op.inspect()
      // A write refused past the guest limits is written again by the session: `materialized` waits for that one.
      if (status === 'refused' ? (await op.materialized({ signal: controller.signal })).outcome === 'accepted'
        : materialized?.outcome !== 'rejected' || neverTaken({ reason: refusalReason(materialized) })) return { id, sent, stands: true, last }
    }
    return { id, sent, stands: false, last: true }
  }

  /** Delete `key`'s row once `delivery` is final. Never awaited by a delivery; ends with the gateway. */
  async function forget(/** @type {string} */ key, /** @type {string} */ delivery) {
    try {
      const op = await app.operations?.get(delivery)
      if (!op) return
      // Rejects when the gateway stops or the session closes: the next start looks again.
      const done = await op.finalized({ signal: controller.signal }).catch(() => null)
      if (done?.outcome !== 'accepted') return
      await withLock(key, async () => {
        if (controller.signal.aborted || forksOf.get(journal)) return
        const row = await journal.get(key)
        if (row?.phase === 'receipt' && row.delivery === delivery) await journal.delete(key)
      })
    } catch (error) { if (!controller.signal.aborted) console.warn('HTTP journal cleanup failed', key, error) }
  }

  /** The rows of this log an earlier gateway delivered and did not see become final. */
  async function forgetDelivered() {
    try {
      for (const key of await journal.keys()) {
        if (controller.signal.aborted) return
        if (!key.startsWith(app.logId + '/')) continue
        const row = await journal.get(key)
        if (row?.phase === 'receipt' && row.delivery) void forget(key, row.delivery)
      }
    } catch (error) { if (!controller.signal.aborted) console.warn('HTTP journal cleanup failed', error) }
  }

  /**
   * The receipt for `key`, fetched at most once, and the write to deliver it with. Null when there is
   * nothing to deliver.
   * @param {string} key @param {string} method @param {() => ReturnType<typeof deliveryOf>} deliver
   * @param {(uncertain: boolean) => Promise<HttpReceipt | null>} release
   */
  async function settle(key, method, deliver, release) {
    return withLock(key, async () => {
      let row = await journal.get(key)
      const { id, sent, stands, last } = await deliver()
      if (!row && sent) {
        // Delivered already, and the row deleted: this view is behind, and the change that brings the
        // delivery scans again. For a fork, or once refused, the request may have been sent.
        if (stands && !branch) return null
        row = { phase: 'dispatching' }
      }
      const delivery = branch ? {} : { delivery: id }
      if (!row?.receipt) {
        if (row?.phase === 'dispatching' && method !== 'GET') {
          row = { phase: 'receipt', receipt: /** @type {HttpReceipt} */ (await release(true)), ...delivery } // an uncertain one is always made
        } else {
          const receipt = await release(false)
          if (!receipt) return null
          row = { phase: 'receipt', receipt, ...delivery }
        }
        await journal.set(key, row)
      } else if (!branch && row.delivery !== id) await journal.set(key, row = { ...row, ...delivery })
      return { receipt: /** @type {HttpReceipt} */ (row.receipt), operationId: id, last }
    })
  }

  /** @param {ProcRecord} proc */
  async function processJob(proc) {
    // ownedHttpWaits lists only processes that have both
    const request = /** @type {ProcHttpRequest} */ (proc.httpRequest)
    const c = /** @type {import('./shapes.mjs').PendingContinuation} */ (proc.pendingContinuation)
    // One fetch per intent (process incarnation, request id and digest), whatever step its job is at by
    // then: if a reordered history moves the wait, the journaled response is delivered again there
    // instead of being fetched twice.
    const key = [app.logId, 'proc', proc.pid, proc.incarnation, request.id, await httpRequestDigest(request)].join('/')
    const settled = await settle(key, request.method ?? 'GET', () => deliveryOf('http-deliver:', key + '/' + c.stepId), uncertain => uncertain
      ? uncertainReceipt(request)
      : releaseHttpRequest(app, request, { ...options, approve, pid: proc.pid, program: programOf(proc), signal: controller.signal,
        onDispatch: () => journal.set(key, { phase: 'dispatching' }) }))
    if (!settled) return
    const deliver = (/** @type {HttpReceipt} */ data, /** @type {string} */ operationId) => writeProc(operationId, 'deliver', {
      pid: proc.pid, kind: 'http', requestId: request.id, data, step: true,
      fence: { incarnation: c.incarnation },
    })
    let { receipt, operationId } = settled
    if (!await taken(deliver(receipt, operationId), settled.last, key)) {
      const failed = await deliveryOf('http-failed:', key + '/' + c.stepId)
      const { format, id, requestDigest, origin, signer, logId, approval, via = 'direct', fetchedAtMs } = receipt
      const answered = receipt.error === undefined
      if (answered) receipt = { format, id, requestDigest, origin, signer, logId, approval, via, fetchedAtMs, error: 'undeliverable' }
      operationId = answered && await taken(deliver(receipt, failed.id), failed.last) ? failed.id : await kill(proc.pid, c, request.id, key)
      // The row keeps the answer: should the log refuse this write as late, the wait is ended again
      if (!branch) await journal.set(key, { phase: 'receipt', receipt: settled.receipt, delivery: operationId })
    }
    if (!branch) void forget(key, operationId)
    onReceipt?.(receipt, { pid: proc.pid, id: request.id })
  }

  /**
   * Whether the process took what `delivery` brings; false when it never will, or refused it often enough
   * (`last`). That is reported for `key`. Any other failure is thrown.
   * @param {Promise<void>} delivery @param {boolean} last @param {string | null} [key]
   */
  async function taken(delivery, last, key = null) {
    try { await delivery; return true } catch (error) {
      if (!neverTaken(error) && !(last && /** @type {{ outcome?: string }} */ (error).outcome === 'rejected')) throw error
      if (key !== null) report(error, key)
      return false
    }
  }

  /** Write a command to the process tree; one that comes too late (killed, forked away, delivered by another device) is dropped. */
  async function writeProc(/** @type {string} */ operationId, /** @type {string} */ command, /** @type {Record<string, unknown>} */ args) {
    /** @type {LogTopicUpdate[]} */
    const updates = [{ topic: procTopic, input: { command, arguments: args } }]
    try { await write({ ...submitOptions, ...(domain ? { domain } : {}), operationId, updates }) } catch (error) {
      const refused = /** @type {{ outcome?: string, reason: string }} */ (error)
      if (refused.outcome !== 'rejected' || !/^proc:(continuation_fenced|terminated|already_terminated|unknown_pid)$/u.test(refused.reason)) throw error
    }
  }

  /**
   * End a process that takes no answer at all, as a crash ends a program. Only while it still waits for this one.
   * @param {string} pid @param {import('./shapes.mjs').PendingContinuation} at @param {string} request its id @param {string} key
   */
  async function kill(pid, at, request, key) {
    const { id } = await deliveryOf('http-kill:', key + '/' + at.stepId)
    const now = /** @type {ProcRecord | null} */ (await target.query(procTopic, { query: 'get', arguments: { pid } }))
    if (now?.incarnation === at.incarnation && now.httpRequest?.id === request) {
      await writeProc(id, 'signal', { pid, signal: 'SIGKILL', expectedProcess: { incarnation: now.incarnation, stateRoot: now.stateRoot } })
    }
    return id
  }

  /** @param {HttpRequest} request @returns {Promise<HttpReceipt>} */
  async function uncertainReceipt(request) {
    return { format: HTTP_RECEIPT_FORMAT, id: request.id, requestDigest: await httpRequestDigest(request),
      origin: httpRequestOrigin(request.url), approval: 'once', via: 'direct', error: 'uncertain',
      fetchedAtMs: Date.now(), signer: principalOf(app.publicKeyHex), logId: app.logId }
  }

  /** @param {string} id @param {VfsEntry} requestEntry */
  async function fileJob(id, requestEntry) {
    const key = [app.logId, 'file', id].join('/')
    const file = await readDriveRange(app, (topic, input) => target.query(topic, input), driveTopic, { path: REQUESTS + '/' + id + '.json', encoding: 'utf8', length: 8192 })
    /** @type {HttpRequestPayload | undefined} */
    let request
    try { if (file && file.size <= 8192) request = JSON.parse(/** @type {string} */ (file.text)) } catch { /* refused below */ }
    if (!request || request.id !== id) return
    const settled = await settle(key, request.method ?? 'GET', () => deliveryOf('http-file:', key), uncertain => uncertain
      ? uncertainReceipt(request)
      : releaseHttpRequest(app, request, { ...options, approve, program: 'chronolog fetch', signal: controller.signal,
        onDispatch: () => journal.set(key, { phase: 'dispatching' }) }))
    if (!settled) return
    const { receipt, operationId } = settled
    const submission = { ...submitOptions, ...(domain ? { domain } : {}), operationId,
      updates: [{ topic: driveTopic, command: 'writeFile', input: { command: 'writeFile', arguments: {
        path: RESPONSES + '/' + id + '.json', text: JSON.stringify(receipt), expectedVersion: 0, onConflict: 'reject',
      } } }] }
    try { await write(submission) } catch (error) {
      const refused = /** @type {{ outcome?: string, reason: string }} */ (error)
      if (refused.outcome !== 'rejected' || !/^vfs:version_conflict/u.test(refused.reason)) throw error
    }
    if (!branch) void forget(key, operationId)
    onReceipt?.(receipt, { pid: null, id, requestEntry })
  }

  function report(/** @type {unknown} */ error, /** @type {string} */ key) {
    if (controller.signal.aborted) return
    if (!onError) return console.warn('HTTP gateway failed', key, error)
    try { onError(error, key) }
    catch (observerError) { console.warn('HTTP gateway error handler failed', observerError, error) }
  }

  function launch(/** @type {string} */ key, /** @type {() => Promise<unknown>} */ run) {
    if (running.has(key)) return
    // A receipt the process refuses goes in again after a wait (step-refusals.mjs): the refusal itself
    // changes the log, and so scans again.
    const until = refusals.waits(key, '')
    if (until !== null) return void scanAgainAt(until)
    running.set(key, run().catch(error => {
      if (/** @type {{ outcome?: unknown } | null} */ (error)?.outcome === 'rejected') scanAgainAt(refusals.note(key, '', error))
      report(error, key)
    }).finally(() => running.delete(key)))
  }

  function scanAgainAt(/** @type {number} */ until) {
    if (!unsubscribe || until >= again.at) return
    clearTimeout(again.timer)
    again = { at: until, timer: setTimeout(() => {
      again = { at: Infinity, timer: undefined }
      if (unsubscribe) scheduleScan()
    }, Math.max(0, until - Date.now())) }
    again.timer?.unref?.()
  }

  async function scan() {
    /** @type {string[]} */
    const jobs = []
    const state = /** @type {import('./shapes.mjs').ProcTreeState | null} */ (await queryOptionalTopic(target, procTopic, { query: 'list', arguments: {} }))
    // Without a key nothing in the log is this device's own
    const me = app.publicKeyHex === undefined ? null : principalOf(app.publicKeyHex)
    for (const proc of ownedHttpWaits(state?.procs, owner, me)) {
      // Not by its step: the job may go on while the request is under way
      const key = ['proc', proc.pid, proc.incarnation, /** @type {ProcHttpRequest} */ (proc.httpRequest).id].join(':')
      jobs.push(key)
      launch(key, () => processJob(proc))
    }
    if (watchFiles) {
      const list = async (/** @type {string} */ path) => /** @type {VfsEntry[] | null} */ (await queryOptionalTopic(target, driveTopic, { query: 'readdir', arguments: { path } }))
      const [requests, responses] = await Promise.all([list(REQUESTS), list(RESPONSES)])
      const answered = new Set((responses ?? []).map(row => row.path.split('/').at(-1)))
      for (const row of requests ?? []) {
        const name = /** @type {string} */ (row.path.split('/').at(-1))
        const id = name.slice(0, -5)
        if (row.kind !== 'file' || !name.endsWith('.json') || !validId(id) || answered.has(name) || row.createdBy !== me) continue
        const key = 'file:' + id
        jobs.push(key)
        launch(key, () => fileJob(id, row))
      }
    }
    refusals.keep(new Set(jobs))
    return jobs
  }

  function scheduleScan() {
    if (scanning) { dirty = true; return }
    void tick().catch(error => report(error, 'scan'))
  }

  function tick() {
    if (scanning) { dirty = true; return scanning }
    scanning = scan().finally(() => {
      scanning = null
      if (dirty && unsubscribe) { dirty = false; scheduleScan() }
    })
    return scanning
  }
  const relevant = new Set([procTopic, driveTopic])
  return {
    tick,
    /** Wait for every running release to finish (tests and shutdown). */
    async idle() { while (scanning || running.size) await Promise.allSettled([scanning, ...running.values()]) },
    start() {
      if (unsubscribe) return
      unsubscribe = log.watch(change => {
        if (!change?.changedTopics || change.changedTopics.some(t => relevant.has(t))) scheduleScan()
      })
      scheduleScan()
      if (!branch) void forgetDelivered()
    },
    stop() {
      unsubscribe?.()
      unsubscribe = null
      clearTimeout(again.timer)
      again = { at: Infinity, timer: undefined }
      if (branch && !controller.signal.aborted) forksOf.set(journal, (forksOf.get(journal) ?? 1) - 1)
      controller.abort()
    },
  }
}
