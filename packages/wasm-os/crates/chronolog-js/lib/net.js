// SPDX-License-Identifier: MIT
// node:net, tls, dns, dgram, http2, inspector and the like: a guest has no sockets. What needs none
// works (addresses, names of this machine, classes to extend); a connection fails as one that is refused.
const { EventEmitter } = load('events')
const { Duplex } = load('stream')
const coded = (code, message, more) => Object.assign(new Error(message), { code, ...more })
const V4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?!$)|$)){4}$/
function isIPv6(text) {
  const [address, zone, more] = String(text).split('%')
  if (more !== undefined || zone === '') return false
  const halves = address.split('::')
  if (halves.length > 2) return false
  let count = 0
  const sides = halves.map(half => half === '' ? [] : half.split(':'))
  for (const [i, side] of sides.entries()) {
    for (const [j, part] of side.entries()) {
      if (part.includes('.') && i === sides.length - 1 && j === side.length - 1 && V4.test(part)) count += 2
      else if (/^[\da-f]{1,4}$/i.test(part)) count++
      else return false
    }
  }
  return halves.length === 2 ? count < 8 : count === 8
}
const isIPv4 = text => V4.test(String(text))
const isIP = text => isIPv4(text) ? 4 : isIPv6(text) ? 6 : 0

const refused = (syscall, address, port) => coded('ECONNREFUSED', `${syscall} ECONNREFUSED ${address}${port === undefined ? '' : ':' + port}: this sandbox has no sockets`, { errno: -111, syscall, address, port })
class Socket extends Duplex {
  constructor(options) { super({ ...options, read() {}, write(_chunk, _encoding, done) { done(refused('write', '127.0.0.1')) } }); this.connecting = false; this.readyState = 'closed' }
  connect(...args) {
    const at = typeof args[0] === 'object' && args[0] !== null ? args[0] : typeof args[0] === 'number' || /^\d+$/.test(args[0]) ? { port: Number(args[0]), host: typeof args[1] === 'string' ? args[1] : undefined } : { path: args[0] }
    this.connecting = true
    process.nextTick(() => { this.connecting = false; this.destroy(at.path ? refused('connect', at.path) : refused('connect', at.host ?? '127.0.0.1', at.port)) })
    return this
  }
  setTimeout(_ms, done) { if (done) this.once('timeout', done); return this }
  setNoDelay() { return this }
  setKeepAlive() { return this }
  address() { return {} }
  ref() { return this }
  unref() { return this }
}
class Server extends EventEmitter {
  constructor(options, listener) { super(); const fn = typeof options === 'function' ? options : listener; if (fn) this.on('connection', fn); this.listening = false }
  listen(...args) { process.nextTick(() => this.emit('error', coded('EACCES', `listen EACCES: this sandbox has no sockets${typeof args[0] === 'number' ? ' (port ' + args[0] + ')' : ''}`, { errno: -13, syscall: 'listen' }))); return this }
  address() { return null }
  close(done) { process.nextTick(() => { done?.(coded('ERR_SERVER_NOT_RUNNING', 'Server is not running.')); this.emit('close') }); return this }
  getConnections(done) { process.nextTick(done, null, 0) }
  ref() { return this }
  unref() { return this }
}
const connect = (...args) => { const done = args.find(a => typeof a === 'function'), socket = new Socket(); if (done) socket.once('connect', done); return socket.connect(...args) }
class BlockList { addAddress() {} addRange() {} addSubnet() {} check() { return false } get rules() { return [] } }
const net = { Socket, Stream: Socket, Server, connect, createConnection: connect, createServer: (options, fn) => new Server(options, fn), isIP, isIPv4, isIPv6, BlockList,
  SocketAddress: class { constructor({ address = '127.0.0.1', port = 0, family = 'ipv4' } = {}) { Object.assign(this, { address, port, family, flowlabel: 0 }) } },
  getDefaultAutoSelectFamily: () => true, setDefaultAutoSelectFamily() {}, getDefaultAutoSelectFamilyAttemptTimeout: () => 250, setDefaultAutoSelectFamilyAttemptTimeout() {} }

const tls = { TLSSocket: class TLSSocket extends Socket {}, Server: class extends Server {}, connect, createServer: net.createServer, createSecureContext: () => ({}), checkServerIdentity: () => undefined,
  getCiphers: () => [], rootCertificates: [], getCACertificates: () => [], DEFAULT_ECDH_CURVE: 'auto', DEFAULT_MIN_VERSION: 'TLSv1.2', DEFAULT_MAX_VERSION: 'TLSv1.3', DEFAULT_CIPHERS: '' }

const LOCAL = { localhost: '127.0.0.1', [load('os').hostname()]: '127.0.0.1' }
const unknownHost = (syscall, name) => coded('ENOTFOUND', `${syscall} ENOTFOUND ${name}`, { errno: -3008, syscall, hostname: name })
function find(name, options = {}) {
  const family = typeof options === 'number' ? options : options?.family ?? 0
  const address = isIP(name) ? name : LOCAL[name]
  if (!address) throw unknownHost('getaddrinfo', name)
  const entry = { address, family: isIP(address) }
  if ((family === 6 || family === 'IPv6') && entry.family === 4 && !isIP(name)) Object.assign(entry, { address: '::1', family: 6 })
  return options?.all ? [entry] : entry
}
const queries = ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTlsa', 'resolveTxt', 'reverse', 'lookupService']
const dns = { ADDRCONFIG: 32, V4MAPPED: 8, ALL: 16, NODATA: 'ENODATA', NOTFOUND: 'ENOTFOUND', getServers: () => [], setServers() {}, getDefaultResultOrder: () => 'verbatim', setDefaultResultOrder() {},
  lookup(name, options, done) {
    if (typeof options === 'function') { done = options; options = {} }
    let found, error = null
    try { found = find(name, options) } catch (thrown) { error = thrown }
    process.nextTick(() => error ? done(error) : options?.all ? done(null, found) : done(null, found.address, found.family))
  } }
const dnsPromises = { lookup: async (name, options) => find(name, options), getServers: () => [], setServers() {}, getDefaultResultOrder: () => 'verbatim', setDefaultResultOrder() {} }
for (const name of queries) {
  const syscall = 'query' + name.replace(/^resolve/, '').replace(/^./, c => c.toUpperCase())
  dns[name] = (host, ...rest) => { process.nextTick(rest.at(-1), unknownHost(syscall, host)) }
  dnsPromises[name] = async host => { throw unknownHost(syscall, host) }
}
class Resolver { constructor() { Object.assign(this, dns) } cancel() {} }
dns.Resolver = Resolver
dnsPromises.Resolver = class { constructor() { Object.assign(this, dnsPromises) } cancel() {} }
dns.promises = dnsPromises

class DatagramSocket extends EventEmitter {
  bind(...args) { process.nextTick(() => this.emit('error', refused('bind', '0.0.0.0', typeof args[0] === 'number' ? args[0] : 0))); return this }
  send(...args) { const done = args.at(-1), error = refused('send', '127.0.0.1'); process.nextTick(() => typeof done === 'function' ? done(error) : this.emit('error', error)) }
  close(done) { process.nextTick(() => { done?.(); this.emit('close') }); return this }
  address() { throw coded('EBADF', 'getsockname EBADF') }
  ref() { return this }
  unref() { return this }
}
const dgram = { Socket: DatagramSocket, createSocket: () => new DatagramSocket() }

const absent = what => () => { throw coded('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', `This sandbox has no ${what}`) }
const http2 = { constants: { HTTP2_HEADER_STATUS: ':status', HTTP2_HEADER_METHOD: ':method', HTTP2_HEADER_AUTHORITY: ':authority', HTTP2_HEADER_SCHEME: ':scheme', HTTP2_HEADER_PATH: ':path',
  HTTP2_HEADER_CONTENT_TYPE: 'content-type', HTTP2_HEADER_CONTENT_LENGTH: 'content-length', NGHTTP2_CANCEL: 8, NGHTTP2_NO_ERROR: 0, NGHTTP2_REFUSED_STREAM: 7 },
  connect: absent('sockets'), createServer: absent('sockets'), createSecureServer: absent('sockets'), sensitiveHeaders: Symbol('nodejs.http2.sensitiveHeaders'),
  Http2ServerRequest: class Http2ServerRequest {}, Http2ServerResponse: class Http2ServerResponse {}, getDefaultSettings: () => ({}) }
class Session extends EventEmitter { connect() {} connectToMainThread() {} disconnect() {} post(_method, params, done) { done = typeof params === 'function' ? params : done; const error = coded('ERR_INSPECTOR_NOT_AVAILABLE', 'Inspector is not available'); if (done) process.nextTick(done, error); else throw error } }
const inspector = { Session, url: () => undefined, open: absent('inspector'), close() {}, waitForDebugger: absent('inspector'), console: globalThis.console }
class SessionPromises extends Session { post(method, params) { return new Promise((resolve, reject) => super.post(method, params, (error, value) => error ? reject(error) : resolve(value))) } }
const cluster = Object.assign(new EventEmitter(), { isPrimary: true, isMaster: true, isWorker: false, workers: {}, settings: {}, SCHED_NONE: 1, SCHED_RR: 2, schedulingPolicy: 2,
  setupPrimary() {}, setupMaster() {}, fork: absent('second process beside this one'), disconnect(done) { if (done) process.nextTick(done) } })
Object.assign(exports, { net, tls, dns, dnsPromises, dgram, http2, inspector, inspectorPromises: { ...inspector, Session: SessionPromises }, cluster,
  trace_events: { createTracing: ({ categories = [] } = {}) => ({ categories: categories.join(','), enabled: false, enable() {}, disable() {} }), getEnabledCategories: () => undefined },
  wasi: { WASI: class WASI { constructor() { absent('WASI host in node')() } } },
  repl: { start: absent('Node REPL (run `node -i`)'), REPLServer: class REPLServer {}, REPL_MODE_SLOPPY: Symbol('repl-sloppy'), REPL_MODE_STRICT: Symbol('repl-strict'), builtinModules: [], Recoverable: class Recoverable extends SyntaxError {} } })
