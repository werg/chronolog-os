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
import { queryOptionalTopic, refusalReason, writeAndWatch } from './operation.ts'
import { principalOf } from './principal.ts'
import { canonicalJson } from '@chronolog/peer-session/browser'
import { casRefPattern, checkHttpRequest, credentialHeaders, httpRequestOrigin, validId } from './http-policy.ts'
import { readDriveRange } from './drive-read.ts'
import { base64ToBytes, bytesToBase64 } from './base64.ts'
import { failsAlways, stepRefusals } from './step-refusals.ts'
import { verifyHttpOriginReceipt } from './verifiable-http.ts'

export { httpRequestOrigin } from './http-policy.ts'

import type { OsApp, ProcRecord, ProcHttpRequest, VfsEntry, LogBranch, LogTopicUpdate, OsSubmission } from './shapes.ts'
import type { HttpCredentialBinding, HttpMethod, HttpRequestPayload } from './http-policy.ts'
import type { HttpOriginProof, HttpOriginTrustPolicy, HttpOriginVerificationResult } from './verifiable-http.ts'
export type Session = import('./shapes.ts').Session
export type HttpApp = OsApp & { content: Pick<Session['content'], 'get' | 'put'> }
/** `operations`: without it a gateway cannot tell which deliveries are final, so it keeps every journal row. */
export type GatewayApp = HttpApp & Pick<Session, 'simulate' | 'onChange'> & Partial<Pick<Session, 'operations'>>
/** A fork whose requests a gateway releases. */
export type GatewayBranch = Pick<LogBranch, 'query' | 'simulate' | 'submit' | 'subscribe'>
/** A request as a guest staged it (`checkHttpRequest` decides). */
export type HttpRequest = HttpRequestPayload | ProcHttpRequest
export type HttpApproval = 'once' | 'origin' | 'denied'
/** `urls`: all the request asks for, of the one `origin`; `url` is the first. */
export type ApproveHttp = (release: { origin: string, request: HttpRequest, program: string | null, pid: string | null, method: HttpMethod, url: string, urls: string[] }) =>
   HttpApproval | Promise<HttpApproval>
export type HttpRelay = (sent: { url: URL, method: string, body: BodyInit | null | undefined, contentType: string | null, accept?: string, signal: AbortSignal }) =>
   Promise<{ status: number, contentType: string, body: ReadableStream<Uint8Array> | null, length: string | null }>
export type ContentReference = Awaited<ReturnType<Session['content']['put']>>
/** What a release records, and the guest's wait receives. With `error`, no response was recorded. */
export interface HttpReceipt {
  format: string // `chronolog-http-response/v2`
  id: string
  requestDigest: string
  origin: string | null
  signer?: string // the id of the releasing device
  logId?: string
  approval: HttpApproval
  error?: string
  via?: string // `direct` or `tendriller-relay`
  fetchedAtMs: number
  status?: number
  sha256?: string
  headers?: Record<string, string>
  base64?: string // the body, when small
  bodyRef?: string // else a blob
  content?: ContentReference
  parts?: HttpReceiptPart[] // what each address of a request with `also` answered, in its order; the body is theirs one after the other
  originProof?: HttpOriginProof
}
/** `deferred`: the body was full, so the program asks again. */
export type HttpReceiptPart = { via?: string, status?: number, headers?: Record<string, string>, length?: number, error?: string }
/**
 * `delivery` is the operation id of the write that delivers the receipt to the log. A row without
 * one (a dispatch, a response only a fork took) is kept.
 */
export type HttpJournalRow = { phase: 'dispatching' | 'receipt', receipt?: HttpReceipt, delivery?: string }
export interface HttpJournal {
  get: (key: string) => Promise<HttpJournalRow | null | undefined>
  set: (key: string, value: HttpJournalRow) => Promise<unknown>
  delete: (key: string) => Promise<unknown>
  keys: () => Promise<readonly string[]> // every row's key, of any log
}
export const HTTP_RECEIPT_FORMAT = 'chronolog-http-response/v2'
/** Limits shared with the Tendriller relay: request body 1 MiB, response 8 MiB, 30 s. All responses to one request: 16 MiB, a public blob. */
export const HTTP_LIMITS = Object.freeze({ requestBytes: 1024 * 1024, responseBytes: 8 * 1024 * 1024, allBytes: 16 * 1024 * 1024, timeoutMs: 30_000 })
/** Fetches of one request under way at a time. */
const FETCHES = 16
const INLINE_BYTES = 4096
const REQUESTS = '/.chronolog/requests'
const RESPONSES = '/.chronolog/responses'
const encoder = new TextEncoder()

import { sha256Hex } from './internal/util.ts'

export { sha256Hex }


/** The digest a receipt binds: SHA-256 of `chronolog/http/request/v2:` and the canonical request. */
export const httpRequestDigest = (request: unknown) => sha256Hex(encoder.encode('chronolog/http/request/v2:' + canonicalJson(request)))

/** The processes with an HTTP request that waits for its answer, whatever else of the same job goes on or waits beside it: owned by `owner` (an account id, or a device's id without one) or started by the device `ownerKey`. */
export function ownedHttpWaits<P extends Partial<ProcRecord>>(procs: Readonly<Record<string, P>> | null | undefined, owner: string, ownerKey: string | null = null): P[] {
  const out: P[] = []
  for (const proc of Object.values(procs ?? {})) {
    const request = proc?.httpRequest
    if ((proc.owner === owner || (ownerKey !== null && proc.ownerKey === ownerKey)) && (proc.status === 'waiting' || proc.status === 'yielded') && request && proc.pendingContinuation?.stepId) out.push(proc)
  }
  return out
}

class HttpFailure extends Error {
  code: string
  /** The route the failure happened on once a relay was tried; absent for a direct request. */
  via: string | undefined = undefined
  constructor(code: string, detail?: string) {
    super(detail ?? code)
    this.code = code
  }
}

/** Map a relay refusal to the receipt's error code. */
function relayError(status: number, code: string | null) {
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
 */
export function tendrillerRelay(endpoint: string | URL, { fetchFn = globalThis.fetch, credentials = 'same-origin', headers = {} }: { fetchFn?: typeof fetch, credentials?: RequestCredentials, headers?: Record<string, string> } = {}): HttpRelay {
  return async ({ url, method, body, contentType, accept, signal }) => {
    const response = await fetchFn(endpoint, {
      method: 'POST', credentials, signal, body: body ?? null,
      headers: { ...headers, 'tendril-fetch-url': url.href, 'tendril-fetch-method': method,
        ...(contentType ? { 'content-type': contentType } : {}), ...(accept ? { accept } : {}) },
    })
    const raw = response.headers.get('x-tendril-upstream-status')
    const upstream = raw !== null && /^[1-5]\d{2}$/u.test(raw.trim()) ? Number(raw.trim()) : NaN
    if (response.status !== 200 || !Number.isSafeInteger(upstream)) {
      let code: string | null = null
      try { const error = (await response.json())?.error; code = typeof error === 'string' ? error : error?.code ?? null } catch { /* no JSON */ }
      throw new HttpFailure(relayError(response.status, code), `relay refused: ${response.status} ${code ?? ''}`.trim())
    }
    return { status: upstream, contentType: response.headers.get('content-type') ?? '', body: response.body, length: response.headers.get('content-length') }
  }
}

async function readBounded(body: ReadableStream<Uint8Array> | null, length: string | null, maxBytes: number) {
  if (Number(length) > maxBytes) { await body?.cancel?.(); throw new HttpFailure('too_large') }
  const chunks: Uint8Array[] = []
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
const crossOriginRefusal = (error: unknown) => error instanceof TypeError

export interface PerformOptions {
  url: URL
  method: HttpMethod
  request: HttpRequest
  body: Uint8Array | undefined
  auth: Awaited<ReturnType<typeof credentialHeaders>> | null
  fetchFn: typeof fetch
  relay: HttpRelay | null
  maxBytes: number
  signal: AbortSignal
}
/**
 * Perform one approved request: direct first, then the relay only when the
 * direct fetch failed with the browser's cross-origin/network `TypeError`.
 * Returns `{ via, status, contentType, bytes }` or throws an `HttpFailure`.
 */
async function perform({ url, method, request, body, auth, fetchFn, relay, maxBytes, signal }: PerformOptions) {
  const headers = auth?.headers ?? new Headers()
  // Every write carries a non-safelisted content type, so the browser asks the
  // origin first (CORS preflight). A refused preflight means the write was not
  // sent, and only then may the relay send it.
  let contentType: string | null = null
  if ('body' in request) contentType = 'application/json'
  else if (method !== 'GET') contentType = 'application/octet-stream'
  if (contentType) headers.set('content-type', contentType)
  const accept = (request as HttpRequestPayload).accept
  if (accept) headers.set('accept', accept)
  let response
  try {
    response = await fetchFn(url.href, { method, headers, body: (body as Uint8Array<ArrayBuffer> | undefined) ?? undefined, redirect: 'manual', credentials: 'omit', mode: 'cors', signal })
  } catch (error) {
    if (signal.aborted) throw signal.reason?.name === 'TimeoutError' ? new HttpFailure('timeout') : signal.reason
    // A credential is never sent to the relay.
    if (!crossOriginRefusal(error) || !relay || auth) throw new HttpFailure('network', (error as Error | null)?.message)
    try {
      const relayed = await relay({ url, method, body: (body as Uint8Array<ArrayBuffer> | undefined), contentType, accept, signal })
      if (relayed.status >= 300 && relayed.status < 400) throw new HttpFailure('redirect')
      return { via: 'tendriller-relay', status: relayed.status, contentType: relayed.contentType, bytes: await readBounded(relayed.body, relayed.length, maxBytes) }
    } catch (failure) {
      const wrapped = failure instanceof HttpFailure ? failure
        : signal.aborted && signal.reason?.name === 'TimeoutError' ? new HttpFailure('timeout')
          : signal.aborted ? null : new HttpFailure('network', (failure as Error | null)?.message)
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

export interface ReleaseHttpRequestOptions {
  approve: ApproveHttp
  program?: string | null
  pid?: string | null
  fetchFn?: typeof fetch
  relay?: HttpRelay | null
  credentials?: Map<string, HttpCredentialBinding> // by `secret:<name>`
  contentOptions?: Omit<NonNullable<Parameters<Session['content']['put']>[1]>, 'signal'>
  maxBytes?: number
  timeoutMs?: number
  now?: () => number
  signal?: AbortSignal | null
  onDispatch?: (() => unknown) | null
  /** Trust policy for verifying an attached `chronolog-zktls-receipt/v1` origin proof before recording/delivering the receipt. */
  originProofPolicy?: HttpOriginTrustPolicy
  /** Optional hook that produces a zkTLS / witness-attested / origin-signed proof for a fetched response. */
  attachOriginProof?: (args: { request: HttpRequest, receipt: HttpReceipt, rawBody: Uint8Array }) => Promise<HttpOriginProof | null>
  /** When true, refuse any response lacking a verified `originProof` (records `error: 'origin_proof_invalid'`). */
  requireOriginProof?: boolean
}
/**
 * Release one request for its owner. `approve({ origin, request, program, pid })`
 * resolves to `'once'`, `'origin'` (remembered for that origin) or `'denied'`.
 * Always resolves to a receipt: a refusal or failed fetch is an error receipt
 * that ends the guest's wait instead of leaving it pending.
 * A request with `also` is one approval, one receipt and one body: its addresses are fetched beside
 * each other and answered in the order it names them.
 */
export async function releaseHttpRequest(app: Pick<HttpApp, 'content' | 'publicKeyHex' | 'logId'>, request: HttpRequest, {
  approve, program = null, pid = null, fetchFn = globalThis.fetch, relay = null, credentials = new Map(),
  contentOptions = { visibility: 'public' }, maxBytes = HTTP_LIMITS.responseBytes, timeoutMs = HTTP_LIMITS.timeoutMs,
  now = Date.now, signal: outer = null, onDispatch = null,
  originProofPolicy = undefined, attachOriginProof = undefined, requireOriginProof = false,
}: ReleaseHttpRequestOptions = ({} as ReleaseHttpRequestOptions)): Promise<HttpReceipt | null> {
  if (typeof approve !== 'function') throw new Error('HTTP_APPROVAL_REQUIRED')
  const payload = (request as HttpRequestPayload) // checked by checkHttpRequest before it is used
  const base = {
    format: HTTP_RECEIPT_FORMAT, id: request?.id, requestDigest: await httpRequestDigest(request),
    origin: httpRequestOrigin(request?.url), signer: principalOf(app.publicKeyHex), logId: app.logId,
  }
  const refuse = (error: string) => ({ ...base, approval: ('denied' as const), error, fetchedAtMs: now() })
  let checked
  try {
    checked = checkHttpRequest(request)
    if (payload.secret !== undefined && !credentials.has(payload.secret)) throw new Error('HTTP_INVALID')
  } catch { return base.origin ? refuse('invalid') : null }
  const { url, urls, method, origin } = checked
  const approval = await approve({ origin, request: structuredClone(request), program, pid, method, url: url.href, urls: urls.map(each => each.href) })
  if (approval !== 'once' && approval !== 'origin') return refuse('denied')
  const finalizeReceipt = async (receipt: HttpReceipt, rawBody: Uint8Array, via?: string): Promise<HttpReceipt> => {
    if (!attachOriginProof && !requireOriginProof) return receipt
    const rejectOriginProof = (): HttpReceipt => ({
      ...base, approval, ...(via !== undefined ? { via } : {}), error: 'origin_proof_invalid', fetchedAtMs: now(),
    })
    let attached: HttpOriginProof | null = null
    if (attachOriginProof) {
      try {
        attached = await attachOriginProof({ request, receipt: { ...receipt }, rawBody })
      } catch {
        return rejectOriginProof()
      }
    }
    if (attached !== null && attached !== undefined) {
      receipt.originProof = attached
    }
    if (receipt.originProof && originProofPolicy) {
      const verdict = await verifyGatewayReceipt(receipt, originProofPolicy)
      if (!verdict.ok) return rejectOriginProof()
    } else if (requireOriginProof) {
      return rejectOriginProof()
    }
    return receipt
  }
  const limit = () => AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(outer ? [outer] : [])])
  if (payload.also) {
    if (requireOriginProof) {
      return { ...base, approval, error: 'origin_proof_invalid', fetchedAtMs: now() }
    }
    await onDispatch?.()
    const { parts, bytes } = await performAll(urls, each => {
      const signal = limit()
      return perform({ url: each, method, request, body: undefined, auth: null, fetchFn, relay, maxBytes, signal })
        .catch(error => { throw failureOf(error, signal, outer) })
    })
    const sha256 = await sha256Hex(bytes)
    const inlineBody = bytes.length <= INLINE_BYTES ? { base64: bytesToBase64(bytes) } : {}
    const candidateReceipt: HttpReceipt = { ...base, approval, fetchedAtMs: now(), parts, sha256, ...inlineBody }
    const finalized = await finalizeReceipt(candidateReceipt, bytes)
    if (finalized.error !== undefined) return finalized
    return await attachLargeBody(app, finalized, bytes, { ...contentOptions, signal: outer ?? undefined })
  }
  const signal = limit()
  try {
    let body: Uint8Array | undefined
    if (payload.bodyRef) {
      // A guest reference names a public blob only, never a private attachment.
      body = (await app.content.get(payload.bodyRef.slice(11), { maxBytes: HTTP_LIMITS.requestBytes, signal })) ?? undefined
      if (!body) throw new HttpFailure('network', 'request body missing')
    } else if ('body' in request) body = encoder.encode(canonicalJson(request.body))
    if (body && body.length > HTTP_LIMITS.requestBytes) throw new HttpFailure('too_large')
    let auth: Awaited<ReturnType<typeof credentialHeaders>> | null = null
    if (payload.secret) {
      try { auth = await credentialHeaders(credentials.get(payload.secret), url.hostname, signal) } catch { return refuse('invalid') }
    }
    await onDispatch?.()
    const result = await perform({ url, method, request, body, auth, fetchFn, relay, maxBytes, signal })
    const sha256 = await sha256Hex(result.bytes)
    const inlineBody = result.bytes.length <= INLINE_BYTES ? { base64: bytesToBase64(result.bytes) } : {}
    const candidateReceipt: HttpReceipt = {
      ...base, approval, via: result.via, fetchedAtMs: now(), status: result.status,
      headers: ((result.contentType === null ? {} : { 'content-type': result.contentType.slice(0, 256) }) as Record<string, string>),
      sha256,
      ...inlineBody,
    }
    const finalized = await finalizeReceipt(candidateReceipt, result.bytes, result.via)
    if (finalized.error !== undefined) return finalized
    return await attachLargeBody(app, finalized, result.bytes, { ...contentOptions, signal })
  } catch (error) {
    const failure = failureOf(error, signal, outer)
    if (!(failure instanceof HttpFailure)) throw failure
    return { ...base, approval, via: failure.via ?? 'direct', error: failure.code, fetchedAtMs: now() }
  }
}

/**
 * Verify a gateway `HttpReceipt`'s embedded `originProof` (zkTLS / witness-attested / origin-signed)
 * and any redacted credential transcript against `policy`.
 */
export async function verifyGatewayReceipt(
  receipt: HttpReceipt | null | undefined,
  policy: HttpOriginTrustPolicy,
): Promise<HttpOriginVerificationResult> {
  if (!receipt || typeof receipt !== 'object' || receipt.format !== HTTP_RECEIPT_FORMAT) {
    return { ok: false, code: 'HTTP_ORIGIN_INVALID_FORMAT', reason: `expected receipt format ${HTTP_RECEIPT_FORMAT}` }
  }
  if (receipt.error !== undefined) {
    return { ok: false, code: 'HTTP_ORIGIN_INVALID_FIELD', reason: `cannot verify origin proof on errored receipt: ${receipt.error}` }
  }
  if (!receipt.originProof) {
    return { ok: false, code: 'HTTP_ORIGIN_INVALID_FORMAT', reason: 'receipt is missing originProof' }
  }
  return verifyHttpOriginReceipt({ receipt, originProof: receipt.originProof }, policy)
}

/** What a receipt says of a failed fetch, or the error itself when the gateway stopped or the fetch is not at fault. */
function failureOf(error: unknown, signal: AbortSignal, outer: AbortSignal | null) {
  if (outer?.aborted || error instanceof HttpFailure) return error
  if ((error as Error | null)?.message === 'HTTP_PROJECTION_DENIED') return new HttpFailure('blocked')
  return signal.aborted ? new HttpFailure('timeout') : error
}

/** Upload response bytes > INLINE_BYTES to CAS only after receipt & originProof verification succeeded. */
async function attachLargeBody(app: Pick<HttpApp, 'content'>, receipt: HttpReceipt, bytes: Uint8Array, options: Parameters<Session['content']['put']>[1]): Promise<HttpReceipt> {
  if (bytes.length <= INLINE_BYTES) return receipt
  const content = await app.content.put(bytes, options)
  const stored = (content as { hash?: string, id?: string })
  return { ...receipt, bodyRef: 'cas:sha256-' + (stored.hash ?? stored.id), content }
}

/**
 * Fetch every URL, `FETCHES` at a time, and put the answers together in the order of `urls`. What has no
 * room in the body is `deferred`; the first answer always has.
 */
async function performAll(urls: readonly URL[], fetchOne: (url: URL) => ReturnType<typeof perform>) {
  const answers: (Awaited<ReturnType<typeof perform>> | HttpFailure)[] = []
  let next = 0, fetched = 0
  await Promise.all(Array.from({ length: Math.min(FETCHES, urls.length) }, async () => {
    while (next < urls.length && fetched < HTTP_LIMITS.allBytes) {
      const at = next++
      const url = urls[at]
      if (!url) continue
      try {
        const answer = answers[at] = await fetchOne(url)
        fetched += answer.bytes.length
      } catch (error) {
        if (!(error instanceof HttpFailure)) throw error
        answers[at] = error
      }
    }
  }))
  let length = 0
  const bodies: Uint8Array[] = []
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

function joined(chunks: readonly Uint8Array[], length: number) {
  const out = new Uint8Array(length)
  let at = 0
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length }
  return out
}

/** Resolve a receipt's response bytes (those of its `parts` one after the other) and check them against its digest. */
export async function readHttpBody(app: { content: Pick<Session['content'], 'get'> }, receipt: HttpReceipt, { maxBytes = receipt?.parts ? HTTP_LIMITS.allBytes : HTTP_LIMITS.responseBytes, signal }: { maxBytes?: number, signal?: AbortSignal } = {}) {
  if (receipt?.error !== undefined) throw new Error('HTTP_NO_RESPONSE:' + receipt.error)
  const ref = receipt.bodyRef
  const stored = (receipt.content as { hash?: string, id?: string } | undefined)
  if (ref && (!casRefPattern.test(ref) || ref !== 'cas:sha256-' + (stored?.hash ?? stored?.id))) {
    throw new Error('HTTP_BODY_REF_INVALID')
  }
  const bytes = ref ? await app.content.get((receipt.content as ContentReference), { maxBytes, signal }) // a matching bodyRef has one
    : base64ToBytes((receipt.base64 as string))
  if (!bytes || bytes.length > maxBytes || await sha256Hex(bytes) !== receipt.sha256) throw new Error('HTTP_BODY_MISMATCH')
  return bytes
}

export interface VerifyHttpResponseFileOptions {
  request: HttpRequest
  requestEntry: Pick<VfsEntry, 'createdBy'> | null | undefined
  responseEntry: Pick<VfsEntry, 'createdBy'> | null | undefined
  receipt: HttpReceipt | null | undefined
  logId: string
}
/**
 * Check a response file written by the gateway: the drive entry's `createdBy`
 * (set by the VFS reducer from the signed fact) must be the receipt's signer
 * and the device that staged the request.
 */
export async function verifyHttpResponseFile({ request, requestEntry, responseEntry, receipt, logId }: VerifyHttpResponseFileOptions) {
  if (!receipt || !requestEntry || !responseEntry) return false
  if (typeof receipt.signer !== 'string' || receipt.signer.length === 0) return false
  if (typeof receipt.id !== 'string' || receipt.id.length === 0) return false
  if (receipt.error === undefined && (typeof receipt.origin !== 'string' || receipt.origin.length === 0)) return false
  return Boolean(receipt.format === HTTP_RECEIPT_FORMAT && receipt.logId === logId &&
    receipt.id === request?.id && receipt.signer === responseEntry.createdBy && receipt.signer === requestEntry.createdBy &&
    receipt.requestDigest === await httpRequestDigest(request) && receipt.origin === httpRequestOrigin(request.url))
}

/** An in-memory dispatch journal. A browser passes a durable one (IndexedDB). */
export function memoryHttpJournal(): HttpJournal {
  const rows: Map<string, HttpJournalRow> = new Map()
  return {
    async get(key) { return rows.get(key) ?? null }, async set(key, value) { rows.set(key, value) }, async delete(key) { rows.delete(key) },
    async keys() { return [...rows.keys()] },
  }
}

const withLock = <T>(name: string, fn: () => Promise<T>): Promise<T> => globalThis.navigator?.locks?.request
  ? (globalThis.navigator.locks.request('chronolog-http:' + name, fn) as Promise<T>) : fn() // lib types wrap the promise twice

/** Running fork gateways by journal: a fork's requests share the parent's keys, so its rows stay meanwhile. */
const forksOf: WeakMap<HttpJournal, number> = new WeakMap()
/** Refused deliveries of one answer before the gateway writes no other. */
const DELIVERY_ATTEMPTS = 8
/**
 * Whether a process never takes this answer: its program fails on it, it does not fit a step, what
 * the program does with it is not allowed, or is more than one write may (`vm:fuel_exhausted`). The
 * process waits as before, so the same step fails again.
 */
const neverTaken = (error: unknown) => {
  if (failsAlways(error)) return true
  const reason = (error as { reason?: unknown } | null)?.reason
  return typeof reason === 'string' && /^(?:proc:(?:invalid_receipt|inbox_full|path_denied|topic_denied|halt_budget_exceeded)$)/u.test(reason)
}

/** The rest are `releaseHttpRequest`'s options. */
export type CreateEgressGatewayOptions = Partial<ReleaseHttpRequestOptions> & {
   owner: string, approve: ApproveHttp, branch?: GatewayBranch | null, procTopic?: string, driveTopic?: string, domain?: string | null, watchFiles?: boolean,
   journal?: HttpJournal, onError?: ((error: unknown, key: string) => void) | null,
   onReceipt?: ((receipt: HttpReceipt, about: { pid: string | null, id: string, requestEntry?: VfsEntry }) => void) | null,
   programOf?: (proc: ProcRecord) => string, submitOptions?: Omit<Partial<import('./shapes.ts').LogSubmission>, 'updates'> }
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
export function createEgressGateway(app: GatewayApp, {
  owner, approve, branch = null, procTopic = 'procs', driveTopic = 'vfs', domain = null, watchFiles = true,
  journal = memoryHttpJournal(), onError = null, onReceipt = null, programOf = proc => proc.argv?.[0] ?? proc.pid,
  submitOptions = {},
  ...options
}: CreateEgressGatewayOptions = ({} as CreateEgressGatewayOptions)) {
  if (typeof approve !== 'function') throw new Error('HTTP_APPROVAL_REQUIRED')
  if (typeof owner !== 'string' || !owner) throw new Error('HTTP_OWNER_REQUIRED')
  /** Where requests wait and their receipts go: the session, or the fork. */
  const target = branch ?? app
  const log = writeAndWatch(target)
  const running: Map<string, Promise<unknown>> = new Map()
  const controller = new AbortController()
  let unsubscribe: (() => void) | null = null
  let scanning: Promise<string[]> | null = null
  let dirty = false
  /** Refused deliveries, by job. */
  const refusals = stepRefusals()
  /** The scan that delivers the next of them. */
  let again: { at: number, timer: ReturnType<typeof setTimeout> | undefined } = { at: Infinity, timer: undefined }
  if (branch) forksOf.set(journal, (forksOf.get(journal) ?? 0) + 1)

  // Act on this device's fold, like any write: the delivery is done when it folds here. A later
  // refusal (say a `late` write) leaves the process waiting, and the next scan delivers the
  // journaled response again; nothing waits for finality.
  const write = async (submission: OsSubmission) => {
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
   */
  async function deliveryOf(prefix: string, seed: string) {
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
  async function forget(key: string, delivery: string) {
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
   */
  async function settle(key: string, method: string, deliver: () => ReturnType<typeof deliveryOf>, release: (uncertain: boolean) => Promise<HttpReceipt | null>) {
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
          row = { phase: 'receipt', receipt: (await release(true) as HttpReceipt), ...delivery } // an uncertain one is always made
        } else {
          const receipt = await release(false)
          if (!receipt) return null
          row = { phase: 'receipt', receipt, ...delivery }
        }
        await journal.set(key, row)
      } else if (!branch && row.delivery !== id) await journal.set(key, row = { ...row, ...delivery })
      return { receipt: (row.receipt as HttpReceipt), operationId: id, last }
    })
  }

  async function processJob(proc: ProcRecord) {
    // ownedHttpWaits lists only processes that have both
    const request = (proc.httpRequest as ProcHttpRequest)
    const c = (proc.pendingContinuation as import('./shapes.ts').PendingContinuation)
    // One fetch per intent (process incarnation, request id and digest), whatever step its job is at by
    // then: if a reordered history moves the wait, the journaled response is delivered again there
    // instead of being fetched twice.
    const key = [app.logId, 'proc', proc.pid, proc.incarnation, request.id, await httpRequestDigest(request)].join('/')
    const settled = await settle(key, request.method ?? 'GET', () => deliveryOf('http-deliver:', key + '/' + c.stepId), uncertain => uncertain
      ? uncertainReceipt(request)
      : releaseHttpRequest(app, request, { ...options, approve, pid: proc.pid, program: programOf(proc), signal: controller.signal,
        onDispatch: () => journal.set(key, { phase: 'dispatching' }) }))
    if (!settled) return
    const deliver = (data: HttpReceipt, operationId: string) => writeProc(operationId, 'deliver', {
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
   */
  async function taken(delivery: Promise<void>, last: boolean, key: string | null = null) {
    try { await delivery; return true } catch (error) {
      if (!neverTaken(error) && !(last && (error as { outcome?: string }).outcome === 'rejected')) throw error
      if (key !== null) report(error, key)
      return false
    }
  }

  /** Write a command to the process tree; one that comes too late (killed, forked away, delivered by another device) is dropped. */
  async function writeProc(operationId: string, command: string, args: Record<string, unknown>) {
    const updates: LogTopicUpdate[] = [{ topic: procTopic, input: { command, arguments: args } }]
    try { await write({ ...submitOptions, ...(domain ? { domain } : {}), operationId, updates }) } catch (error) {
      const refused = (error as { outcome?: string, reason: string })
      if (refused.outcome !== 'rejected' || !/^proc:(continuation_fenced|terminated|already_terminated|unknown_pid)$/u.test(refused.reason)) throw error
    }
  }

  /** End a process that takes no answer at all, as a crash ends a program. Only while it still waits for this one. */
  async function kill(pid: string, at: import('./shapes.ts').PendingContinuation, request: string, key: string) {
    const { id } = await deliveryOf('http-kill:', key + '/' + at.stepId)
    const now = (await target.query(procTopic, { query: 'get', arguments: { pid } }) as ProcRecord | null)
    if (now?.incarnation === at.incarnation && now.httpRequest?.id === request) {
      await writeProc(id, 'signal', { pid, signal: 'SIGKILL', expectedProcess: { incarnation: now.incarnation, stateRoot: now.stateRoot } })
    }
    return id
  }

  async function uncertainReceipt(request: HttpRequest): Promise<HttpReceipt> {
    return { format: HTTP_RECEIPT_FORMAT, id: request.id, requestDigest: await httpRequestDigest(request),
      origin: httpRequestOrigin(request.url), approval: 'once', via: 'direct', error: 'uncertain',
      fetchedAtMs: Date.now(), signer: principalOf(app.publicKeyHex), logId: app.logId }
  }

  async function fileJob(id: string, requestEntry: VfsEntry) {
    const key = [app.logId, 'file', id].join('/')
    const file = await readDriveRange(app, (topic, input) => target.query(topic, input), driveTopic, { path: REQUESTS + '/' + id + '.json', encoding: 'utf8', length: 8192 })
    let request: HttpRequestPayload | undefined
    try { if (file && file.size <= 8192) request = JSON.parse((file.text as string)) } catch { /* refused below */ }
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
      const refused = (error as { outcome?: string, reason: string })
      if (refused.outcome !== 'rejected' || !/^vfs:version_conflict/u.test(refused.reason)) throw error
    }
    if (!branch) void forget(key, operationId)
    onReceipt?.(receipt, { pid: null, id, requestEntry })
  }

  function report(error: unknown, key: string) {
    if (controller.signal.aborted) return
    if (!onError) return console.warn('HTTP gateway failed', key, error)
    try { onError(error, key) }
    catch (observerError) { console.warn('HTTP gateway error handler failed', observerError, error) }
  }

  function launch(key: string, run: () => Promise<unknown>) {
    if (running.has(key)) return
    // A receipt the process refuses goes in again after a wait (step-refusals.ts): the refusal itself
    // changes the log, and so scans again.
    const until = refusals.waits(key, '')
    if (until !== null) return void scanAgainAt(until)
    running.set(key, run().catch(error => {
      if ((error as { outcome?: unknown } | null)?.outcome === 'rejected') scanAgainAt(refusals.note(key, '', error))
      report(error, key)
    }).finally(() => running.delete(key)))
  }

  function scanAgainAt(until: number) {
    if (!unsubscribe || until >= again.at) return
    clearTimeout(again.timer)
    again = { at: until, timer: setTimeout(() => {
      again = { at: Infinity, timer: undefined }
      if (unsubscribe) scheduleScan()
    }, Math.max(0, until - Date.now())) }
    again.timer?.unref?.()
  }

  async function scan() {
    const jobs: string[] = []
    const state = (await queryOptionalTopic(target, procTopic, { query: 'list', arguments: {} }) as import('./shapes.ts').ProcTreeState | null)
    // Without a key nothing in the log is this device's own
    const me = app.publicKeyHex === undefined ? null : principalOf(app.publicKeyHex)
    for (const proc of ownedHttpWaits(state?.procs, owner, me)) {
      // Not by its step: the job may go on while the request is under way
      const key = ['proc', proc.pid, proc.incarnation, (proc.httpRequest as ProcHttpRequest).id].join(':')
      jobs.push(key)
      launch(key, () => processJob(proc))
    }
    if (watchFiles) {
      const list = async (path: string) => (await queryOptionalTopic(target, driveTopic, { query: 'readdir', arguments: { path } }) as VfsEntry[] | null)
      const [requests, responses] = await Promise.all([list(REQUESTS), list(RESPONSES)])
      const answered = new Set((responses ?? []).map(row => row.path.split('/').at(-1)))
      for (const row of requests ?? []) {
        const name = (row.path.split('/').at(-1) as string)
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
