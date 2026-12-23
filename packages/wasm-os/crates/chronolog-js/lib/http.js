// SPDX-License-Identifier: MIT
// node:http and fetch as a loopback inside this process: a guest has no sockets. Requests elsewhere
// go through curl or chronolog.http, with the owner's approval.
const { Buffer } = load('buffer')
const { URL } = load('url')
const servers = new Map()
let nextPort = 30000
const text = chunk => typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)

function dispatch(options, bodyText) {
  const host = options.hostname || options.host?.split(':')[0] || '127.0.0.1'
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) throw new Error('HTTP_LOOPBACK_ONLY: external HTTP requires owner-approved curl/chronolog.http')
  const port = Number(options.port || 80)
  const handler = servers.get(port)
  if (!handler) throw Object.assign(new Error('ECONNREFUSED: no loopback server listening on port ' + port), { code: 'ECONNREFUSED' })
  const listeners = {}
  const request = {
    method: (options.method || 'GET').toUpperCase(),
    url: options.path || '/',
    headers: Object.fromEntries(Object.entries(options.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)])),
    on(event, fn) { (listeners[event] ||= []).push(fn); return this },
    setEncoding() { return this },
    [Symbol.asyncIterator]() { let sent = !bodyText; return { next: async () => sent ? { done: true } : (sent = true, { value: Buffer.from(bodyText), done: false }), [Symbol.asyncIterator]() { return this } } },
  }
  const headers = {}, chunks = []
  let status = 200, ended = false, resolve
  const done = new Promise(r => { resolve = r })
  const response = {
    get statusCode() { return status },
    set statusCode(v) { status = Number(v) },
    setHeader(k, v) { headers[String(k).toLowerCase()] = String(v); return this },
    getHeader(k) { return headers[String(k).toLowerCase()] },
    writeHead(code, extra) { status = Number(code); for (const [k, v] of Object.entries(extra ?? {})) this.setHeader(k, v); return this },
    write(chunk) { if (chunk != null) chunks.push(text(chunk)); return true },
    end(chunk) { this.write(chunk); if (!ended) { ended = true; resolve({ status, headers, body: chunks.join('') }) } return this },
  }
  handler(request, response)
  if (bodyText) for (const fn of listeners.data || []) fn(Buffer.from(bodyText))
  for (const fn of listeners.end || []) fn()
  return done
}
const optionsOf = url => {
  const u = new URL(url)
  return { protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search }
}
const http = {
  createServer(handler) {
    let port = null
    const listeners = {}
    return {
      listen(wanted = 0, host, callback) {
        const done = [wanted, host, callback].find(f => typeof f === 'function')
        port = typeof wanted === 'number' && wanted > 0 ? wanted : nextPort++
        servers.set(port, handler ?? listeners.request)
        if (done) process.nextTick(done)
        process.nextTick(() => listeners.listening?.())
        return this
      },
      on(event, fn) { listeners[event] = fn; return this },
      once(event, fn) { return this.on(event, fn) },
      address() { return port === null ? null : { address: '127.0.0.1', family: 'IPv4', port } },
      close(callback) { if (port !== null) servers.delete(port); port = null; if (callback) process.nextTick(callback); return this },
    }
  },
  request(target, options, callback) {
    let all = typeof target === 'string' || target instanceof URL ? optionsOf(String(target)) : { ...target }
    const done = typeof options === 'function' ? options : callback
    if (typeof options === 'object') all = { ...all, ...options }
    let body = ''
    const failed = []
    return {
      write(chunk) { body += text(chunk); return true },
      on(event, fn) { if (event === 'error') failed.push(fn); return this },
      end(chunk) {
        if (chunk !== undefined) body += text(chunk)
        Promise.resolve().then(() => dispatch(all, body)).then(result => {
          done?.({
            statusCode: result.status, headers: result.headers, setEncoding() {}, resume() { return this },
            on(event, fn) {
              if (event === 'data' && result.body.length) fn(Buffer.from(result.body))
              if (event === 'end') fn()
              return this
            },
          })
        }, error => { for (const fn of failed) fn(error) })
        return this
      },
    }
  },
  get(target, options, callback) { const r = http.request(target, options, callback); r.end(); return r },
}
async function fetch(url, init = {}) {
  const r = await dispatch({ ...optionsOf(String(url)), method: init.method || 'GET', headers: init.headers || {} }, init.body ? String(init.body) : '')
  return {
    ok: r.status >= 200 && r.status < 300, status: r.status, url: String(url),
    headers: { get: k => r.headers[String(k).toLowerCase()] ?? null },
    text: async () => r.body, json: async () => JSON.parse(r.body), arrayBuffer: async () => Buffer.from(r.body).buffer,
  }
}
exports.http = http
exports.fetch = fetch
