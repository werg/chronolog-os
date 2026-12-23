// SPDX-License-Identifier: MIT
// node:stream. The state of a stream has Node's names where packages read them (`_readableState`,
// `_writableState`). Constructors are plain functions: packages call them on objects of their own (`Transform.call(this)`).
const { EventEmitter } = load('events')
const { Buffer } = load('buffer')
const coded = (code, message, Type = Error) => Object.assign(new Type(message), { code })
const prematureClose = () => coded('ERR_STREAM_PREMATURE_CLOSE', 'Premature close')
const isStdio = stream => stream.fd === 1 || stream.fd === 2 // never ended by what is piped to them
const isStream = value => value !== null && typeof value === 'object' && typeof value.on === 'function' && (typeof value.pipe === 'function' || typeof value.write === 'function')
const HIGH_WATER_MARK = 65536, OBJECTS = 16
const inherits = (Child, Parent) => {
  Object.setPrototypeOf(Child.prototype, Parent.prototype)
  Object.setPrototypeOf(Child, Parent)
}
const getters = (target, map) => {
  for (const [name, get] of Object.entries(map)) Object.defineProperty(target, name, { configurable: true, get, set(value) { Object.defineProperty(this, name, { value, writable: true, configurable: true }) } })
}

function Stream() { EventEmitter.call(this) }
inherits(Stream, EventEmitter)
Stream.prototype.pipe = function (target, options) {
  this.on('data', chunk => { if (target.write(chunk) === false && this.pause) { this.pause(); target.once('drain', () => this.resume()) } })
  if (options?.end !== false && !isStdio(target)) this.on('end', () => target.end())
  target.emit?.('pipe', this)
  return target
}
/** What reading and writing streams share. */
const common = {
  _destroy(error, callback) { callback(error) },
  destroy(error, callback) {
    if (this.destroyed) { if (callback) process.nextTick(callback); return this }
    this.destroyed = true
    this.errored = error ?? null
    this._destroy(error ?? null, failure => process.nextTick(() => {
      callback?.(failure ?? null)
      this.closed = true
      if (this._writableState) for (const end of this._writableState.ends.splice(0)) end(failure ?? coded('ERR_STREAM_DESTROYED', 'Cannot call end after a stream was destroyed'))
      if (failure) { this.errored = failure; this.emit('error', failure) }
      if (this._emitClose !== false) this.emit('close')
    }))
    return this
  },
  [Symbol.asyncDispose]() { this.destroy(); return Promise.resolve() },
}
function shared(stream, options = {}) {
  stream.destroyed = stream.closed = false
  stream.errored = null
  if (options.emitClose === false) stream._emitClose = false
  if (options.autoDestroy === false) stream._autoDestroy = false
  if (typeof options.destroy === 'function') stream._destroy = options.destroy
  options.signal?.addEventListener('abort', () => stream.destroy(aborted(options.signal)), { once: true })
}
const aborted = signal => Object.assign(coded('ABORT_ERR', 'The operation was aborted'), { name: 'AbortError', cause: signal.reason })
/** Both sides done: nothing more can happen to the stream. */
function settled(stream) {
  if (stream._autoDestroy === false) return
  if ((!stream._readableState || stream._readableState.endEmitted) && (!stream._writableState || stream._writableState.finished)) stream.destroy()
}

// ----- reading -----
function Readable(options) {
  if (!(this instanceof Readable)) return new Readable(options)
  Stream.call(this)
  shared(this, options)
  readable(this, options)
}
inherits(Readable, Stream)
function readable(stream, options = {}) {
  const objectMode = Boolean(options.objectMode || options.readableObjectMode)
  stream._readableState = { buffer: [], length: 0, objectMode, highWaterMark: options.highWaterMark ?? options.readableHighWaterMark ?? (objectMode ? OBJECTS : HIGH_WATER_MARK),
    flowing: null, reading: false, ended: false, endEmitted: false, due: true, fresh: false, scheduled: false, decoder: null, encoding: null, pipes: [], waiting: new Set() }
  if (typeof options.read === 'function') stream._read = options.read
  if (options.encoding) stream.setEncoding(options.encoding)
}
const sizeOf = (state, chunk) => state.objectMode ? 1 : chunk.length
/** Asks the source for more, as long as there is room. */
function fill(stream) {
  const r = stream._readableState
  while (!r.ended && !r.reading && !stream.destroyed && (r.length < r.highWaterMark || r.length === 0)) {
    r.reading = true
    try { stream._read(r.highWaterMark) } catch (error) { stream.destroy(error); return }
  }
}
function schedule(stream) {
  const r = stream._readableState
  if (r.scheduled) return
  r.scheduled = true
  process.nextTick(() => { r.scheduled = false; pump(stream) })
}
function pump(stream) {
  const r = stream._readableState
  if (stream.destroyed) return
  if (r.resumed) { r.resumed = false; stream.emit('resume') }
  if (r.flowing) {
    while (r.flowing && r.length && !stream.destroyed) stream.emit('data', take(r))
    if (stream.destroyed) return
    if (r.ended && !r.length) return finishReading(stream)
    if (r.flowing) { fill(stream); if (r.length || r.ended) schedule(stream) }
  } else if (stream.listenerCount('readable')) {
    if (r.due && !r.length) fill(stream)
    if (r.due && r.fresh) {
      r.due = r.fresh = false
      stream.emit('readable')
    }
  }
}
function finishReading(stream) {
  const r = stream._readableState
  if (r.endEmitted || stream.destroyed) return
  r.endEmitted = true
  stream.emit('end')
  if (stream._writableState && stream.allowHalfOpen === false) stream.end()
  settled(stream)
}
/** The next chunk; of a stream of bytes, all of them or `n`. */
function take(r, n) {
  if (r.objectMode || n === undefined) {
    const chunk = r.buffer.shift()
    r.length -= sizeOf(r, chunk)
    return chunk
  }
  const all = r.buffer.length === 1 ? r.buffer[0] : r.decoder ? r.buffer.join('') : Buffer.concat(r.buffer)
  const rest = n < all.length ? r.decoder ? all.slice(n) : all.subarray(n) : null
  r.buffer = rest ? [rest] : []
  r.length = rest ? rest.length : 0
  return rest ? r.decoder ? all.slice(0, n) : all.subarray(0, n) : all
}
function put(stream, chunk, encoding, front) {
  const r = stream._readableState
  if (!front) r.reading = false
  if (chunk === null) {
    if (r.ended) return false
    const rest = r.decoder?.end()
    if (rest) { r.buffer.push(rest); r.length += sizeOf(r, rest) }
    r.ended = r.fresh = true
    schedule(stream)
    return false
  }
  if (r.ended && !front) { stream.destroy(coded('ERR_STREAM_PUSH_AFTER_EOF', 'stream.push() after EOF')); return false }
  if (!r.objectMode) {
    if (typeof chunk === 'string') { if (!r.decoder || encoding && encoding !== r.encoding) chunk = Buffer.from(chunk, encoding) }
    else if (chunk instanceof Uint8Array) { if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength) }
    else { stream.destroy(coded('ERR_INVALID_ARG_TYPE', 'The "chunk" argument must be of type string or an instance of Buffer, TypedArray, or DataView', TypeError)); return false }
    if (r.decoder && typeof chunk !== 'string') chunk = r.decoder.write(chunk)
    if (!chunk.length) return r.length < r.highWaterMark
  }
  if (front) r.buffer.unshift(chunk); else r.buffer.push(chunk)
  r.length += sizeOf(r, chunk)
  r.fresh = true
  schedule(stream)
  return r.length < r.highWaterMark
}
const reading = {
  _read() { throw coded('ERR_METHOD_NOT_IMPLEMENTED', 'The _read() method is not implemented') },
  push(chunk, encoding) { return put(this, chunk === undefined ? null : chunk, encoding, false) },
  unshift(chunk, encoding) { return put(this, chunk, encoding, true) },
  read(n) {
    const r = this._readableState
    if (n !== undefined) n = Math.trunc(n)
    if (n > r.highWaterMark && !r.objectMode) r.highWaterMark = n
    if (n === 0 || r.length < (n ?? 1)) fill(this)
    if (n === 0) return null
    if (!r.length || n > r.length && !r.ended && !r.objectMode) {
      r.due = true
      if (r.ended && !r.length) process.nextTick(finishReading, this)
      return null
    }
    const chunk = take(r, r.objectMode || r.flowing ? undefined : n ?? r.length)
    r.due = true
    if (r.length) r.fresh = true
    schedule(this)
    if (r.ended && !r.length) process.nextTick(finishReading, this)
    if (this.listenerCount('data')) this.emit('data', chunk)
    return chunk
  },
  setEncoding(encoding) {
    const r = this._readableState
    r.encoding = encoding
    r.decoder = new (load('string_decoder').StringDecoder)(encoding)
    r.buffer = r.buffer.map(chunk => r.decoder.write(chunk)).filter(Boolean)
    r.length = r.buffer.reduce((n, chunk) => n + sizeOf(r, chunk), 0)
    return this
  },
  listenerAdded(name) {
    const r = this._readableState
    if (!r) return
    if (name === 'data' && r.flowing !== false && !this.listenerCount('readable')) this.resume()
    else if (name === 'readable') { r.flowing = false; r.due = true; if (r.length || r.ended) r.fresh = true; schedule(this) }
  },
  resume() {
    const r = this._readableState
    if (!r.flowing) { r.flowing = !this.listenerCount('readable'); r.resumed = true; schedule(this) }
    return this
  },
  pause() {
    if (this._readableState.flowing !== false) { this._readableState.flowing = false; this.emit('pause') }
    return this
  },
  isPaused() { return this._readableState.flowing === false },
  pipe(target, options) {
    const r = this._readableState
    const drained = () => { r.waiting.delete(target); if (!r.waiting.size) this.resume() }
    const data = chunk => { if (target.write(chunk) === false) { r.waiting.add(target); this.pause() } }
    const end = () => target.end()
    const gone = () => this.unpipe(target)
    const ends = options?.end !== false && !isStdio(target)
    r.pipes.push({ target, off: () => {
      this.off('data', data).off('end', end)
      target.off('drain', drained).off('close', gone).off('finish', gone)
      if (r.waiting.delete(target) && !r.waiting.size && r.pipes.length) this.resume()
    } })
    target.on('drain', drained)
    target.once('close', gone)
    target.once('finish', gone)
    if (ends) { if (r.endEmitted) process.nextTick(end); else this.once('end', end) }
    this.on('data', data)
    target.emit('pipe', this)
    if (r.flowing === false && !r.waiting.size) this.resume()
    return target
  },
  unpipe(target) {
    const r = this._readableState
    for (const pipe of r.pipes.filter(p => target === undefined || p.target === target)) {
      r.pipes.splice(r.pipes.indexOf(pipe), 1)
      if (!r.pipes.length) r.flowing = false
      pipe.off()
      pipe.target.emit('unpipe', this)
    }
    return this
  },
  async* [Symbol.asyncIterator]() {
    let wake = () => {}
    const on = () => wake()
    const names = ['readable', 'end', 'error', 'close']
    for (const name of names) this.on(name, on)
    try {
      for (;;) {
        const chunk = this.destroyed ? null : this.read()
        if (chunk !== null) yield chunk
        else if (this.errored) throw this.errored
        else if (this._readableState.endEmitted) return
        else if (this.destroyed) throw prematureClose()
        else await new Promise(resolve => { wake = resolve })
      }
    } finally {
      for (const name of names) this.off(name, on)
      this.on('error', () => {})
      if (this._autoDestroy !== false) this.destroy()
    }
  },
  iterator() { return this[Symbol.asyncIterator]() },
  async toArray() { const all = []; for await (const chunk of this) all.push(chunk); return all },
  async forEach(fn) { for await (const chunk of this) await fn(chunk) },
  map(fn) { const source = this; return Readable.from((async function* () { for await (const chunk of source) yield fn(chunk) })()) },
  filter(fn) { const source = this; return Readable.from((async function* () { for await (const chunk of source) if (await fn(chunk)) yield chunk })()) },
}
Object.assign(Readable.prototype, common, reading)
getters(Readable.prototype, {
  readable() { return Boolean(this._readableState) && !this.destroyed && !this._readableState.endEmitted },
  readableEnded() { return this._readableState.endEmitted }, readableFlowing() { return this._readableState.flowing }, readableLength() { return this._readableState.length },
  readableHighWaterMark() { return this._readableState.highWaterMark }, readableObjectMode() { return this._readableState.objectMode }, readableEncoding() { return this._readableState.encoding },
  readableDidRead() { return this._readableState.flowing !== null || this._readableState.endEmitted }, readableAborted() { return this.destroyed && !this._readableState.endEmitted },
})
Readable.from = (source, options) => {
  if (typeof source === 'string' || source instanceof Uint8Array) source = [source]
  const iterator = source[Symbol.asyncIterator]?.() ?? source[Symbol.iterator]?.()
  if (!iterator) throw coded('ERR_INVALID_ARG_TYPE', 'The "iterable" argument must be an instance of Iterable', TypeError)
  let done = false
  return new Readable({
    objectMode: true, highWaterMark: 1, ...options,
    async read() {
      try {
        const next = await iterator.next(), value = await next.value
        if (next.done) { done = true; this.push(null) }
        else if (value === null) throw coded('ERR_STREAM_NULL_VALUES', 'May not write null values to stream', TypeError)
        else this.push(value)
      } catch (error) { done = true; this.destroy(error) }
    },
    destroy(error, callback) {
      if (done || !iterator.return) return callback(error)
      Promise.resolve(iterator.return()).then(() => callback(error), failure => callback(error ?? failure))
    },
  })
}

// ----- writing -----
function Writable(options) {
  if (!(this instanceof Writable)) return new Writable(options)
  Stream.call(this)
  shared(this, options)
  writable(this, options)
}
inherits(Writable, Stream)
Object.defineProperty(Writable, Symbol.hasInstance, { value(object) {
  return Function.prototype[Symbol.hasInstance].call(this, object) || this === Writable && Boolean(object?._writableState)
} })
function writable(stream, options = {}) {
  const objectMode = Boolean(options.objectMode || options.writableObjectMode)
  stream._writableState = { buffer: [], length: 0, objectMode, highWaterMark: options.highWaterMark ?? options.writableHighWaterMark ?? (objectMode ? OBJECTS : HIGH_WATER_MARK),
    strings: options.decodeStrings === false, encoding: options.defaultEncoding ?? 'utf8', writing: false, ending: false, finishing: false, finished: false, needDrain: false, corked: 0, ends: [] }
  if (typeof options.write === 'function') stream._write = options.write
  if (typeof options.writev === 'function') stream._writev = options.writev
  if (typeof options.final === 'function') stream._final = options.final
}
/** Writes what waits, one call at a time, and finishes after the last. */
function advance(stream) {
  const w = stream._writableState
  while (w.buffer.length && !w.writing && !(w.corked && !w.ending) && !stream.destroyed) {
    const batch = stream._writev && (w.buffer.length > 1 || !stream._write) ? w.buffer.splice(0) : [w.buffer.shift()]
    let sync = true, called = false
    w.writing = true
    const callback = error => {
      if (called) { stream.destroy(coded('ERR_MULTIPLE_CALLBACK', 'Callback called multiple times')); return }
      called = true
      w.writing = false
      for (const item of batch) w.length -= sizeOf(w, item.chunk)
      if (!sync && !error) advance(stream)
      if (sync) process.nextTick(written, stream, batch, error); else written(stream, batch, error)
    }
    try {
      if (stream._writev && (batch.length > 1 || !stream._write)) stream._writev(batch.map(({ chunk, encoding }) => ({ chunk, encoding })), callback)
      else stream._write(batch[0].chunk, batch[0].encoding, callback)
    } catch (error) { if (called) throw error; callback(error) }
    sync = false
  }
  if (w.ending && !w.length && !stream.destroyed && !w.finishing) finishWriting(stream)
}
/** After a write: says there is room again, then calls back. */
function written(stream, batch, error) {
  const w = stream._writableState
  if (!error && w.needDrain && !w.length && !w.ending && !stream.destroyed) { w.needDrain = false; stream.emit('drain') }
  for (const item of batch) item.callback?.(error ?? null)
  if (error) stream.destroy(error)
}
function finishWriting(stream) {
  const w = stream._writableState
  w.finishing = true
  const done = error => {
    if (error) { stream.destroy(error); return }
    process.nextTick(() => {
      if (stream.destroyed) return
      w.finished = true
      for (const callback of w.ends.splice(0)) callback()
      stream.emit('finish')
      settled(stream)
    })
  }
  if (!stream._final) return done()
  try { stream._final(done) } catch (error) { stream.destroy(error) }
}
const writing = {
  write(chunk, encoding, callback) {
    const w = this._writableState
    if (typeof encoding === 'function') { callback = encoding; encoding = undefined }
    if (chunk === null) throw coded('ERR_STREAM_NULL_VALUES', 'May not write null values to stream', TypeError)
    if (!w.objectMode && typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) {
      throw coded('ERR_INVALID_ARG_TYPE', 'The "chunk" argument must be of type string or an instance of Buffer, TypedArray, or DataView', TypeError)
    }
    const refused = w.ending ? coded('ERR_STREAM_WRITE_AFTER_END', 'write after end')
      : this.destroyed ? coded('ERR_STREAM_DESTROYED', 'Cannot call write after a stream was destroyed') : null
    if (refused) {
      if (callback) process.nextTick(callback, refused)
      if (w.ending) this.destroy(refused)
      return false
    }
    encoding ??= w.encoding
    if (!w.objectMode) {
      if (typeof chunk !== 'string') { encoding = 'buffer'; if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength) }
      else if (!w.strings) { chunk = Buffer.from(chunk, encoding); encoding = 'buffer' }
    }
    w.buffer.push({ chunk, encoding, callback })
    w.length += sizeOf(w, chunk)
    const room = w.length < w.highWaterMark
    if (!room) w.needDrain = true
    advance(this)
    return room && !this.destroyed
  },
  end(chunk, encoding, callback) {
    if (typeof chunk === 'function') { callback = chunk; chunk = undefined } else if (typeof encoding === 'function') { callback = encoding; encoding = undefined }
    const w = this._writableState
    if (chunk !== undefined && chunk !== null) this.write(chunk, encoding)
    if (callback) {
      if (w.finished) process.nextTick(callback)
      else w.ends.push(callback)
    }
    if (!w.ending) { w.ending = true; w.corked = 0; advance(this) }
    return this
  },
  cork() { this._writableState.corked++ },
  uncork() { if (this._writableState.corked && !--this._writableState.corked) advance(this) },
  setDefaultEncoding(encoding) { this._writableState.encoding = encoding; return this },
}
const writingState = {
  writable() { return Boolean(this._writableState) && !this.destroyed && !this._writableState.ending },
  writableEnded() { return this._writableState.ending }, writableFinished() { return this._writableState.finished }, writableLength() { return this._writableState.length },
  writableNeedDrain() { return this._writableState.needDrain && !this._writableState.ending }, writableHighWaterMark() { return this._writableState.highWaterMark }, writableObjectMode() { return this._writableState.objectMode },
  writableCorked() { return this._writableState.corked }, writableAborted() { return this.destroyed && !this._writableState.finished },
}
Object.assign(Writable.prototype, common, writing, {
  pipe() { this.destroy(coded('ERR_STREAM_CANNOT_PIPE', 'Cannot pipe, not readable')) },
})
getters(Writable.prototype, writingState)

// ----- both -----
function Duplex(options) {
  if (!(this instanceof Duplex)) return new Duplex(options)
  Stream.call(this)
  shared(this, options)
  readable(this, options)
  writable(this, options)
  this.allowHalfOpen = options?.allowHalfOpen !== false
}
inherits(Duplex, Readable)
Object.assign(Duplex.prototype, writing)
getters(Duplex.prototype, writingState)

function Transform(options) {
  if (!(this instanceof Transform)) return new Transform(options)
  Duplex.call(this, options)
  if (typeof options?.transform === 'function') this._transform = options.transform
  if (typeof options?.flush === 'function') this._flush = options.flush
}
inherits(Transform, Duplex)
Object.assign(Transform.prototype, {
  _transform() { throw coded('ERR_METHOD_NOT_IMPLEMENTED', 'The _transform() method is not implemented') },
  _write(chunk, encoding, callback) {
    this._transform(chunk, encoding, (error, value) => {
      if (error) return callback(error)
      if (value !== undefined && value !== null) this.push(value)
      if (this._readableState.length < this._readableState.highWaterMark) callback()
      else this._held = callback // until some of it has been read
    })
  },
  _read() {
    const held = this._held
    this._held = undefined
    held?.()
  },
  _final(callback) {
    if (!this._flush) { this.push(null); return callback() }
    this._flush((error, value) => {
      if (error) return callback(error)
      if (value !== undefined && value !== null) this.push(value)
      this.push(null)
      callback()
    })
  },
})

function PassThrough(options) {
  if (!(this instanceof PassThrough)) return new PassThrough(options)
  Transform.call(this, options)
}
inherits(PassThrough, Transform)
PassThrough.prototype._transform = (chunk, encoding, callback) => callback(null, chunk)

// ----- the end of a stream -----
/** Calls back once, when `stream` has ended and finished, failed, or closed before that. */
function finished(stream, options, callback) {
  if (typeof options === 'function') { callback = options; options = {} }
  let read = options?.readable !== false && (stream._readableState ? !stream._readableState.endEmitted : !stream._writableState && typeof stream.pipe === 'function' && typeof stream.write !== 'function' && !stream.ended)
  let write = options?.writable !== false && !isStdio(stream) && (stream._writableState ? !stream._writableState.finished : !stream._readableState && typeof stream.write === 'function')
  let over = false
  const done = error => {
    if (over) return
    over = true
    off()
    callback.call(stream, error)
  }
  const step = () => { if (!read && !write) done() }
  const events = {
    end() { read = false; step() }, finish() { write = false; step() }, error: error => done(error),
    close() { done(stream.errored ?? (read || write ? prematureClose() : undefined)) },
  }
  const off = () => { for (const name of Object.keys(events)) stream.off(name, events[name]) }
  for (const name of Object.keys(events)) stream.on(name, events[name])
  if (stream.closed || !read && !write) process.nextTick(() => events.close())
  return off
}
function pipeline(...parts) {
  const callback = parts.pop()
  if (Array.isArray(parts[0]) && parts.length === 1) parts = parts[0]
  const last = parts.at(-1), options = !isStream(last) && typeof last === 'object' && !last[Symbol.asyncIterator] && !last[Symbol.iterator] ? parts.pop() : {}
  if (parts.length < 2) throw coded('ERR_MISSING_ARGS', 'The "streams" argument must be specified', TypeError)
  const streams = []
  let left = 0, over = false, value
  const done = error => {
    if (over || !error && --left > 0) return
    over = true
    if (error) for (const stream of streams) if (!isStdio(stream) && !stream.destroyed) { stream.on('error', () => {}); stream.destroy?.(error) }
    process.nextTick(callback, error, value)
  }
  const watch = (stream, side) => { streams.push(stream); left++; finished(stream, side, done); return stream }
  let from
  parts.forEach((part, i) => {
    const first = i === 0, end = i === parts.length - 1
    if (typeof part === 'function') {
      const made = first ? part({ signal: options.signal }) : part(from, { signal: options.signal })
      if (end && typeof made?.then === 'function') {
        left++
        made.then(result => { value = result; done() }, done)
        from = made
      } else from = isStream(made) ? watch(made) : watch(Readable.from(made))
      return
    }
    if (first) { from = watch(isStream(part) ? part : Readable.from(part), { writable: false }); return }
    watch(part, end ? { readable: false } : {})
    from.pipe(part, { end: options.end !== false || !end })
    from = part
  })
  options.signal?.addEventListener('abort', () => done(aborted(options.signal)), { once: true })
  return from
}
/** One Duplex of several streams, functions or iterables: written to the first, read from the last. */
function compose(...parts) {
  const streams = parts.map((part, i) => {
    if (isStream(part)) return part
    if (typeof part !== 'function') return Readable.from(part)
    const input = new PassThrough({ objectMode: true }), output = Readable.from(part(input))
    return Object.assign(input, { _output: output, _index: i })
  })
  const first = streams[0], end = streams.at(-1)._output ?? streams.at(-1)
  for (let i = 1; i < streams.length; i++) (streams[i - 1]._output ?? streams[i - 1]).pipe(streams[i])
  const both = new Duplex({ objectMode: true,
    write(chunk, encoding, done) { if (first.write(chunk, encoding)) done(); else first.once('drain', done) },
    final(done) { first.end(); done() }, read() { end.resume?.() } })
  for (const stream of streams) for (const s of [stream, stream._output]) s?.on('error', error => both.destroy(error))
  if (typeof end.on === 'function' && end._readableState) { end.on('data', chunk => { if (!both.push(chunk)) end.pause() }); end.on('end', () => both.push(null)) } else both.push(null)
  return both
}
const between = name => (...args) => load('webstreams').between[name](...args)
Object.assign(Readable, { toWeb: between('readableToWeb'), fromWeb: between('readableFromWeb') })
Object.assign(Writable, { toWeb: between('writableToWeb'), fromWeb: between('writableFromWeb') })
Duplex.toWeb = between('toWeb')
Duplex.fromWeb = ({ readable, writable }, options) => compose(Writable.fromWeb(writable, options), Readable.fromWeb(readable, options))
Duplex.from = source => {
  if (isStream(source)) return source
  if (typeof source === 'function') return compose(source)
  if (source?.readable && source?.writable) { const both = new Duplex({ objectMode: true, write(c, e, done) { source.writable.write(c, e, done) }, final(done) { source.writable.end(done) }, read() { source.readable.resume() } }); source.readable.on('data', c => { if (!both.push(c)) source.readable.pause() }); source.readable.on('end', () => both.push(null)); return both }
  const from = Readable.from(typeof source?.then === 'function' ? (async function* () { yield await source })() : source)
  return Object.assign(new Duplex({ objectMode: true, write(_c, _e, done) { done() }, read() { from.resume() } }), {}).on('newListener', function start() { this.off('newListener', start); from.on('data', c => { if (!this.push(c)) from.pause() }); from.on('end', () => this.push(null)) })
}
function duplexPair(options) {
  let a, b
  const side = other => new Duplex({ ...options, read() { const held = this._held; this._held = null; held?.() }, write(chunk, _e, done) { const to = other(); if (to.push(chunk)) done(); else to._held = done }, final(done) { other().push(null); done() } })
  a = side(() => b); b = side(() => a)
  return [a, b]
}
const promises = {
  finished: (stream, options) => new Promise((resolve, reject) => finished(stream, options ?? {}, error => error ? reject(error) : resolve())),
  pipeline: (...parts) => new Promise((resolve, reject) => pipeline(...parts, (error, value) => error ? reject(error) : resolve(value))),
}
const bytesOf = async source => { const all = []; for await (const chunk of source) all.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk); return Buffer.concat(all) }
const consumers = {
  buffer: bytesOf,
  text: async source => (await bytesOf(source)).toString(),
  json: async source => JSON.parse((await bytesOf(source)).toString()),
  arrayBuffer: async source => Uint8Array.from(await bytesOf(source)).buffer,
  array: async source => { const all = []; for await (const chunk of source) all.push(chunk); return all },
}

module.exports = Object.assign(Stream, {
  Stream, Readable, Writable, Duplex, Transform, PassThrough, finished, pipeline, promises, consumers,
  addAbortSignal: (signal, stream) => { signal.addEventListener('abort', () => stream.destroy(aborted(signal)), { once: true }); return stream },
  getDefaultHighWaterMark: objects => objects ? OBJECTS : HIGH_WATER_MARK,
  compose, duplexPair, isDestroyed: stream => Boolean(stream.destroyed), isDisturbed: stream => Boolean(stream._disturbed ?? stream.readableDidRead), isWritable: stream => stream.writable === true,
  destroy: (stream, error) => stream.destroy(error), setDefaultHighWaterMark() {}, _isUint8Array: v => v instanceof Uint8Array, _uint8ArrayToBuffer: v => Buffer.from(v.buffer, v.byteOffset, v.byteLength),
  isReadable: stream => stream.readable === true, isErrored: stream => Boolean(stream.errored),
})
