// SPDX-License-Identifier: MIT
// node:http and fetch as a loopback inside this process: a guest has no sockets. Requests elsewhere
// go through curl or chronolog.http, with the owner's approval.
const { EventEmitter } = load('events')
const { Buffer } = load('buffer')
const { Readable, Writable } = load('stream')
const { URL } = load('url')
const servers = new Map()
let nextPort = 30000
const coded = (code, message, Type = Error) => Object.assign(new Type(message), { code })
const STATUS_CODES = { 100: 'Continue', 101: 'Switching Protocols', 102: 'Processing', 103: 'Early Hints', 200: 'OK', 201: 'Created', 202: 'Accepted', 203: 'Non-Authoritative Information',
  204: 'No Content', 205: 'Reset Content', 206: 'Partial Content', 207: 'Multi-Status', 208: 'Already Reported', 226: 'IM Used', 300: 'Multiple Choices', 301: 'Moved Permanently', 302: 'Found',
  303: 'See Other', 304: 'Not Modified', 305: 'Use Proxy', 307: 'Temporary Redirect', 308: 'Permanent Redirect', 400: 'Bad Request', 401: 'Unauthorized', 402: 'Payment Required', 403: 'Forbidden',
  404: 'Not Found', 405: 'Method Not Allowed', 406: 'Not Acceptable', 407: 'Proxy Authentication Required', 408: 'Request Timeout', 409: 'Conflict', 410: 'Gone', 411: 'Length Required',
  412: 'Precondition Failed', 413: 'Payload Too Large', 414: 'URI Too Long', 415: 'Unsupported Media Type', 416: 'Range Not Satisfiable', 417: 'Expectation Failed', 418: "I'm a Teapot",
  421: 'Misdirected Request', 422: 'Unprocessable Entity', 423: 'Locked', 424: 'Failed Dependency', 425: 'Too Early', 426: 'Upgrade Required', 428: 'Precondition Required', 429: 'Too Many Requests',
  431: 'Request Header Fields Too Large', 451: 'Unavailable For Legal Reasons', 500: 'Internal Server Error', 501: 'Not Implemented', 502: 'Bad Gateway', 503: 'Service Unavailable',
  504: 'Gateway Timeout', 505: 'HTTP Version Not Supported', 506: 'Variant Also Negotiates', 507: 'Insufficient Storage', 508: 'Loop Detected', 509: 'Bandwidth Limit Exceeded', 510: 'Not Extended', 511: 'Network Authentication Required' }
const METHODS = ('ACL BIND CHECKOUT CONNECT COPY DELETE GET HEAD LINK LOCK M-SEARCH MERGE MKACTIVITY MKCALENDAR MKCOL MOVE NOTIFY OPTIONS PATCH POST PROPFIND PROPPATCH PURGE PUT QUERY REBIND REPORT ' +
  'SEARCH SOURCE SUBSCRIBE TRACE UNBIND UNLINK UNLOCK UNSUBSCRIBE').split(' ')
const inherits = (Child, Parent) => { Object.setPrototypeOf(Child.prototype, Parent.prototype); Object.setPrototypeOf(Child, Parent) }
const socket = () => Object.assign(new EventEmitter(), { remoteAddress: '127.0.0.1', remoteFamily: 'IPv4', remotePort: 0, localAddress: '127.0.0.1', encrypted: false, writable: true, destroyed: false,
  setTimeout() { return this }, setNoDelay() { return this }, setKeepAlive() { return this }, ref() { return this }, unref() { return this }, destroy() { this.destroyed = true; return this }, end() { return this } })
const validateHeaderName = name => { if (typeof name !== 'string' || !/^[\^`\-\w!#$%&'*+.|~]+$/.test(name)) throw coded('ERR_INVALID_HTTP_TOKEN', `Header name must be a valid HTTP token ["${name}"]`, TypeError) }
const validateHeaderValue = (name, value) => {
  if (value === undefined) throw coded('ERR_HTTP_INVALID_HEADER_VALUE', `Invalid value "undefined" for header "${name}"`, TypeError)
  if (/[^\t\x20-\x7e\x80-\xff]/.test(value)) throw coded('ERR_INVALID_CHAR', `Invalid character in header content ["${name}"]`, TypeError)
}

function IncomingMessage(from) {
  Readable.call(this)
  this.socket = this.connection = from ?? socket()
  this.httpVersion = '1.1'
  this.httpVersionMajor = this.httpVersionMinor = 1
  this.complete = this.aborted = false
  this.rawHeaders = []
  this.headers = {}
  this.trailers = {}
  this.rawTrailers = []
  this.url = ''
  this.method = this.statusCode = this.statusMessage = null
}
inherits(IncomingMessage, Readable)
Object.assign(IncomingMessage.prototype, {
  _read() {},
  setTimeout(_ms, done) { if (done) this.on('timeout', done); return this },
  _headers(entries) {
    for (const [name, value] of entries) {
      const key = name.toLowerCase()
      for (const v of [value].flat()) {
        const text = String(v)
        this.rawHeaders.push(name, text)
        if (key === 'set-cookie') (this.headers[key] ??= []).push(text)
        else if (!Object.hasOwn(this.headers, key)) this.headers[key] = text
        else if (!/^(age|authorization|content-length|content-type|etag|expires|from|host|if-modified-since|if-unmodified-since|last-modified|location|max-forwards|proxy-authorization|referer|retry-after|server|user-agent)$/.test(key)) this.headers[key] += (key === 'cookie' ? '; ' : ', ') + text
      }
    }
  },
})
Object.defineProperty(IncomingMessage.prototype, 'headersDistinct', { configurable: true, get() { const out = { __proto__: null }; for (let i = 0; i < this.rawHeaders.length; i += 2) (out[this.rawHeaders[i].toLowerCase()] ??= []).push(this.rawHeaders[i + 1]); return out } })

/** What a request and a response being written share: headers, then a body handed to `_target`. */
function OutgoingMessage() {
  Writable.call(this)
  this._sent = new Map()
  this._early = []
  this.headersSent = false
  this.sendDate = true
  this.socket = this.connection = null
}
inherits(OutgoingMessage, Writable)
Object.assign(OutgoingMessage.prototype, {
  setHeader(name, value) {
    if (this.headersSent) throw coded('ERR_HTTP_HEADERS_SENT', 'Cannot set headers after they are sent to the client')
    validateHeaderName(name)
    for (const v of [value].flat()) validateHeaderValue(name, v)
    this._sent.set(name.toLowerCase(), [name, value])
    return this
  },
  setHeaders(headers) { for (const [name, value] of headers) this.setHeader(name, value); return this },
  appendHeader(name, value) { const old = this.getHeader(name); return this.setHeader(name, old === undefined ? value : [old, value].flat()) },
  getHeader(name) { return this._sent.get(String(name).toLowerCase())?.[1] },
  getHeaders() { return Object.assign(Object.create(null), Object.fromEntries([...this._sent].map(([key, [, value]]) => [key, value]))) },
  getHeaderNames() { return [...this._sent.keys()] },
  getRawHeaderNames() { return [...this._sent.values()].map(([name]) => name) },
  hasHeader(name) { return this._sent.has(String(name).toLowerCase()) },
  removeHeader(name) { if (this.headersSent) throw coded('ERR_HTTP_HEADERS_SENT', 'Cannot remove headers after they are sent to the client'); this._sent.delete(String(name).toLowerCase()) },
  flushHeaders() { this._begin() },
  addTrailers() {},
  setTimeout(_ms, done) { if (done) this.on('timeout', done); return this },
  _write(chunk, _encoding, done) { this._begin(); if (this._target) this._target.push(chunk); else this._early.push(chunk); done() },
  _final(done) { this._begin(); this._over = true; if (this._target) { this._target.complete = true; this._target.push(null) } done() },
  _begin() { this.headersSent = true },
  _deliverTo(target) { this._target = target; for (const chunk of this._early.splice(0)) target.push(chunk); if (this._over) { target.complete = true; target.push(null) } },
})

function ServerResponse(request) {
  OutgoingMessage.call(this)
  this.req = request
  this.statusCode = 200
  this.statusMessage = undefined
  this.shouldKeepAlive = true
}
inherits(ServerResponse, OutgoingMessage)
Object.assign(ServerResponse.prototype, {
  writeHead(status, message, headers) {
    if (this.headersSent) throw coded('ERR_HTTP_HEADERS_SENT', 'Cannot write headers after they are sent to the client')
    if (typeof message !== 'string') { headers = message; message = undefined }
    this.statusCode = Number(status)
    if (message !== undefined) this.statusMessage = message
    if (Array.isArray(headers)) for (let i = 0; i < headers.length; i += Array.isArray(headers[i]) ? 1 : 2) this.setHeader(...(Array.isArray(headers[i]) ? headers[i] : [headers[i], headers[i + 1]]))
    else for (const [name, value] of Object.entries(headers ?? {})) this.setHeader(name, value)
    this._begin()
    return this
  },
  _begin() {
    if (this.headersSent) return
    this.statusMessage ??= STATUS_CODES[this.statusCode] ?? 'unknown'
    if (this.sendDate && !this.hasHeader('date')) this.setHeader('Date', new Date().toUTCString())
    this.headersSent = true
    this._answer?.(this)
  },
  end(chunk, encoding, done) {
    // A body given whole has its length said, as Node says it
    if (!this.headersSent && !this.hasHeader('content-length') && !this.hasHeader('transfer-encoding') && this.statusCode !== 204 && this.statusCode !== 304) {
      const size = chunk === undefined || chunk === null || typeof chunk === 'function' ? 0 : typeof chunk === 'string' ? Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : undefined) : chunk.length
      this.setHeader('Content-Length', size)
    }
    return Writable.prototype.end.call(this, chunk, encoding, done)
  },
  writeContinue() {}, writeProcessing() {}, writeEarlyHints(_hints, done) { done?.() }, assignSocket(from) { this.socket = this.connection = from }, detachSocket() { this.socket = null },
})

function Server(options, handler) {
  if (!(this instanceof Server)) return new Server(options, handler)
  EventEmitter.call(this)
  if (typeof options === 'function') handler = options
  if (handler) this.on('request', handler)
  this.listening = false
  this.timeout = 0
  this.keepAliveTimeout = 5000
  this.headersTimeout = 60000
  this.requestTimeout = 300000
  this.maxHeadersCount = null
}
inherits(Server, EventEmitter)
Object.assign(Server.prototype, {
  listen(...args) {
    const done = args.find(a => typeof a === 'function'), first = args[0]
    const wanted = typeof first === 'object' && first !== null ? first.port : first
    const port = Number(wanted) > 0 ? Number(wanted) : nextPort++
    if (done) this.once('listening', done)
    if (servers.has(port)) {
      process.nextTick(() => this.emit('error', Object.assign(coded('EADDRINUSE', `listen EADDRINUSE: address already in use :::${port}`), { errno: -98, syscall: 'listen', address: '::', port })))
      return this
    }
    servers.set(port, this)
    this._port = port
    this.listening = true
    process.nextTick(() => this.emit('listening'))
    return this
  },
  address() { return this.listening ? { address: '127.0.0.1', family: 'IPv4', port: this._port } : null },
  close(done) {
    const error = this.listening ? undefined : coded('ERR_SERVER_NOT_RUNNING', 'Server is not running.')
    if (this.listening) servers.delete(this._port)
    this.listening = false
    process.nextTick(() => { done?.(error); if (!error) this.emit('close') })
    return this
  },
  setTimeout() { return this }, closeAllConnections() {}, closeIdleConnections() {}, getConnections(done) { process.nextTick(done, null, 0) }, ref() { return this }, unref() { return this },
  [Symbol.asyncDispose]() { return new Promise(resolve => this.close(resolve)) },
})

class Agent extends EventEmitter {
  constructor(options = {}) { super(); this.options = { ...options }; this.requests = {}; this.sockets = {}; this.freeSockets = {}; this.maxSockets = options.maxSockets ?? Infinity; this.maxFreeSockets = 256; this.keepAlive = !!options.keepAlive; this.protocol = 'http:' }
  getName({ host = 'localhost', port = '', localAddress = '' } = {}) { return `${host}:${port}:${localAddress}` }
  destroy() {}
}
const globalAgent = new Agent({ keepAlive: true })

const optionsOf = url => {
  const u = new URL(url)
  return { protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search }
}
function ClientRequest(target, options, done) {
  OutgoingMessage.call(this)
  if (typeof options === 'function') { done = options; options = undefined }
  const all = { ...(typeof target === 'string' || target instanceof URL ? optionsOf(String(target)) : target), ...options }
  if (done) this.once('response', done)
  this.method = String(all.method ?? 'GET').toUpperCase()
  this.path = all.path ?? '/'
  this.host = all.hostname ?? all.host?.split(':')[0] ?? 'localhost'
  this.protocol = all.protocol ?? 'http:'
  this.agent = all.agent ?? globalAgent
  this.aborted = this.reusedSocket = false
  this.socket = this.connection = socket()
  this._port = Number(all.port ?? all.defaultPort ?? 80)
  for (const [name, value] of Object.entries(all.headers ?? {})) if (value !== undefined) this.setHeader(name, value)
  if (!this.hasHeader('host')) this.setHeader('Host', this.host + (this._port === 80 ? '' : ':' + this._port))
  if (all.auth && !this.hasHeader('authorization')) this.setHeader('Authorization', 'Basic ' + Buffer.from(all.auth).toString('base64'))
  all.signal?.addEventListener('abort', () => this.destroy(Object.assign(coded('ABORT_ERR', 'The operation was aborted'), { name: 'AbortError' })), { once: true })
}
inherits(ClientRequest, OutgoingMessage)
Object.assign(ClientRequest.prototype, {
  _begin() {
    if (this.headersSent) return
    this.headersSent = true
    process.nextTick(() => { this.emit('socket', this.socket); if (!this.destroyed) this._send() })
  },
  _send() {
    if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(this.host)) return this.destroy(coded('HTTP_LOOPBACK_ONLY', 'HTTP_LOOPBACK_ONLY: external HTTP requires owner-approved curl/chronolog.http'))
    const server = servers.get(this._port)
    if (!server) return this.destroy(Object.assign(coded('ECONNREFUSED', `connect ECONNREFUSED 127.0.0.1:${this._port}`), { errno: -111, syscall: 'connect', address: '127.0.0.1', port: this._port }))
    const request = new IncomingMessage()
    Object.assign(request, { method: this.method, url: this.path })
    request._headers(this._sent.values())
    this._deliverTo(request)
    const response = new ServerResponse(request)
    response.assignSocket(request.socket)
    response._answer = () => {
      const answer = new IncomingMessage()
      Object.assign(answer, { statusCode: response.statusCode, statusMessage: response.statusMessage, req: this })
      answer._headers(response._sent.values())
      response._deliverTo(this.method === 'HEAD' ? { push() {} } : answer)
      if (this.method === 'HEAD') answer.push(null)
      this.res = answer
      process.nextTick(() => { if (!this.emit('response', answer)) answer.resume() })
    }
    server.emit('connection', request.socket)
    if (!server.emit('request', request, response)) response.end()
  },
  abort() { this.aborted = true; this.emit('abort'); this.destroy(coded('ECONNRESET', 'socket hang up')) },
  setNoDelay() {}, setSocketKeepAlive() {},
})
const http = {
  METHODS, STATUS_CODES, Agent, globalAgent, IncomingMessage, OutgoingMessage, ServerResponse, ClientRequest, Server, maxHeaderSize: 16384,
  validateHeaderName, validateHeaderValue, setMaxIdleHTTPParsers() {}, setGlobalProxyFromEnv() {},
  createServer: (options, handler) => new Server(options, handler),
  request: (target, options, done) => new ClientRequest(target, options, done),
  get(target, options, done) { const request = new ClientRequest(target, options, done); request.end(); return request },
}

// ----- fetch -----
class Headers {
  #map = new Map()
  constructor(init) {
    if (!init) return
    for (const [name, value] of typeof init[Symbol.iterator] === 'function' ? init : Object.entries(init)) this.append(name, value)
  }
  append(name, value) { validateHeaderName(String(name)); const key = String(name).toLowerCase(), old = this.#map.get(key); this.#map.set(key, [...old ?? [], String(value).trim()]) }
  set(name, value) { validateHeaderName(String(name)); this.#map.set(String(name).toLowerCase(), [String(value).trim()]) }
  get(name) { return this.#map.get(String(name).toLowerCase())?.join(', ') ?? null }
  has(name) { return this.#map.has(String(name).toLowerCase()) }
  delete(name) { this.#map.delete(String(name).toLowerCase()) }
  getSetCookie() { return this.#map.get('set-cookie') ?? [] }
  forEach(fn, self) { for (const [name, value] of this) fn.call(self, value, name, this) }
  *entries() { for (const key of [...this.#map.keys()].sort()) { if (key === 'set-cookie') for (const v of this.#map.get(key)) yield [key, v]; else yield [key, this.get(key)] } }
  *keys() { for (const [name] of this) yield name }
  *values() { for (const [, value] of this) yield value }
  [Symbol.iterator]() { return this.entries() }
}
class FormData {
  #list = []
  append(name, value, file) { this.#list.push([String(name), this.#of(value, file)]) }
  set(name, value, file) { this.delete(name); this.append(name, value, file) }
  #of(value, file) { const { Blob, File } = load('buffer'); return value instanceof Blob ? value instanceof File && file === undefined ? value : new File([value], file ?? 'blob', { type: value.type }) : String(value) }
  get(name) { return this.#list.find(([n]) => n === name)?.[1] ?? null }
  getAll(name) { return this.#list.filter(([n]) => n === name).map(([, v]) => v) }
  has(name) { return this.#list.some(([n]) => n === name) }
  delete(name) { this.#list = this.#list.filter(([n]) => n !== name) }
  forEach(fn, self) { for (const [name, value] of this.#list) fn.call(self, value, name, this) }
  *entries() { yield* this.#list }
  *keys() { for (const [name] of this.#list) yield name }
  *values() { for (const [, value] of this.#list) yield value }
  [Symbol.iterator]() { return this.entries() }
}
/** [the bytes of a body or a promise of them, its content type] */
function bodyOf(body) {
  const { Blob } = load('buffer')
  if (body === null || body === undefined) return [null, null]
  if (typeof body === 'string') return [Buffer.from(body), 'text/plain;charset=UTF-8']
  if (body instanceof load('url').URLSearchParams) return [Buffer.from(String(body)), 'application/x-www-form-urlencoded;charset=UTF-8']
  if (body instanceof Blob) return [body.arrayBuffer().then(b => Buffer.from(b)), body.type || null]
  if (body instanceof ArrayBuffer) return [Buffer.from(body), null]
  if (ArrayBuffer.isView(body)) return [Buffer.from(body.buffer, body.byteOffset, body.byteLength), null]
  if (body instanceof FormData) {
    const mark = '----formdata-node-' + load('crypto').randomUUID().replaceAll('-', '')
    const parts = [...body].map(async ([name, value]) => Buffer.concat([
      Buffer.from(`--${mark}\r\nContent-Disposition: form-data; name="${name}"${typeof value === 'string' ? '' : `; filename="${value.name}"\r\nContent-Type: ${value.type || 'application/octet-stream'}`}\r\n\r\n`),
      typeof value === 'string' ? Buffer.from(value) : Buffer.from(await value.arrayBuffer()), Buffer.from('\r\n')]))
    return [Promise.all(parts).then(all => Buffer.concat([...all, Buffer.from(`--${mark}--\r\n`)])), 'multipart/form-data; boundary=' + mark]
  }
  if (typeof body[Symbol.asyncIterator] === 'function') return [load('stream').consumers.buffer(body), null]
  return [Buffer.from(String(body)), 'text/plain;charset=UTF-8']
}
class Body {
  constructor(body, headers) {
    const [bytes, type] = bodyOf(body)
    this.headers = new Headers(headers)
    if (type && !this.headers.has('content-type')) this.headers.set('content-type', type)
    Object.defineProperty(this, '_bytes', { value: bytes, writable: true, configurable: true })
    Object.defineProperty(this, '_used', { value: false, writable: true, configurable: true })
  }
  get bodyUsed() { return this._used }
  get body() {
    if (this._bytes === null) return null
    if (!this._stream) Object.defineProperty(this, '_stream', { value: load('webstreams').ReadableStream.from((async function* (body) { body._used = true; const bytes = await body._bytes; if (bytes.length) yield new Uint8Array(bytes) })(this)) })
    return this._stream
  }
  async _take() { if (this._used) throw new TypeError('Body is unusable: Body has already been read'); if (this._bytes === null) return Buffer.alloc(0); this._used = true; return this._bytes }
  async text() { return (await this._take()).toString() }
  async json() { return JSON.parse(await this.text()) }
  async bytes() { return Uint8Array.from(await this._take()) }
  async arrayBuffer() { return (await this.bytes()).buffer }
  async blob() { return new (load('buffer').Blob)([await this.bytes()], { type: this.headers.get('content-type') ?? '' }) }
  async formData() { const out = new FormData(); for (const [name, value] of new (load('url').URLSearchParams)(await this.text())) out.append(name, value); return out }
}
class Request extends Body {
  constructor(input, init = {}) {
    const from = input instanceof Request ? input : null
    super(init.body ?? from?._bytes, init.headers ?? from?.headers)
    this.url = from ? from.url : new URL(String(input)).href
    this.method = String(init.method ?? from?.method ?? 'GET').toUpperCase()
    this.signal = init.signal ?? from?.signal ?? new (load('abort').AbortController)().signal
    this.redirect = init.redirect ?? from?.redirect ?? 'follow'
  }
  clone() { return new Request(this) }
}
class Response extends Body {
  constructor(body, init = {}) { super(body, init.headers); this.status = init.status ?? 200; this.statusText = init.statusText ?? ''; this.url = init.url ?? ''; this.redirected = false; this.type = 'default' }
  get ok() { return this.status >= 200 && this.status < 300 }
  clone() { return new Response(this._bytes, this) }
  static json(data, init = {}) { const headers = new Headers(init.headers); if (!headers.has('content-type')) headers.set('content-type', 'application/json'); return new Response(JSON.stringify(data), { ...init, headers }) }
  static error() { const out = new Response(null); out.status = 0; out.type = 'error'; return out }
  static redirect(url, status = 302) { return new Response(null, { status, headers: { location: String(url) } }) }
}
async function fetch(input, init) {
  let request = new Request(input, init)
  for (let hops = 0; ; hops++) {
    request.signal.throwIfAborted?.()
    if (request.url.startsWith('data:')) {
      const [, type, base64, data] = /^data:([^,]*?)(;base64)?,(.*)$/s.exec(request.url)
      return new Response(base64 ? Buffer.from(data, 'base64') : Buffer.from(decodeURIComponent(data)), { headers: { 'content-type': type || 'text/plain;charset=US-ASCII' }, url: request.url })
    }
    const bytes = await request._bytes
    const answer = await new Promise((resolve, reject) => {
      const headers = Object.fromEntries(request.headers)
      if (bytes) headers['content-length'] = bytes.length
      const sent = http.request(request.url, { method: request.method, headers, signal: request.signal }, resolve)
      sent.on('error', cause => reject(cause.name === 'AbortError' ? request.signal.reason ?? cause : Object.assign(new TypeError(cause.code === 'HTTP_LOOPBACK_ONLY' ? cause.message : 'fetch failed'), { cause })))
      sent.end(bytes ?? undefined)
    })
    const body = await load('stream').consumers.buffer(answer)
    const headers = new Headers()
    for (let i = 0; i < answer.rawHeaders.length; i += 2) headers.append(answer.rawHeaders[i], answer.rawHeaders[i + 1])
    if ([301, 302, 303, 307, 308].includes(answer.statusCode) && headers.has('location') && request.redirect !== 'manual') {
      if (request.redirect === 'error' || hops >= 20) throw new TypeError('fetch failed')
      const get = answer.statusCode === 303 || answer.statusCode < 303 && request.method === 'POST'
      request = new Request(new URL(headers.get('location'), request.url).href, { method: get ? 'GET' : request.method, headers: request.headers, body: get ? null : bytes, signal: request.signal })
      continue
    }
    const out = new Response([204, 304].includes(answer.statusCode) ? null : body, { status: answer.statusCode, statusText: answer.statusMessage, headers, url: request.url })
    out.redirected = hops > 0
    return out
  }
}
Object.assign(exports, { http, https: { ...http, globalAgent: Object.assign(new Agent({ keepAlive: true }), { protocol: 'https:' }) }, fetch, Headers, FormData, Request, Response })
