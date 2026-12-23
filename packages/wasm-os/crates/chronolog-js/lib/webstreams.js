// SPDX-License-Identifier: MIT
// node:stream/web: ReadableStream, WritableStream, TransformStream and those made of them.
const invalid = message => Object.assign(new TypeError(message), { code: 'ERR_INVALID_STATE' })
const deferred = () => { const d = Promise.withResolvers(); d.promise.catch(() => {}); return d }
const sizer = strategy => strategy?.size ? chunk => strategy.size(chunk) : () => 1
const markOf = (strategy, fallback) => {
  const mark = strategy?.highWaterMark ?? fallback
  if (Number.isNaN(Number(mark)) || mark < 0) throw new RangeError(`The value of "strategy.highWaterMark" is invalid`)
  return Number(mark)
}
class CountQueuingStrategy { constructor({ highWaterMark }) { this.highWaterMark = highWaterMark } size() { return 1 } }
class ByteLengthQueuingStrategy { constructor({ highWaterMark }) { this.highWaterMark = highWaterMark } size(chunk) { return chunk.byteLength } }

class ReadableStreamDefaultController {
  constructor(stream, source, strategy, bytes) { Object.assign(this, { _s: stream, _source: source, _mark: markOf(strategy, bytes ? 0 : 1), _size: bytes ? chunk => chunk.byteLength : sizer(strategy), _bytes: bytes, _queue: [], _held: 0, _closing: false, _pulling: false, _again: false, _started: false }) }
  get desiredSize() { return this._s._state === 'errored' ? null : this._s._state === 'closed' ? 0 : this._mark - this._held }
  get byobRequest() { return null }
  enqueue(chunk) {
    if (this._closing || this._s._state !== 'readable') throw invalid('Invalid state: Controller is already closed')
    if (this._bytes && !ArrayBuffer.isView(chunk)) throw Object.assign(new TypeError('The "chunk" argument must be an ArrayBufferView'), { code: 'ERR_INVALID_ARG_TYPE' })
    const waiting = this._s._reader?._requests.shift()
    if (waiting) waiting.resolve({ value: chunk, done: false })
    else {
      let size
      try { size = this._size(chunk) } catch (error) { this.error(error); throw error }
      this._queue.push([chunk, size])
      this._held += size
    }
    this._pull()
  }
  close() {
    if (this._closing || this._s._state !== 'readable') throw invalid('Invalid state: Controller is already closed')
    this._closing = true
    if (!this._queue.length) this._s._close()
  }
  error(error) { if (this._s._state === 'readable') { this._queue = []; this._held = 0; this._s._fail(error) } }
  _take(request) {
    if (!this._queue.length) { this._s._reader._requests.push(request); this._pull(); return }
    const [chunk, size] = this._queue.shift()
    this._held -= size
    if (this._closing && !this._queue.length) this._s._close(); else this._pull()
    request.resolve({ value: chunk, done: false })
  }
  _pull() {
    if (!this._started || this._closing || this._s._state !== 'readable' || !(this._s._reader?._requests.length || this.desiredSize > 0)) return
    if (this._pulling) { this._again = true; return }
    this._pulling = true
    new Promise(resolve => resolve(this._source.pull?.(this))).then(() => { this._pulling = false; if (this._again) { this._again = false; this._pull() } }, error => this.error(error))
  }
}
class ReadableStreamDefaultReader {
  constructor(stream) {
    if (!(stream instanceof ReadableStream)) throw Object.assign(new TypeError('The "stream" argument must be an instance of ReadableStream'), { code: 'ERR_INVALID_ARG_TYPE' })
    if (stream._reader) throw invalid('Invalid state: ReadableStream is locked')
    this._s = stream
    stream._reader = this
    this._requests = []
    this._done = deferred()
    if (stream._state === 'closed') this._done.resolve(); else if (stream._state === 'errored') this._done.reject(stream._error)
  }
  get closed() { return this._done.promise }
  read(into) {
    const s = this._s
    if (!s) return Promise.reject(invalid('Invalid state: The reader is not attached to a stream'))
    s._disturbed = true
    if (s._state === 'closed') return Promise.resolve({ value: undefined, done: true })
    if (s._state === 'errored') return Promise.reject(s._error)
    const request = Promise.withResolvers()
    s._controller._take(request)
    if (!into) return request.promise
    // A reader that brings its own buffer: filled with as much as fits, the rest kept for the next read
    return request.promise.then(({ value, done }) => {
      if (done) return { value: new into.constructor(into.buffer, into.byteOffset, 0), done }
      const from = new Uint8Array(value.buffer, value.byteOffset, value.byteLength), n = Math.min(from.length, into.byteLength)
      new Uint8Array(into.buffer, into.byteOffset, n).set(from.subarray(0, n))
      if (n < from.length) { s._controller._queue.unshift([from.subarray(n), from.length - n]); s._controller._held += from.length - n }
      return { value: new into.constructor(into.buffer, into.byteOffset, n / (into.BYTES_PER_ELEMENT ?? 1)), done: false }
    })
  }
  cancel(reason) { return this._s ? this._s._cancel(reason) : Promise.reject(invalid('Invalid state: The reader is not attached to a stream')) }
  releaseLock() {
    if (!this._s) return
    const error = invalid('Invalid state: Releasing reader')
    for (const request of this._requests.splice(0)) request.reject(error)
    this._done.reject(error)
    this._done = deferred()
    this._done.reject(error)
    this._s._reader = null
    this._s = null
  }
}
class ReadableStreamBYOBReader extends ReadableStreamDefaultReader {}
class ReadableStream {
  constructor(source = {}, strategy = {}) {
    Object.defineProperties(this, Object.fromEntries(['_state', '_reader', '_error', '_disturbed', '_controller'].map(name => [name, { writable: true, configurable: true, value: null }])))
    this._state = 'readable'
    const controller = this._controller = new ReadableStreamDefaultController(this, source, strategy, source?.type === 'bytes')
    const started = source.start?.(controller)
    Promise.resolve(started).then(() => { controller._started = true; controller._pull() }, error => controller.error(error))
  }
  get locked() { return this._reader !== null }
  _close() { this._state = 'closed'; for (const request of this._reader?._requests.splice(0) ?? []) request.resolve({ value: undefined, done: true }); this._reader?._done.resolve() }
  _fail(error) { this._state = 'errored'; this._error = error; for (const request of this._reader?._requests.splice(0) ?? []) request.reject(error); this._reader?._done.reject(error) }
  async _cancel(reason) {
    this._disturbed = true
    if (this._state === 'closed') return
    if (this._state === 'errored') throw this._error
    this._controller._queue = []
    this._close()
    await this._controller._source.cancel?.(reason)
  }
  cancel(reason) { return this.locked ? Promise.reject(invalid('Invalid state: ReadableStream is locked')) : this._cancel(reason) }
  getReader(options) { return options?.mode === 'byob' ? new ReadableStreamBYOBReader(this) : new ReadableStreamDefaultReader(this) }
  async pipeTo(target, { preventClose, preventAbort, preventCancel, signal } = {}) {
    const reader = this.getReader(), writer = target.getWriter()
    const stop = () => { if (!preventCancel) reader.cancel(signal.reason).catch(() => {}); if (!preventAbort) writer.abort(signal.reason).catch(() => {}) }
    try {
      signal?.addEventListener('abort', stop, { once: true })
      signal?.throwIfAborted()
      for (;;) {
        await writer.ready
        const { value, done } = await reader.read().catch(async error => { if (!preventAbort) await writer.abort(error).catch(() => {}); throw error })
        signal?.throwIfAborted()
        if (done) break
        writer.write(value).catch(() => {})
      }
      if (!preventClose) await writer.close(); else await writer._s._drained()
    } catch (error) { if (!preventCancel) await reader.cancel(error).catch(() => {}); throw error } finally { signal?.removeEventListener('abort', stop); reader.releaseLock(); writer.releaseLock() }
  }
  pipeThrough({ readable, writable }, options) { this.pipeTo(writable, options).catch(() => {}); return readable }
  tee() {
    const reader = this.getReader(), both = [], reasons = []
    let reading = false
    const pull = async () => {
      if (reading) return
      reading = true
      try {
        const { value, done } = await reader.read()
        for (const [i, c] of both.entries()) if (!(i in reasons)) { if (done) c.close(); else c.enqueue(value) }
      } catch (error) { for (const c of both) c.error(error) } finally { reading = false }
    }
    const done = deferred()
    return [0, 1].map(i => new ReadableStream({ start(c) { both[i] = c }, pull, cancel(reason) { reasons[i] = reason; if (0 in reasons && 1 in reasons) reader.cancel(reasons).then(done.resolve, done.reject); return done.promise } }))
  }
  async *values({ preventCancel = false } = {}) {
    const reader = this.getReader()
    let over = false
    try { for (;;) { const { value, done } = await reader.read().catch(error => { over = true; throw error }); if (done) { over = true; return } yield value } } finally { if (!over && !preventCancel) await reader.cancel(); reader.releaseLock() }
  }
  [Symbol.asyncIterator](options) { return this.values(options) }
  static from(source) {
    const from = source[Symbol.asyncIterator]?.() ?? source[Symbol.iterator]()
    return new ReadableStream({ async pull(c) { const { value, done } = await from.next(); if (done) c.close(); else c.enqueue(await value) }, async cancel(reason) { await from.return?.(reason) } }, { highWaterMark: 0 })
  }
}

class WritableStreamDefaultController {
  constructor(stream) { this._s = stream; this._stop = new (load('abort').AbortController)() }
  get signal() { return this._stop.signal }
  error(error) { if (this._s._state === 'writable') this._s._fail(error) }
}
class WritableStream {
  constructor(sink = {}, strategy = {}) {
    Object.defineProperties(this, Object.fromEntries(['_state', '_writer', '_error', '_queue', '_held', '_closing', '_busy', '_sink', '_controller', '_idle'].map(name => [name, { writable: true, configurable: true, value: null }])))
    Object.assign(this, { _state: 'writable', _queue: [], _held: 0, _busy: true, _sink: sink, _idle: [] })
    Object.defineProperties(this, { _mark: { value: markOf(strategy, 1) }, _size: { value: sizer(strategy) } })
    this._controller = new WritableStreamDefaultController(this)
    const started = sink.start?.(this._controller)
    Promise.resolve(started).then(() => { this._busy = false; this._advance() }, error => this._fail(error))
  }
  get locked() { return this._writer !== null }
  get _room() { return this._mark - this._held }
  _advance() {
    if (this._busy || this._state !== 'writable') return
    const next = this._queue[0]
    if (!next) {
      for (const done of this._idle.splice(0)) done.resolve()
      if (!this._closing || this._closing.started) return
      this._closing.started = true
      this._busy = true
      new Promise(resolve => resolve(this._sink.close?.())).then(() => { this._state = 'closed'; this._closing.resolve(); this._writer?._done.resolve() }, error => { this._fail(error); this._closing.reject(error) })
      return
    }
    this._busy = true
    new Promise(resolve => resolve(this._sink.write?.(next.chunk, this._controller))).then(() => {
      this._queue.shift()
      this._held -= next.size
      this._busy = false
      next.resolve()
      if (this._room > 0) this._writer?._ready.resolve()
      this._advance()
    }, error => { next.reject(error); this._queue.shift(); this._fail(error) })
  }
  _fail(error) {
    if (this._state !== 'writable') return
    this._state = 'errored'
    this._error = error
    for (const next of this._queue.splice(0)) next.reject(error)
    for (const done of this._idle.splice(0)) done.reject(error)
    if (this._closing && !this._closing.started) this._closing.reject(error)
    this._writer?._ready.reject(error)
    this._writer?._done.reject(error)
  }
  _drained() { if (this._state === 'errored') return Promise.reject(this._error); if (!this._queue.length && !this._busy) return Promise.resolve(); const done = deferred(); this._idle.push(done); return done.promise }
  async _abort(reason) { if (this._state !== 'writable') return; this._controller._stop.abort(reason); this._fail(reason); await this._sink.abort?.(reason) }
  _close() {
    if (this._state === 'errored') return Promise.reject(this._error)
    if (this._closing || this._state === 'closed') return Promise.reject(invalid('Invalid state: WritableStream is closed'))
    this._closing = deferred()
    this._advance()
    return this._closing.promise
  }
  abort(reason) { return this.locked ? Promise.reject(invalid('Invalid state: WritableStream is locked')) : this._abort(reason) }
  close() { return this.locked ? Promise.reject(invalid('Invalid state: WritableStream is locked')) : this._close() }
  getWriter() { return new WritableStreamDefaultWriter(this) }
}
class WritableStreamDefaultWriter {
  constructor(stream) {
    if (stream._writer) throw invalid('Invalid state: WritableStream is locked')
    this._s = stream
    stream._writer = this
    this._ready = deferred()
    this._done = deferred()
    if (stream._state === 'errored') { this._ready.reject(stream._error); this._done.reject(stream._error) } else if (stream._room > 0 || stream._closing) this._ready.resolve()
    if (stream._state === 'closed') this._done.resolve()
  }
  get closed() { return this._done.promise }
  get ready() { return this._ready.promise }
  get desiredSize() { const s = this._s; if (!s) throw invalid('Invalid state: Writer is not bound to a WritableStream'); return s._state === 'errored' ? null : s._state === 'closed' ? 0 : s._room }
  write(chunk) {
    const s = this._s
    if (!s) return Promise.reject(invalid('Invalid state: Writer is not bound to a WritableStream'))
    if (s._state === 'errored') return Promise.reject(s._error)
    if (s._closing || s._state === 'closed') return Promise.reject(invalid('Invalid state: WritableStream is closed'))
    let size
    try { size = s._size(chunk) } catch (error) { s._fail(error); return Promise.reject(error) }
    const next = { chunk, size, ...deferred() }
    s._queue.push(next)
    const had = s._room > 0
    s._held += size
    if (had && s._room <= 0) this._ready = deferred()
    s._advance()
    return next.promise
  }
  close() { return this._s ? this._s._close() : Promise.reject(invalid('Invalid state: Writer is not bound to a WritableStream')) }
  abort(reason) { return this._s ? this._s._abort(reason) : Promise.reject(invalid('Invalid state: Writer is not bound to a WritableStream')) }
  releaseLock() { if (!this._s) return; const error = invalid('Invalid state: Writer has been released'); this._ready.reject(error); this._done.reject(error); this._s._writer = null; this._s = null }
}

class TransformStreamDefaultController {
  constructor() { this._out = null; this._fail = null; this._room = deferred() }
  get desiredSize() { return this._out.desiredSize }
  // The next chunk is taken once this one has been, or there is room beside it
  enqueue(chunk) { this._room = deferred(); this._out.enqueue(chunk) }
  error(error) { this._out.error(error); this._fail(error) }
  terminate() { this._out.close(); this._fail(invalid('Invalid state: TransformStream has been terminated')) }
}
class TransformStream {
  constructor(transformer = {}, writableStrategy, readableStrategy) {
    const controller = new TransformStreamDefaultController()
    this.readable = new ReadableStream({ start(c) { controller._out = c }, pull() { controller._room.resolve() }, cancel: async reason => { controller._fail(reason); await transformer.cancel?.(reason) } }, { highWaterMark: 0, ...readableStrategy })
    const started = new Promise((resolve, reject) => { queueMicrotask(() => { try { resolve(transformer.start?.(controller)) } catch (error) { reject(error) } }) })
    this.writable = new WritableStream({
      start: c => { controller._fail = error => c.error(error); return started.catch(error => { controller._out.error(error); throw error }) },
      write: async chunk => {
        await controller._room.promise
        try { if (transformer.transform) await transformer.transform(chunk, controller); else controller.enqueue(chunk) } catch (error) { controller._out.error(error); throw error }
      },
      close: async () => {
        try { await transformer.flush?.(controller) } catch (error) { controller._out.error(error); throw error }
        try { controller._out.close() } catch { /* terminated by the transformer */ }
      },
      abort: async reason => { controller._out.error(reason); await transformer.cancel?.(reason) },
    }, writableStrategy)
  }
}
class TextDecoderStream {
  constructor(encoding, options) {
    const decoder = new TextDecoder(encoding, options)
    const { readable, writable } = new TransformStream({ transform(chunk, c) { const text = decoder.decode(chunk, { stream: true }); if (text) c.enqueue(text) }, flush(c) { const text = decoder.decode(); if (text) c.enqueue(text) } })
    Object.assign(this, { encoding: decoder.encoding, fatal: decoder.fatal, ignoreBOM: decoder.ignoreBOM, readable, writable })
  }
}
class TextEncoderStream {
  constructor() {
    const encoder = new TextEncoder()
    let half = ''
    const { readable, writable } = new TransformStream({
      transform(chunk, c) { let text = half + String(chunk); half = ''; if (/[\ud800-\udbff]$/.test(text)) { half = text.slice(-1); text = text.slice(0, -1) } if (text) c.enqueue(encoder.encode(text)) },
      flush(c) { if (half) c.enqueue(encoder.encode('\ufffd')) } })
    Object.assign(this, { encoding: 'utf-8', readable, writable })
  }
}
const codec = (names, format) => {
  const zlib = load('zlib')
  const make = names[format]
  if (!make) throw Object.assign(new TypeError(`The argument 'format' must be one of: 'deflate', 'deflate-raw', 'gzip'. Received '${format}'`), { code: 'ERR_INVALID_ARG_VALUE' })
  const { Duplex } = load('stream')
  return toWeb(zlib[make]({ finishFlush: zlib.constants.Z_FINISH }), Duplex)
}
class CompressionStream { constructor(format) { Object.assign(this, codec({ gzip: 'createGzip', deflate: 'createDeflate', 'deflate-raw': 'createDeflateRaw' }, format)) } }
class DecompressionStream { constructor(format) { Object.assign(this, codec({ gzip: 'createGunzip', deflate: 'createInflate', 'deflate-raw': 'createInflateRaw' }, format)) } }

// ----- between node:stream and these -----
const readableToWeb = stream => new ReadableStream({
  start(c) {
    stream.pause?.()
    stream.on('data', chunk => { c.enqueue(typeof chunk === 'string' || !(chunk instanceof Uint8Array) ? chunk : new Uint8Array(chunk)); if (c.desiredSize <= 0) stream.pause() })
    stream.once('end', () => { try { c.close() } catch { /* cancelled */ } })
    stream.once('error', error => c.error(error))
    stream.once('close', () => { if (!stream.readableEnded) c.error(Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })) })
    stream.pause?.()
  },
  pull() { stream.resume() }, cancel(reason) { stream.destroy(reason) },
}, { highWaterMark: stream.readableObjectMode ? 1 : 0 })
const writableToWeb = stream => new WritableStream({
  start(c) { stream.on('error', error => c.error(error)) },
  write: chunk => new Promise((resolve, reject) => stream.write(chunk, error => error ? reject(error) : resolve())),
  close: () => new Promise(resolve => stream.end(resolve)), abort(reason) { stream.destroy(reason) },
})
const toWeb = stream => ({ readable: readableToWeb(stream), writable: writableToWeb(stream) })
function readableFromWeb(web, options) {
  const reader = web.getReader()
  return new (load('stream').Readable)({ ...options, read() { reader.read().then(({ value, done }) => this.push(done ? null : value), error => this.destroy(error)) }, destroy(error, done) { reader.cancel(error).then(() => done(error), () => done(error)) } })
}
function writableFromWeb(web, options) {
  const writer = web.getWriter()
  return new (load('stream').Writable)({ ...options, write(chunk, _encoding, done) { writer.ready.then(() => writer.write(chunk)).then(() => done(), done) }, final(done) { writer.close().then(() => done(), done) }, destroy(error, done) { if (error) writer.abort(error).then(() => done(error), () => done(error)); else done(error) } })
}
Object.assign(exports, { ReadableStream, ReadableStreamDefaultReader, ReadableStreamBYOBReader, ReadableStreamDefaultController, ReadableByteStreamController: ReadableStreamDefaultController, WritableStream, WritableStreamDefaultWriter,
  WritableStreamDefaultController, TransformStream, TransformStreamDefaultController, CountQueuingStrategy, ByteLengthQueuingStrategy, TextDecoderStream, TextEncoderStream, CompressionStream, DecompressionStream })
Object.defineProperty(exports, 'between', { enumerable: false, value: { readableToWeb, writableToWeb, toWeb, readableFromWeb, writableFromWeb } })
