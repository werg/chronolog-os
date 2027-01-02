// SPDX-License-Identifier: MIT
// Browser-safe: replayable local `/dev/http` service for NatLang execution (`https://natlang.internal`).
//
// Exposes NatLang capabilities (`decide`, `run`, `chat`, `json`, `status`) to guest OS programs
// over Chronolog's deterministic `/dev/http` boundary. Every response is delivered through the
// log (or one-shot run answers) and accompanied by a canonical `chronolog-outside-receipt/v1`
// receipt so every replica replays identical bytes and callers can archive receipts in CAS or SQL.

import { bytesToBase64 } from './base64.ts'
import type { GatewayApp } from './http.ts'
import { canonicalJson, sha256Hex } from './internal/util.ts'
import { serveNetwork, type ServeNetworkOptions } from './network.ts'
import type { ServiceRequest } from './outside.ts'
import { OUTSIDE_RECEIPT_FORMAT, receiptOf, type Asked, type OutsideReceipt } from './outside-receipt.ts'
import type { OutsideAnswer, OutsideRequest } from './run-write.ts'
import type { HeaderList } from './vault.ts'

/** Default internal origin for replayable local NatLang requests over `/dev/http`. */
export const NATLANG_INTERNAL_ORIGIN = 'https://natlang.internal'

export type NatlangCapability = 'decide' | 'run' | 'chat' | 'json'

export interface NatlangUsage {
  readonly input_tokens?: number
  readonly output_tokens?: number
  readonly prompt_tokens?: number
  readonly completion_tokens?: number
  readonly total_tokens?: number
}

export interface NatlangRequestContext {
  readonly method: string
  readonly url: URL
  readonly headers: HeaderList
  readonly requestDigest: string
  readonly pid?: string
  readonly program?: string
  readonly signal?: AbortSignal
}

export interface NatlangDecideRequest {
  readonly input: unknown
  readonly options: readonly string[]
  readonly instructions?: string
  readonly untrusted?: boolean
  readonly context?: unknown
  readonly model?: string
}

export interface NatlangDecideResponse {
  readonly value: string | boolean | number
  readonly probabilities?: Readonly<Record<string, number>>
  readonly confidence: number
  readonly scored: boolean
  readonly reason?: string
  readonly model?: string
  readonly usage?: NatlangUsage
  readonly receipt?: OutsideReceipt
}

export interface NatlangRunRequest {
  readonly source?: string
  readonly path?: string
  readonly args?: unknown
  readonly readout?: string
  readonly untrustedArgs?: unknown
  readonly model?: string
  readonly schema?: unknown
}

export interface NatlangRunResponse {
  readonly ok: boolean
  readonly value: unknown
  readonly confidence?: number
  readonly scored?: boolean
  readonly model?: string
  readonly usage?: NatlangUsage
  readonly error?: string
  readonly receipt?: OutsideReceipt
}

export interface NatlangChatMessage {
  readonly role: string
  readonly content: string
}

export interface NatlangChatRequest {
  readonly prompt?: string
  readonly input?: string
  readonly instructions?: string
  readonly messages?: readonly NatlangChatMessage[]
  readonly context?: unknown
  readonly model?: string
}

export interface NatlangChatResponse {
  readonly text: string
  readonly model?: string
  readonly usage?: NatlangUsage
  readonly receipt?: OutsideReceipt
}

export interface NatlangJsonRequest {
  readonly prompt?: string
  readonly input?: unknown
  readonly instructions?: string
  readonly schema?: unknown
  readonly context?: unknown
  readonly model?: string
}

export interface NatlangJsonResponse {
  readonly value: unknown
  readonly model?: string
  readonly usage?: NatlangUsage
  readonly receipt?: OutsideReceipt
}

export interface NatlangStatusResponse {
  readonly ok: boolean
  readonly available: boolean
  readonly provider?: string
  readonly model?: string | null
  readonly capabilities: readonly string[]
  readonly endpoints?: readonly string[]
  readonly version?: string
}

export interface NatlangServiceHandler {
  readonly decide?: (request: NatlangDecideRequest, context: NatlangRequestContext) => NatlangDecideResponse | Promise<NatlangDecideResponse>
  readonly run?: (request: NatlangRunRequest, context: NatlangRequestContext) => NatlangRunResponse | Promise<NatlangRunResponse>
  readonly chat?: (request: NatlangChatRequest, context: NatlangRequestContext) => NatlangChatResponse | Promise<NatlangChatResponse>
  readonly json?: (request: NatlangJsonRequest, context: NatlangRequestContext) => NatlangJsonResponse | Promise<NatlangJsonResponse>
  readonly status?: (context: NatlangRequestContext) => NatlangStatusResponse | Promise<NatlangStatusResponse>
}

export interface NatlangServiceOptions {
  /** Internal origin handled by this service (default `https://natlang.internal`). */
  readonly origin?: string
  /** Receipt slot name recorded in `chronolog-outside-receipt/v1` (default `'natlang'`). */
  readonly receiptName?: string | null
  /** Optional provider label surfaced by default `GET /v1/status`. */
  readonly provider?: string
  /** Optional default model label surfaced by default `GET /v1/status`. */
  readonly defaultModel?: string | null
  /** Clock used for `atMs` in emitted receipts (default `Date.now`). */
  readonly now?: () => number
  /** Invoked for every handled request with its canonical `chronolog-outside-receipt/v1` receipt and response bytes. */
  readonly onReceipt?: (asked: Asked) => void | Promise<void>
}

/** Handler signature accepted by `createOutside`, `serveNetwork`, and `runOnline` under `services`. */
export type NatlangServiceHttpHandler = (request: ServiceRequest) => Promise<Response>

/** Fallback handler for one-shot `runOnOs(..., { outside })` requests outside `origin`. */
export type NatlangOutsideFallback = (request: OutsideRequest) => Promise<OutsideAnswer>

export interface NatlangOutsideOptions extends NatlangServiceOptions {
  /** Handler for requests whose origin does not match `origin`. Defaults to returning `{ error: 'denied' }`. */
  readonly fallback?: NatlangOutsideFallback | null
}

export interface ServeNatlangOptions extends Omit<ServeNetworkOptions, 'services'> {
  readonly handler: NatlangServiceHandler
  readonly origin?: string
  readonly receiptName?: string | null
  readonly provider?: string
  readonly defaultModel?: string | null
  readonly now?: () => number
  readonly onReceipt?: (asked: Asked) => void | Promise<void>
  readonly services?: ServeNetworkOptions['services']
}

const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return 'NatLang service handler failed'
}

function capabilitiesOf(handler: NatlangServiceHandler): readonly NatlangCapability[] {
  const caps: NatlangCapability[] = []
  if (typeof handler.decide === 'function') caps.push('decide')
  if (typeof handler.run === 'function') caps.push('run')
  if (typeof handler.chat === 'function') caps.push('chat')
  if (typeof handler.json === 'function') caps.push('json')
  return caps
}

function parseJsonBody(body: Uint8Array | null): { readonly ok: true, readonly value: Record<string, unknown> } | { readonly ok: false, readonly detail: string } {
  if (body === null || body.byteLength === 0) return { ok: true, value: {} }
  let parsed: unknown
  try {
    parsed = JSON.parse(TEXT_DECODER.decode(body))
  } catch (error) {
    return { ok: false, detail: `Invalid JSON request body: ${errorMessage(error)}` }
  }
  if (!isPlainRecord(parsed)) {
    return { ok: false, detail: 'Request body must be a JSON object' }
  }
  return { ok: true, value: parsed }
}

function validateDecideRequest(body: Record<string, unknown>): { readonly ok: true, readonly value: NatlangDecideRequest } | { readonly ok: false, readonly detail: string } {
  const { input, options, instructions, untrusted, context, model } = body
  if (input === undefined) return { ok: false, detail: 'Missing required field "input"' }
  if (!Array.isArray(options) || options.length === 0 || !options.every((opt): opt is string => typeof opt === 'string' && opt.length > 0)) {
    return { ok: false, detail: 'Field "options" must be a non-empty array of non-empty strings' }
  }
  if (instructions !== undefined && typeof instructions !== 'string') {
    return { ok: false, detail: 'Field "instructions" must be a string' }
  }
  if (untrusted !== undefined && typeof untrusted !== 'boolean') {
    return { ok: false, detail: 'Field "untrusted" must be a boolean' }
  }
  if (model !== undefined && typeof model !== 'string') {
    return { ok: false, detail: 'Field "model" must be a string' }
  }
  return {
    ok: true,
    value: {
      input,
      options,
      ...(instructions !== undefined ? { instructions } : {}),
      ...(untrusted !== undefined ? { untrusted } : {}),
      ...(context !== undefined ? { context } : {}),
      ...(model !== undefined ? { model } : {}),
    },
  }
}

function validateRunRequest(body: Record<string, unknown>): { readonly ok: true, readonly value: NatlangRunRequest } | { readonly ok: false, readonly detail: string } {
  const { source, path, args, readout, untrustedArgs, model, schema } = body
  if (source !== undefined && typeof source !== 'string') {
    return { ok: false, detail: 'Field "source" must be a string' }
  }
  if (path !== undefined && typeof path !== 'string') {
    return { ok: false, detail: 'Field "path" must be a string' }
  }
  if (source === undefined && path === undefined) {
    return { ok: false, detail: 'Either "source" or "path" is required' }
  }
  if (readout !== undefined && typeof readout !== 'string') {
    return { ok: false, detail: 'Field "readout" must be a string' }
  }
  if (model !== undefined && typeof model !== 'string') {
    return { ok: false, detail: 'Field "model" must be a string' }
  }
  return {
    ok: true,
    value: {
      ...(source !== undefined ? { source } : {}),
      ...(path !== undefined ? { path } : {}),
      args: args === undefined ? {} : args,
      ...(readout !== undefined ? { readout } : {}),
      ...(untrustedArgs !== undefined ? { untrustedArgs } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(schema !== undefined ? { schema } : {}),
    },
  }
}

function validateChatRequest(body: Record<string, unknown>): { readonly ok: true, readonly value: NatlangChatRequest } | { readonly ok: false, readonly detail: string } {
  const { prompt, input, instructions, messages, context, model } = body
  if (prompt !== undefined && typeof prompt !== 'string') return { ok: false, detail: 'Field "prompt" must be a string' }
  if (input !== undefined && typeof input !== 'string') return { ok: false, detail: 'Field "input" must be a string' }
  if (instructions !== undefined && typeof instructions !== 'string') return { ok: false, detail: 'Field "instructions" must be a string' }
  if (model !== undefined && typeof model !== 'string') return { ok: false, detail: 'Field "model" must be a string' }
  let normalizedMessages: readonly NatlangChatMessage[] | undefined
  if (messages !== undefined) {
    if (!Array.isArray(messages) || !messages.every((entry): entry is NatlangChatMessage => isPlainRecord(entry) && typeof entry.role === 'string' && typeof entry.content === 'string')) {
      return { ok: false, detail: 'Field "messages" must be an array of { role, content } objects' }
    }
    normalizedMessages = messages
  }
  if (prompt === undefined && input === undefined && instructions === undefined && (!normalizedMessages || normalizedMessages.length === 0)) {
    return { ok: false, detail: 'Provide at least one of "prompt", "input", "instructions", or "messages"' }
  }
  return {
    ok: true,
    value: {
      ...(prompt !== undefined ? { prompt } : {}),
      ...(input !== undefined ? { input } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      ...(normalizedMessages !== undefined ? { messages: normalizedMessages } : {}),
      ...(context !== undefined ? { context } : {}),
      ...(model !== undefined ? { model } : {}),
    },
  }
}

function validateJsonRequest(body: Record<string, unknown>): { readonly ok: true, readonly value: NatlangJsonRequest } | { readonly ok: false, readonly detail: string } {
  const { prompt, input, instructions, schema, context, model } = body
  if (prompt !== undefined && typeof prompt !== 'string') return { ok: false, detail: 'Field "prompt" must be a string' }
  if (instructions !== undefined && typeof instructions !== 'string') return { ok: false, detail: 'Field "instructions" must be a string' }
  if (model !== undefined && typeof model !== 'string') return { ok: false, detail: 'Field "model" must be a string' }
  return {
    ok: true,
    value: {
      ...(prompt !== undefined ? { prompt } : {}),
      ...(input !== undefined ? { input } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      ...(schema !== undefined ? { schema } : {}),
      ...(context !== undefined ? { context } : {}),
      ...(model !== undefined ? { model } : {}),
    },
  }
}

interface DispatchedPayload {
  readonly status: number
  readonly payload: unknown
}

async function dispatchNatlang(
  handler: NatlangServiceHandler,
  options: NatlangServiceOptions,
  method: string,
  url: URL,
  body: Uint8Array | null,
  ctx: NatlangRequestContext,
): Promise<DispatchedPayload> {
  const path = url.pathname
  const upper = method.toUpperCase()

  if (path === '/v1/status') {
    if (upper !== 'GET' && upper !== 'HEAD') {
      return { status: 405, payload: { ok: false, error: 'NATLANG_METHOD_NOT_ALLOWED', detail: 'Use GET /v1/status' } }
    }
    if (typeof handler.status === 'function') {
      return { status: 200, payload: await handler.status(ctx) }
    }
    const capabilities = capabilitiesOf(handler)
    const statusBody: NatlangStatusResponse = {
      ok: true,
      available: capabilities.length > 0,
      provider: options.provider ?? 'natlang',
      model: options.defaultModel ?? null,
      capabilities,
      endpoints: ['/v1/status', ...capabilities.map(cap => `/v1/${cap}`)],
    }
    return { status: 200, payload: statusBody }
  }

  if (path === '/v1/decide' || path === '/v1/run' || path === '/v1/chat' || path === '/v1/json') {
    if (upper !== 'POST') {
      return { status: 405, payload: { ok: false, error: 'NATLANG_METHOD_NOT_ALLOWED', detail: `Use POST ${path}` } }
    }
    const parsed = parseJsonBody(body)
    if (!parsed.ok) {
      return { status: 400, payload: { ok: false, error: 'NATLANG_INVALID_JSON', detail: parsed.detail } }
    }

    if (path === '/v1/decide') {
      if (typeof handler.decide !== 'function') {
        return { status: 501, payload: { ok: false, error: 'NATLANG_CAPABILITY_UNAVAILABLE', detail: 'decide is not configured' } }
      }
      const checked = validateDecideRequest(parsed.value)
      if (!checked.ok) {
        return { status: 400, payload: { ok: false, error: 'NATLANG_INVALID_REQUEST', detail: checked.detail } }
      }
      return { status: 200, payload: await handler.decide(checked.value, ctx) }
    }

    if (path === '/v1/run') {
      if (typeof handler.run !== 'function') {
        return { status: 501, payload: { ok: false, error: 'NATLANG_CAPABILITY_UNAVAILABLE', detail: 'run is not configured' } }
      }
      const checked = validateRunRequest(parsed.value)
      if (!checked.ok) {
        return { status: 400, payload: { ok: false, error: 'NATLANG_INVALID_REQUEST', detail: checked.detail } }
      }
      return { status: 200, payload: await handler.run(checked.value, ctx) }
    }

    if (path === '/v1/chat') {
      if (typeof handler.chat !== 'function') {
        return { status: 501, payload: { ok: false, error: 'NATLANG_CAPABILITY_UNAVAILABLE', detail: 'chat is not configured' } }
      }
      const checked = validateChatRequest(parsed.value)
      if (!checked.ok) {
        return { status: 400, payload: { ok: false, error: 'NATLANG_INVALID_REQUEST', detail: checked.detail } }
      }
      return { status: 200, payload: await handler.chat(checked.value, ctx) }
    }

    if (typeof handler.json !== 'function') {
      return { status: 501, payload: { ok: false, error: 'NATLANG_CAPABILITY_UNAVAILABLE', detail: 'json is not configured' } }
    }
    const checked = validateJsonRequest(parsed.value)
    if (!checked.ok) {
      return { status: 400, payload: { ok: false, error: 'NATLANG_INVALID_REQUEST', detail: checked.detail } }
    }
    return { status: 200, payload: await handler.json(checked.value, ctx) }
  }

  return { status: 404, payload: { ok: false, error: 'NATLANG_NOT_FOUND', detail: `Unknown endpoint: ${path}` } }
}

interface InternalHttpRequest {
  readonly method: string
  readonly url: URL
  readonly headers: HeaderList
  readonly body: Uint8Array | null
  readonly digest: string
  readonly pid?: string
  readonly program?: string
  readonly signal?: AbortSignal
}

interface InternalHttpResponse {
  readonly status: number
  readonly headers: HeaderList
  readonly body: Uint8Array<ArrayBuffer>
  readonly asked: Asked
}

async function handleWithReceipt(
  handler: NatlangServiceHandler,
  options: NatlangServiceOptions,
  req: InternalHttpRequest,
): Promise<InternalHttpResponse> {
  const receiptName = options.receiptName === undefined ? 'natlang' : options.receiptName
  const now = options.now ?? (() => Date.now())
  const ctx: NatlangRequestContext = {
    method: req.method,
    url: req.url,
    headers: req.headers,
    requestDigest: req.digest,
    ...(req.pid !== undefined ? { pid: req.pid } : {}),
    ...(req.program !== undefined ? { program: req.program } : {}),
    ...(req.signal !== undefined ? { signal: req.signal } : {}),
  }

  let dispatched: DispatchedPayload
  try {
    dispatched = await dispatchNatlang(handler, options, req.method, req.url, req.body, ctx)
  } catch (error) {
    if (req.signal?.aborted) throw error
    dispatched = {
      status: 500,
      payload: { ok: false, error: 'NATLANG_HANDLER_ERROR', detail: errorMessage(error) },
    }
  }

  const responseHeaders: HeaderList = [
    ['content-type', 'application/json; charset=utf-8'],
    ['cache-control', 'no-store'],
    ['x-chronolog-receipt-format', OUTSIDE_RECEIPT_FORMAT],
    ['x-chronolog-request-digest', req.digest],
  ]
  const bodyBytes: Uint8Array<ArrayBuffer> = req.method.toUpperCase() === 'HEAD'
    ? new Uint8Array(0)
    : TEXT_ENCODER.encode(JSON.stringify(dispatched.payload))

  const asked = await receiptOf(
    { name: receiptName, method: req.method.toUpperCase(), url: req.url.href, request: req.digest },
    Math.trunc(now()),
    { status: dispatched.status, headers: responseHeaders, body: bodyBytes },
  )
  await options.onReceipt?.(asked)

  return {
    status: dispatched.status,
    headers: responseHeaders,
    body: bodyBytes,
    asked,
  }
}

async function computeServiceDigest(request: ServiceRequest): Promise<string> {
  return sha256Hex(canonicalJson({
    method: request.method.toUpperCase(),
    url: request.url.href,
    headers: request.headers,
    body: request.body !== null && request.body.byteLength > 0 ? bytesToBase64(request.body) : null,
  }))
}

/**
 * Create a local `/dev/http` service handler for `https://natlang.internal` compatible with
 * `serveNetwork({ services: { [NATLANG_INTERNAL_ORIGIN]: service } })`, `createOutside`, and `runOnline`.
 * Emits a canonical `chronolog-outside-receipt/v1` receipt for every handled request via `options.onReceipt`.
 */
export function createNatlangHttpService(
  handler: NatlangServiceHandler,
  options: NatlangServiceOptions = {},
): NatlangServiceHttpHandler {
  if (handler === null || typeof handler !== 'object') {
    throw new TypeError('NATLANG_HANDLER_REQUIRED')
  }
  return async (request: ServiceRequest): Promise<Response> => {
    const digest = await computeServiceDigest(request)
    const handled = await handleWithReceipt(handler, options, {
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: request.body,
      digest,
      pid: request.pid,
      program: request.program,
      signal: request.signal,
    })
    return new Response(handled.body, {
      status: handled.status,
      headers: handled.headers.map(([name, value]): [string, string] => [name, value]),
    })
  }
}

/**
 * Create a one-shot `outside` handler for `runOnOs(app, { ..., outside })` that intercepts
 * requests to `https://natlang.internal` (or `options.origin`), records canonical
 * `chronolog-outside-receipt/v1` receipts using the kernel's exact request digest, and delegates
 * any other origin to `fallback` (or denies it if no fallback is provided).
 */
export function createNatlangOutside(
  handler: NatlangServiceHandler,
  fallbackOrOptions: NatlangOutsideFallback | NatlangOutsideOptions | null = null,
  extraOptions: NatlangServiceOptions = {},
): (request: OutsideRequest) => Promise<OutsideAnswer> {
  if (handler === null || typeof handler !== 'object') {
    throw new TypeError('NATLANG_HANDLER_REQUIRED')
  }
  const fallback: NatlangOutsideFallback | null = typeof fallbackOrOptions === 'function'
    ? fallbackOrOptions
    : fallbackOrOptions?.fallback ?? null
  const options: NatlangServiceOptions = typeof fallbackOrOptions === 'function' || fallbackOrOptions === null
    ? extraOptions
    : { ...fallbackOrOptions, ...extraOptions }
  const origin = new URL(options.origin ?? NATLANG_INTERNAL_ORIGIN).origin

  return async (request: OutsideRequest): Promise<OutsideAnswer> => {
    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      return { error: 'invalid' }
    }
    if (url.origin !== origin) {
      if (fallback !== null) return fallback(request)
      return { error: 'denied' }
    }
    const headers: HeaderList = request.headers.map(([name, value]): readonly [string, string] => [name, value])
    const handled = await handleWithReceipt(handler, options, {
      method: request.method,
      url,
      headers,
      body: request.body.byteLength > 0 ? request.body : null,
      digest: request.digest,
    })
    return {
      status: handled.status,
      headers: handled.headers,
      body: handled.body,
    }
  }
}

/**
 * Convenience wrapper combining `serveNetwork` with `createNatlangHttpService` bound to
 * `NATLANG_INTERNAL_ORIGIN` (preserving any additional custom `services`).
 */
export function serveNatlang(app: GatewayApp, options: ServeNatlangOptions): ReturnType<typeof serveNetwork> {
  const {
    handler,
    origin = NATLANG_INTERNAL_ORIGIN,
    receiptName,
    provider,
    defaultModel,
    now,
    onReceipt,
    services,
    ...networkOpts
  } = options
  const normalizedOrigin = new URL(origin).origin
  const natlangService = createNatlangHttpService(handler, {
    origin: normalizedOrigin,
    ...(receiptName !== undefined ? { receiptName } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(now !== undefined ? { now } : {}),
    ...(onReceipt !== undefined ? { onReceipt } : {}),
  })
  return serveNetwork(app, {
    ...networkOpts,
    services: {
      ...services,
      [normalizedOrigin]: natlangService,
    },
  })
}
