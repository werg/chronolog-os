'use strict';

// Connections to other hosts. A program here has no network of its own: the device of the person who runs it
// makes its HTTPS requests, once that person allowed the site, and what comes back arrives through /dev/http
// (docs/PROC_HTTP.md in Chronolog). So a socket to an outside host ends in this process: at an HTTP/1.1 server of
// Node's own, whose every request becomes one exchange. TLS is the device's, and a client's TLS socket is
// the plain one with the answers a verified connection gives. All HTTP clients work on that unchanged.

const {
  ArrayIsArray, ArrayPrototypeIncludes, ArrayPrototypePush, Date, JSONParse, JSONStringify, MathMin, Number, ObjectSetPrototypeOf,
  RegExpPrototypeExec, SafeMap, SafeSet, String, StringPrototypeEndsWith, StringPrototypeStartsWith, StringPrototypeToLowerCase,
} = primordials;
const { Buffer } = require('buffer');

const lazy = (load) => { let value; return () => value ??= load(); };
const net = lazy(() => require('net')), fs = lazy(() => require('fs')), os = lazy(() => require('os'));

const LOCAL = new SafeSet(['', 'localhost', '::1', '::', '0.0.0.0', '[::1]']);
function isOutside(host) {
  if (typeof host !== 'string') return false;
  const name = StringPrototypeToLowerCase(host);
  return !LOCAL.has(name) && !StringPrototypeEndsWith(name, '.localhost') && !StringPrototypeStartsWith(name, '127.') &&
    !StringPrototypeStartsWith(name, '::ffff:127.') && name !== StringPrototypeToLowerCase(os().hostname());
}

// ---- The inner end ----

const gates = new SafeMap();     // 'host:port' -> { port, waiting }
const clients = new SafeMap();   // the port of a client's end -> that socket: what went wrong is told there in words
const kGate = Symbol('kGate');

// Headers that belong to a connection, not to the request; the device sets its own
const HOP = new SafeSet(['host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'expect', 'content-length']);
const REASONS = {
  __proto__: null,
  denied: ['EACCES', 'was not allowed by the person who runs this program'],
  offline: ['ENETUNREACH', 'cannot be made here: this run is made again elsewhere, and has no network'],
  blocked: ['EACCES', 'goes to an address that programs here may not reach'],
  network: ['ECONNREFUSED', 'was not answered'],
  timeout: ['ETIMEDOUT', 'got no answer in time'],
  too_large: ['EMSGSIZE', 'was larger than a request of a program may be'],
  uncertain: ['ECONNRESET', 'was sent, and the device that sent it went away before the answer came'],
  invalid: ['EINVAL', 'is none that can be made from here'],
};

function failed(error, url, detail) {
  const { 0: code, 1: text } = REASONS[error] ?? ['ECONNRESET', 'failed on the way'];
  const e = new Error(`${url} ${text}${detail ? ` (${detail})` : ''}`);
  e.code = code; e.errno = os().constants.errno[code] === undefined ? undefined : -os().constants.errno[code]; e.syscall = 'connect';
  return e;
}

const exchange = {
  __proto__: null,
  // One exchange: a socket that takes the request and gives the answer
  open() { return new (net().Socket)({ fd: fs().openSync('/dev/http', 'r+'), allowHalfOpen: true }); },
};

function answer(req, res) {
  const { host, port } = req.socket[kGate], secure = port === 443 || clients.get(req.socket.remotePort)?.encrypted === true;
  const url = `${secure ? 'https' : 'http'}://${host}${port === (secure ? 443 : 80) ? '' : `:${port}`}${req.url}`;
  const headers = [], raw = req.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) if (!HOP.has(StringPrototypeToLowerCase(raw[i]))) ArrayPrototypePush(headers, [raw[i], raw[i + 1]]);
  const body = [];
  let size = 0, out;
  // The program sees this error itself, in place of a connection that just broke off
  const fail = (error, detail) => {
    const client = clients.get(req.socket.remotePort);
    out?.destroy();
    if (client && !client.destroyed) client.destroy(failed(error, `${req.method} ${url}`, detail));
    req.socket.destroy();
  };
  res.on('close', () => { if (!res.writableFinished) out?.destroy(); });
  req.on('data', (chunk) => { ArrayPrototypePush(body, chunk); size += chunk.length; });
  req.on('end', () => {
    try { out = exchange.open(); } catch (error) { return fail('offline', error.code); }
    out.unref();
    let line = [], head = false;
    out.on('error', () => { if (head) { res.destroy(); req.socket.destroy(); } else fail('uncertain'); });
    out.on('end', () => { if (head) res.end(); else fail('uncertain'); out.destroy(); });
    out.on('data', (chunk) => {
      if (!head) {
        const at = chunk.indexOf(10);
        ArrayPrototypePush(line, at < 0 ? chunk : chunk.subarray(0, at));
        if (at < 0) return;
        const told = JSONParse(Buffer.concat(line).toString()); line = null;
        if (told.error) return fail(told.error, told.detail);
        head = true;
        const given = [];
        for (let i = 0; i < told.headers.length; i++) {
          const { 0: name, 1: value } = told.headers[i];
          if (!HOP.has(StringPrototypeToLowerCase(name)) || StringPrototypeToLowerCase(name) === 'content-length') ArrayPrototypePush(given, name, value);
        }
        res.sendDate = false;
        res.writeHead(told.status, told.statusText ?? undefined, given);
        res.flushHeaders();
        chunk = chunk.subarray(at + 1);
        if (chunk.length === 0) return;
      }
      if (!res.write(chunk)) { out.pause(); res.once('drain', () => out.resume()); }
    });
    out.write(JSONStringify({ method: req.method, url, headers, length: size }) + '\n');
    for (let i = 0; i < body.length; i++) out.write(body[i]);
  });
}

const server = lazy(() => {
  // No timer of its own: each would be a step of the program for nothing
  const made = require('http').createServer({ keepAliveTimeout: 0, headersTimeout: 0, requestTimeout: 0, connectionsCheckingInterval: 0x7fffffff, maxHeaderSize: 1 << 18 }, answer);
  made.on('checkContinue', (req, res) => { res.writeContinue(); answer(req, res); });
  made.on('upgrade', (req, socket) => socket.end('HTTP/1.1 501 Not Implemented\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'));
  made.on('clientError', (error, socket) => {
    const client = clients.get(socket.remotePort), { host, port } = socket[kGate];
    if (client && !client.destroyed) client.destroy(failed('invalid', `${host}:${port}`, 'only HTTP reaches other hosts'));
    socket.destroy();
  });
  return made;
});

/** The port here that stands for `host:port` there. */
function gate(host, port, ready) {
  const key = `${host}:${port}`;
  let at = gates.get(key);
  if (at?.port) return ready(at.port);
  if (at) return void ArrayPrototypePush(at.waiting, ready);
  gates.set(key, at = { __proto__: null, port: 0, waiting: [ready] });
  const door = net().createServer((socket) => {
    socket[kGate] = { __proto__: null, host, port };
    socket.unref();
    server().emit('connection', socket);
  });
  door.listen(0, '127.0.0.1', () => {
    at.port = door.address().port;
    for (let i = 0; i < at.waiting.length; i++) at.waiting[i](at.port);
    at.waiting = null;
  });
  door.unref();
}

// ---- The program's end ----

/** For net.js: `go` connects `socket` to the address it is given. */
function connect(socket, options, go) {
  socket.connecting = true;
  gate(StringPrototypeToLowerCase(options.host), Number(options.port), (port) => {
    if (socket.destroyed) return;
    socket[kGate] = { __proto__: null, host: options.host, port: Number(options.port) };
    socket.prependOnceListener('connect', () => {
      const mine = socket.localPort;
      clients.set(mine, socket);
      socket.once('close', () => clients.delete(mine));
    });
    go({ ...options, host: '127.0.0.1', port, lookup: undefined, family: 4, localAddress: undefined, localPort: undefined, autoSelectFamily: false });
  });
}

const OutsideTLSSocket = lazy(() => {
  const { TLSSocket } = require('tls');
  class OutsideTLSSocket extends TLSSocket {
    getPeerCertificate() {
      const host = this.servername || this[kGate]?.host, year = 365 * 86400e3;
      return { subject: { CN: host }, issuer: { CN: 'verified by the device' }, subjectaltname: `DNS:${host}`, valid_from: new Date(0).toUTCString(), valid_to: new Date(Date.now() + year).toUTCString() };
    }
    getPeerX509Certificate() { return undefined; }
    getCertificate() { return {}; }
    getCipher() { return { name: 'TLS_AES_128_GCM_SHA256', standardName: 'TLS_AES_128_GCM_SHA256', version: 'TLSv1.3' }; }
    getProtocol() { return 'TLSv1.3'; }
    getEphemeralKeyInfo() { return {}; }
    getFinished() {} getPeerFinished() {} getSession() {} getTLSTicket() {}
    getSharedSigalgs() { return []; }
    isSessionReused() { return false; }
    setSession() {} setKeyCert() {} enableTrace() {} disableRenegotiation() {}
    setServername(name) { this.servername = name; }
    setMaxSendFragment() { return true; }
    renegotiate(options, done) { if (done) process.nextTick(done, null); return true; }
    exportKeyingMaterial(length) { return Buffer.alloc(MathMin(length, 1 << 16)); }
  }
  return OutsideTLSSocket;
});

/** For tls.connect: the socket if it goes to an outside host, else undefined. */
function secure(options, done) {
  const given = options.socket;
  if (given ? !given[kGate] && !given[kOutside] : options.path || !isOutside(options.host)) return undefined;
  const socket = given ?? new (net().Socket)({ allowHalfOpen: options.allowHalfOpen, highWaterMark: options.highWaterMark, onread: options.onread, signal: options.signal });
  ObjectSetPrototypeOf(socket, OutsideTLSSocket().prototype);
  const offered = options.ALPNProtocols;
  socket.encrypted = true;
  socket.servername = options.servername || options.host;
  socket.authorizationError = null;
  socket.alpnProtocol = ArrayIsArray(offered) && ArrayPrototypeIncludes(offered, 'http/1.1') ? 'http/1.1' : false;
  if (done) socket.once('secureConnect', done);
  const up = () => { socket.authorized = true; socket.secureConnecting = false; socket.emit('secure'); socket.emit('secureConnect'); };
  socket.secureConnecting = true;
  if (given && !given.connecting) process.nextTick(up); else socket.once('connect', up);
  if (!given) {
    if (options.timeout) socket.setTimeout(options.timeout);
    socket.connect(options);
  }
  return socket;
}
const kOutside = Symbol('kOutside');

module.exports = { isOutside, connect, secure, exchange, kOutside };
