//! Services: a machine's TCP port, offered to the log's members by name and reached from any device
//! of the log, its machines included.
//!
//! - The listing is on the log (the `services` topic): `offer { name, port, description? }` names
//!   the device that serves it (the signer), `withdraw { name }` ends it; a name is its device's
//!   until withdrawn. Every member sees what is offered (`listServices`).
//! - Connections are not: their bytes travel as the log's live signals (relayed by the log
//!   service, sealed under the log's key group on a private log, never stored), addressed to the
//!   one device at the other end. Each connection numbers its chunks; a missing one resets the
//!   connection, as TCP would on a broken path. A receiver acknowledges what it delivered, and a
//!   sender keeps at most `WINDOW_CHUNKS` unacknowledged, so one busy stream never floods the relay.
//! - `offerService` serves a guest port of a live machine (`TendrilMachine.connectGuestPort`), or
//!   any loopback port (`connect`). `connectService` opens a loopback port on this device that
//!   reaches the service; `openServiceStream` is one connection (a guest's `chronolog connect`
//!   uses it through its machine's host).
//!
//! Only the log's readers can signal at all; the serving device may refuse anyone else (`allow`).

import net from 'node:net'
import { utf8 } from '../../os-runtime/src/bytes.mjs'

export const SERVICES_TOPIC = 'services'
export const SERVICES_FORMAT = 'chronolog-services/v1'
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u
export const CHUNK_BYTES = 12 * 1024
export const WINDOW_CHUNKS = 16
const OPEN_TIMEOUT_MS = 30_000

/** The signal topic a service's connections travel on. */
export const serviceSignalTopic = name => {
  if (!NAME_RE.test(String(name))) throw new Error(`SERVICE_NAME_INVALID:${name}`)
  return `svc/${name}`
}

export const SERVICES_SOURCE = `const FORMAT = ${JSON.stringify(SERVICES_FORMAT)};
const NAME_RE = ${NAME_RE};
const fail = (code, detail) => ({ ok: false, code: 'services:' + code, detail: String(detail || code) });
const empty = () => ({ format: FORMAT, services: {} });
export default {
  reduce(state, tx) {
    const s = state && state.format === FORMAT ? { format: FORMAT, services: { ...state.services } } : empty();
    const input = tx.payload || {};
    const name = String(input.name || '');
    if (!NAME_RE.test(name)) return fail('invalid_name', name);
    const held = s.services[name];
    if (held && held.device !== tx.author) return fail('taken', name + ' is served by another device');
    if (tx.intent === 'offer') {
      if (!Number.isSafeInteger(input.port) || input.port < 1 || input.port > 65535) return fail('invalid_port', input.port);
      const description = typeof input.description === 'string' ? input.description.slice(0, 200) : '';
      s.services[name] = { name, device: tx.author, account: typeof tx.account === 'string' ? tx.account : null, port: input.port, description, sinceMs: tx.authorTimestampMs };
      return { ok: true, state: s };
    }
    if (tx.intent === 'withdraw') {
      delete s.services[name];
      return { ok: true, state: s };
    }
    return fail('unknown_command', tx.intent);
  },
  query(state, input) {
    const s = state && state.format === FORMAT ? state : empty();
    if (input && input.query === 'get') return s.services[String((input.arguments || {}).name)] || null;
    return Object.values(s.services).sort((a, b) => (a.name < b.name ? -1 : 1));
  },
};`

/** Bind the `services` topic unless it is bound already. */
export async function ensureServices(app, { domain = 'os' } = {}) {
  const bound = async () => {
    try {
      await app.query(SERVICES_TOPIC, { query: 'list' })
      return true
    } catch (e) {
      if (!String(e?.message ?? e).includes('UNKNOWN_TOPIC')) throw e
      return false
    }
  }
  if (await bound()) return
  await app.sync()
  if (await bound()) return
  const module = `cas:sha256-${await app.cas.put(utf8(SERVICES_SOURCE), [], 'public')}`
  const r = await app.session.bindTopic({ domain, topic: SERVICES_TOPIC, module, initialState: null })
  if (!r.ok && r.code !== 'already_bound') throw new Error(`SERVICES_BIND_REFUSED:${r.code ?? 'refused'}`)
  await app.sync()
}

/** Every offered service: `[{ name, device, account, port, description, sinceMs }]`. */
export async function listServices(app) {
  try {
    return await app.query(SERVICES_TOPIC, { query: 'list' })
  } catch (e) {
    if (String(e?.message ?? e).includes('UNKNOWN_TOPIC')) return []
    throw e
  }
}

async function write(app, command, input) {
  await ensureServices(app)
  const op = await app.write(SERVICES_TOPIC, command, input)
  const outcome = await op.finalized()
  if (outcome.outcome !== 'accepted') throw new Error(`SERVICE_${command.toUpperCase()}_REJECTED:${outcome.rejectionCode ?? 'rejected'}`)
  await app.sync()
}

const b64 = bytes => Buffer.from(bytes).toString('base64')
const randomId = () => globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 24)

/** What each session offers itself: name -> dial. A device never hears its own signals, so it dials. */
const localOffers = new WeakMap()

/**
 * One end of a connection: frames out (`{ t, c, s?, d? }`: open, data, end, ack, close), numbered;
 * frames in, delivered in order, a gap a reset. `sink`: `{ write(bytes), end(), close() }`.
 */
class Conn {
  constructor({ app, topic, id, peer, sink }) {
    this.app = app
    this.topic = topic
    this.id = id
    this.peer = peer
    this.sink = sink
    this.sendSeq = 0
    this.acked = 0
    this.recvSeq = 0
    this.closed = false
    this.waiters = []
    this.outbox = Promise.resolve()
  }

  #signal(frame) {
    this.outbox = this.outbox.then(() => this.app.signals.send(this.topic, { ...frame, c: this.id }, { to: this.peer })).catch(() => this.close())
    return this.outbox
  }

  /** Send bytes, in chunks, waiting while the window is full. */
  async write(bytes) {
    for (let at = 0; at < bytes.byteLength && !this.closed; at += CHUNK_BYTES) {
      while (this.sendSeq - this.acked >= WINDOW_CHUNKS && !this.closed) await new Promise(r => this.waiters.push(r))
      if (this.closed) return
      this.sendSeq += 1
      await this.#signal({ t: 'data', s: this.sendSeq, d: b64(bytes.subarray(at, at + CHUNK_BYTES)) })
    }
  }

  end() {
    if (!this.closed) void this.#signal({ t: 'end', s: ++this.sendSeq })
  }

  open(extra) {
    return this.#signal({ t: 'open', ...extra })
  }

  close({ tell = true } = {}) {
    if (this.closed) return
    this.closed = true
    if (tell) void this.app.signals.send(this.topic, { t: 'close', c: this.id }, { to: this.peer }).catch(() => {})
    for (const w of this.waiters.splice(0)) w()
    this.sink.close()
  }

  /** A frame from the peer. */
  receive(frame) {
    if (this.closed) return
    if (frame.t === 'ack') {
      this.acked = Math.max(this.acked, Number(frame.s) || 0)
      for (const w of this.waiters.splice(0)) w()
      return
    }
    if (frame.t === 'close') return this.close({ tell: false })
    if (frame.t !== 'data' && frame.t !== 'end') return
    if (frame.s !== this.recvSeq + 1) return this.close() // a chunk went missing: reset
    this.recvSeq = frame.s
    if (frame.t === 'end') this.sink.end()
    else this.sink.write(Buffer.from(String(frame.d ?? ''), 'base64'))
    if (frame.t === 'end' || this.recvSeq % (WINDOW_CHUNKS / 2) === 0) void this.#signal({ t: 'ack', s: this.recvSeq })
  }
}

/** Frames on `topic`, by connection, from the device each connection belongs to. */
function demux(app, topic, signal, onFrame) {
  void (async () => {
    try {
      for await (const sig of app.signals.subscribe({ topics: [topic], signal })) {
        const f = sig.payload
        if (f && typeof f === 'object' && typeof f.c === 'string' && typeof f.t === 'string') onFrame(f, sig.authorId)
      }
    } catch {}
  })()
}

/**
 * Offer `name` from this device: connections reach `connect()` (a function returning a stream:
 * `{ stream, initialBytes? }` with `write`, `end`, `close` and `data` / `end` / `close` events), by
 * default `machine.connectGuestPort(port)`. `allow(deviceHex)` may refuse a device. Returns
 * `{ stop() }`, which withdraws it.
 */
export async function offerService(app, { name, port, machine = null, connect = null, description = '', allow = () => true }) {
  const topic = serviceSignalTopic(name)
  const dial = connect ?? (() => machine.connectGuestPort(port))
  if (typeof dial !== 'function' || (connect === null && machine === null)) throw new Error('SERVICE_NEEDS_A_TARGET')
  await write(app, 'offer', { name, port, ...(description ? { description } : {}) })
  if (!localOffers.has(app)) localOffers.set(app, new Map())
  localOffers.get(app).set(name, dial)
  const ac = new AbortController()
  const conns = new Map() // `${device}:${id}` -> Conn
  demux(app, topic, ac.signal, (frame, device) => {
    const key = `${device}:${frame.c}`
    const existing = conns.get(key)
    if (existing !== undefined) return existing.receive(frame)
    if (frame.t !== 'open' || !allow(device)) return
    let stream = null
    const pending = []
    const conn = new Conn({
      app, topic, id: frame.c, peer: device,
      sink: {
        write: b => (stream ? stream.write(b) : pending.push(b)),
        end: () => (stream ? stream.end() : pending.push(null)),
        // A machine's stream closes; a socket is destroyed
        close: () => { conns.delete(key); if (typeof stream?.close === 'function') stream.close(); else stream?.destroy?.() },
      },
    })
    conns.set(key, conn)
    void (async () => {
      try {
        const opened = await dial()
        stream = opened.stream
        // In this order on the wire: the answer, then what the service said first, then the rest
        void conn.open({ ok: true })
        if (opened.initialBytes?.length) void conn.write(new Uint8Array(opened.initialBytes))
        stream.on('data', chunk => { void conn.write(new Uint8Array(chunk)) })
        stream.on('end', () => conn.end())
        stream.on('close', () => conn.close())
        stream.on('error', () => conn.close())
        for (const b of pending.splice(0)) (b === null ? stream.end() : stream.write(b))
      } catch {
        conn.close()
      }
    })()
  })
  return {
    name,
    async stop() {
      localOffers.get(app)?.delete(name)
      ac.abort()
      for (const c of [...conns.values()]) c.close()
      await write(app, 'withdraw', { name })
    },
  }
}

/**
 * One connection to the service `name`: `{ write(bytes), end(), close(), on(event, fn) }` with
 * `data`, `end` and `close` events, once the serving device answered.
 */
export async function openServiceStream(app, name, { timeoutMs = OPEN_TIMEOUT_MS } = {}) {
  const topic = serviceSignalTopic(name)
  const offered = await app.query(SERVICES_TOPIC, { query: 'get', arguments: { name } }).catch(() => null)
  if (!offered) throw new Error(`SERVICE_UNKNOWN:${name}`)
  const own = localOffers.get(app)?.get(name)
  if (own !== undefined) return localStream(offered, await own())
  const listeners = { data: [], end: [], close: [] }
  const backlog = [] // what arrived before anyone listened, in order
  const emit = (event, arg) => {
    if (listeners[event].length === 0) backlog.push([event, arg])
    else for (const fn of listeners[event]) fn(arg)
  }
  const ac = new AbortController()
  let opened
  const ready = new Promise((resolve, reject) => { opened = { resolve, reject } })
  const conn = new Conn({
    app, topic, id: randomId(), peer: offered.device,
    sink: { write: b => emit('data', b), end: () => emit('end'), close: () => { ac.abort(); emit('close'); opened.reject(new Error(`SERVICE_UNREACHABLE:${name}`)) } },
  })
  demux(app, topic, ac.signal, (frame, device) => {
    if (frame.c !== conn.id || device !== offered.device) return
    if (frame.t === 'open') opened.resolve()
    else conn.receive(frame)
  })
  const timer = setTimeout(() => conn.close(), timeoutMs)
  await conn.open({})
  try {
    await ready
  } finally {
    clearTimeout(timer)
  }
  return {
    service: offered,
    write: bytes => conn.write(new Uint8Array(bytes)),
    end: () => conn.end(),
    close: () => conn.close(),
    on(event, fn) {
      listeners[event]?.push(fn)
      for (const [e, arg] of backlog.filter(([e]) => e === event)) fn(arg)
      for (let i = backlog.length - 1; i >= 0; i--) if (backlog[i][0] === event) backlog.splice(i, 1)
      return this
    },
  }
}

/** A service this device offers itself, as `openServiceStream` answers: its target's stream. */
function localStream(service, { stream, initialBytes }) {
  const listeners = { data: [], end: [], close: [] }
  const backlog = initialBytes?.length ? [['data', new Uint8Array(initialBytes)]] : []
  const emit = (event, arg) => {
    if (listeners[event].length === 0) backlog.push([event, arg])
    else for (const fn of listeners[event]) fn(arg)
  }
  stream.on('data', b => emit('data', new Uint8Array(b)))
  stream.on('end', () => emit('end'))
  stream.on('close', () => emit('close'))
  stream.on('error', () => emit('close'))
  const close = () => (typeof stream.close === 'function' ? stream.close() : stream.destroy?.())
  return {
    service,
    // A socket says when to wait for `drain`; a machine's stream queues all (false: it is closed)
    write: bytes => new Promise(resolve => {
      if (stream.write(Buffer.from(bytes)) || typeof stream.close === 'function') resolve()
      else stream.once('drain', resolve)
    }),
    end: () => stream.end(),
    close,
    on(event, fn) {
      listeners[event]?.push(fn)
      for (const [, arg] of backlog.filter(([e]) => e === event)) fn(arg)
      for (let i = backlog.length - 1; i >= 0; i--) if (backlog[i][0] === event) backlog.splice(i, 1)
      return this
    },
  }
}

/** A loopback port on this device that reaches the service `name`: `{ port, close() }`. */
export async function connectService(app, { name, port = 0, host = '127.0.0.1' }) {
  await openServiceStream(app, name).then(s => s.close()) // fail now, not on the first connection
  const sockets = new Set()
  const server = net.createServer(sock => {
    sockets.add(sock)
    sock.pause()
    openServiceStream(app, name).then(stream => {
      stream.on('data', b => { if (!sock.destroyed) sock.write(b) })
      stream.on('end', () => { if (!sock.destroyed) sock.end() })
      stream.on('close', () => { if (!sock.destroyed) sock.destroy() })
      sock.on('data', b => {
        sock.pause()
        void stream.write(b).then(() => sock.resume())
      })
      sock.on('end', () => stream.end())
      sock.on('close', () => { sockets.delete(sock); stream.close() })
      sock.on('error', () => stream.close())
      sock.resume()
    }, () => sock.destroy())
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  return {
    port: server.address().port,
    host,
    close() {
      for (const s of sockets) s.destroy()
      return new Promise(resolve => server.close(() => resolve()))
    },
  }
}
