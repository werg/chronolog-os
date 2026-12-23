// SPDX-License-Identifier: MIT
// node:zlib over the engine's zlib: gzip, deflate and raw deflate. Brotli and Zstandard are not in it.
const { Buffer } = load('buffer')
const { Transform } = load('stream')
const C = {
  Z_NO_FLUSH: 0, Z_PARTIAL_FLUSH: 1, Z_SYNC_FLUSH: 2, Z_FULL_FLUSH: 3, Z_FINISH: 4, Z_BLOCK: 5, Z_OK: 0, Z_STREAM_END: 1, Z_NEED_DICT: 2,
  Z_ERRNO: -1, Z_STREAM_ERROR: -2, Z_DATA_ERROR: -3, Z_MEM_ERROR: -4, Z_BUF_ERROR: -5, Z_VERSION_ERROR: -6,
  Z_NO_COMPRESSION: 0, Z_BEST_SPEED: 1, Z_BEST_COMPRESSION: 9, Z_DEFAULT_COMPRESSION: -1, Z_FILTERED: 1, Z_HUFFMAN_ONLY: 2, Z_RLE: 3, Z_FIXED: 4, Z_DEFAULT_STRATEGY: 0,
  ZLIB_VERNUM: 4880, DEFLATE: 1, INFLATE: 2, GZIP: 3, GUNZIP: 4, DEFLATERAW: 5, INFLATERAW: 6, UNZIP: 7,
  Z_MIN_WINDOWBITS: 8, Z_MAX_WINDOWBITS: 15, Z_DEFAULT_WINDOWBITS: 15, Z_MIN_CHUNK: 64, Z_MAX_CHUNK: Infinity, Z_DEFAULT_CHUNK: 16384,
  Z_MIN_MEMLEVEL: 1, Z_MAX_MEMLEVEL: 9, Z_DEFAULT_MEMLEVEL: 8, Z_MIN_LEVEL: -1, Z_MAX_LEVEL: 9, Z_DEFAULT_LEVEL: -1,
}
const CODES = { 0: 'Z_OK', 1: 'Z_STREAM_END', 2: 'Z_NEED_DICT', '-1': 'Z_ERRNO', '-2': 'Z_STREAM_ERROR', '-3': 'Z_DATA_ERROR', '-4': 'Z_MEM_ERROR', '-5': 'Z_BUF_ERROR', '-6': 'Z_VERSION_ERROR' }
const MESSAGES = { 2: 'Missing dictionary', '-2': 'stream error', '-3': 'incorrect data', '-5': 'unexpected end of file' }
const failure = (rc, message) => Object.assign(new Error(message ?? MESSAGES[rc] ?? 'zlib error'), { errno: rc, code: CODES[rc] ?? 'Z_ERRNO' })
const bytesOf = data => {
  if (typeof data === 'string') return Buffer.from(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  throw Object.assign(new TypeError('The "buffer" argument must be of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer'), { code: 'ERR_INVALID_ARG_TYPE' })
}
const option = (options, name, fallback, low, high) => {
  const value = options?.[name]
  if (value === undefined || Number.isNaN(value)) return fallback
  if (typeof value !== 'number') throw Object.assign(new TypeError(`The "options.${name}" property must be of type number`), { code: 'ERR_INVALID_ARG_TYPE' })
  if (value < low || value > high) throw Object.assign(new RangeError(`The value of "options.${name}" is out of range. It must be >= ${low} and <= ${high}. Received ${value}`), { code: 'ERR_OUT_OF_RANGE' })
  return value
}
// Each kind: whether it unpacks, and its window bits as zlib reads them
const KINDS = { Deflate: [0, w => w], Inflate: [1, w => w], Gzip: [0, w => w + 16], Gunzip: [1, w => w + 16], DeflateRaw: [0, w => -Math.max(w, 9)], InflateRaw: [1, w => -w], Unzip: [1, w => w + 32] }

/** One stream of the engine's: `run(bytes, flush)` gives what comes out. */
class Codec {
  constructor(kind, options) {
    const [unpacks, bits] = KINDS[kind]
    this.members = kind === 'Gunzip' || kind === 'Unzip'
    this.unpacks = unpacks
    this.ended = false
    this.started = false
    const id = native.flateOpen(unpacks, option(options, 'level', -1, -1, 9), bits(option(options, 'windowBits', 15, unpacks ? 0 : 8, 15) || 15),
      option(options, 'memLevel', 8, 1, 9), option(options, 'strategy', 0, 0, 4), options?.dictionary === undefined ? undefined : bytesOf(options.dictionary))
    if (id < 0) throw failure(id)
    this.id = id
    this.limit = option(options, 'maxOutputLength', Infinity, 1, Infinity)
    this.made = 0
  }
  run(bytes, flush) {
    const out = []
    while (!this.ended && !(this.unpacks && !bytes.length)) {
      const [data, rc, taken, message] = native.flateRun(this.id, bytes, flush)
      if (taken || data.byteLength) this.started = true
      if (rc < 0 && rc !== -5 || rc === 2) throw failure(rc, message)
      this.made += data.byteLength
      if (this.made > this.limit) throw Object.assign(new RangeError(`Cannot create a Buffer larger than ${this.limit} bytes`), { code: 'ERR_BUFFER_TOO_LARGE' })
      if (data.byteLength) out.push(Buffer.from(data))
      bytes = bytes.subarray(taken)
      if (rc !== 1) break
      // A gzip file may be several, one after another
      if (this.members && bytes[0] === 0x1f && (bytes.length < 2 || bytes[1] === 0x8b)) native.flateReset(this.id)
      else this.ended = true
    }
    return out.length === 1 ? out[0] : Buffer.concat(out)
  }
  close() { if (this.id >= 0) native.flateClose(this.id); this.id = -1 }
}

function Zlib(kind, options = {}) {
  Transform.call(this, { ...options, transform: undefined, flush: undefined })
  this._codec = new Codec(kind, options)
  this._finish = options?.finishFlush ?? C.Z_FINISH
  this._flushFlag = options?.flush ?? C.Z_NO_FLUSH
  this.bytesWritten = 0
}
Object.setPrototypeOf(Zlib.prototype, Transform.prototype)
Object.setPrototypeOf(Zlib, Transform)
Object.assign(Zlib.prototype, {
  _transform(chunk, _encoding, done) {
    let out
    try { out = this._codec.run(chunk, this._flushFlag) } catch (error) { return done(error) }
    this.bytesWritten += chunk.length
    done(null, out.length ? out : undefined)
  },
  _flush(done) {
    const codec = this._codec
    let out
    try {
      out = codec.unpacks ? null : codec.run(new Uint8Array(0), C.Z_FINISH)
      if (codec.unpacks && !codec.ended && codec.started && this._finish === C.Z_FINISH) throw failure(-5)
    } catch (error) { return done(error) }
    codec.close()
    done(null, out?.length ? out : undefined)
  },
  flush(kind, done) {
    if (typeof kind === 'function') { done = kind; kind = undefined }
    const run = () => {
      try { const out = this._codec.run(new Uint8Array(0), kind ?? C.Z_FULL_FLUSH); if (out.length) this.push(out) } catch (error) { this.destroy(error); return }
      if (done) process.nextTick(done)
    }
    if (this.writableLength) this.once('drain', run); else run()
  },
  params(_level, _strategy, done) { if (done) process.nextTick(done) },
  reset() { if (this._codec.id >= 0) native.flateReset(this._codec.id); this._codec.ended = this._codec.started = false },
  close(done) { if (done) process.nextTick(done); this.destroy() },
  _destroy(error, done) { this._codec.close(); done(error) },
})

const all = {}
for (const kind of Object.keys(KINDS)) {
  const Stream = { [kind]: function (options) { if (!(this instanceof Stream)) return new Stream(options); Zlib.call(this, kind, options) } }[kind]
  Object.setPrototypeOf(Stream.prototype, Zlib.prototype)
  Object.setPrototypeOf(Stream, Zlib)
  const name = kind[0].toLowerCase() + kind.slice(1)
  const sync = (data, options) => {
    const codec = new Codec(kind, options)
    try {
      const out = codec.run(bytesOf(data), codec.unpacks ? options?.finishFlush ?? C.Z_SYNC_FLUSH : C.Z_FINISH)
      if (codec.unpacks && !codec.ended && (options?.finishFlush ?? C.Z_FINISH) === C.Z_FINISH) throw failure(-5)
      return options?.info ? { buffer: out, engine: { bytesWritten: bytesOf(data).length } } : out
    } finally { codec.close() }
  }
  all[kind] = Stream
  all['create' + kind] = options => new Stream(options)
  all[name + 'Sync'] = sync
  all[name] = Object.defineProperty((data, options, done) => {
    if (typeof options === 'function') { done = options; options = {} }
    if (typeof done !== 'function') throw Object.assign(new TypeError('The "callback" argument must be of type function'), { code: 'ERR_INVALID_ARG_TYPE' })
    const bytes = bytesOf(data)
    setImmediate(() => { let out; try { out = sync(bytes, options) } catch (error) { return done(error) } done(null, out) })
  }, 'name', { value: name })
}
for (const [prefix, stem] of [['Brotli', 'brotli'], ['Zstd', 'zstd']]) {
  const absent = () => { throw Object.assign(new Error(`This sandbox's node has no ${prefix}: use gzip or deflate`), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' }) }
  for (const name of [stem + 'Compress', stem + 'Decompress']) all[name] = all[name + 'Sync'] = absent
  for (const name of [prefix + 'Compress', prefix + 'Decompress']) { all[name] = class { constructor() { absent() } }; all['create' + name] = absent }
}
Object.assign(C, { BROTLI_DECODE: 8, BROTLI_ENCODE: 9, BROTLI_OPERATION_PROCESS: 0, BROTLI_OPERATION_FLUSH: 1, BROTLI_OPERATION_FINISH: 2, BROTLI_PARAM_MODE: 0, BROTLI_MODE_GENERIC: 0,
  BROTLI_MODE_TEXT: 1, BROTLI_PARAM_QUALITY: 1, BROTLI_PARAM_LGWIN: 2, BROTLI_PARAM_SIZE_HINT: 5, BROTLI_MIN_QUALITY: 0, BROTLI_MAX_QUALITY: 11, BROTLI_DEFAULT_QUALITY: 11 })
Object.freeze(C)
Object.assign(exports, C, all, { constants: C, codes: Object.freeze(Object.fromEntries(Object.entries(CODES).flatMap(([n, name]) => [[n, name], [name, Number(n)]]))),
  crc32: (data, seed = 0) => native.crc32(bytesOf(data), seed) })
