// SPDX-License-Identifier: MIT
// Buffer, Blob, atob and btoa.
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const toBase64 = (bytes, url) => {
  const alphabet = url ? B64.slice(0, 62) + '-_' : B64
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const n = bytes[i] << 16 | (bytes[i + 1] ?? 0) << 8 | (bytes[i + 2] ?? 0)
    const chars = Math.min(4, Math.ceil((bytes.length - i) * 8 / 6))
    for (let j = 0; j < 4; j++) out += j < chars ? alphabet[n >> (18 - 6 * j) & 63] : url ? '' : '='
  }
  return out
}
const fromBase64 = text => {
  const clean = text.split('=')[0].replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '')
  const out = new Uint8Array(clean.length * 3 >> 2)
  let bits = 0, have = 0, at = 0
  for (const c of clean) {
    bits = (bits << 6 | B64.indexOf(c)) & 0xffffff
    have += 6
    if (have >= 8) { have -= 8; out[at++] = bits >> have }
  }
  return out
}
const hexDigits = bytes => { let out = ''; for (const b of bytes) out += (b < 16 ? '0' : '') + b.toString(16); return out }
const kinds = { utf8: 'utf8', 'utf-8': 'utf8', hex: 'hex', base64: 'base64', base64url: 'base64url', latin1: 'latin1', binary: 'latin1', ascii: 'ascii', ucs2: 'utf16le', 'ucs-2': 'utf16le', utf16le: 'utf16le', 'utf-16le': 'utf16le' }
const kindOf = encoding => {
  const kind = kinds[String(encoding ?? 'utf8').toLowerCase()]
  if (!kind) throw Object.assign(new TypeError(`Unknown encoding: ${encoding}`), { code: 'ERR_UNKNOWN_ENCODING' })
  return kind
}
function bytesOf(text, encoding) {
  switch (kindOf(encoding)) {
    case 'utf8': return new Uint8Array(native.encode(text))
    case 'hex': {
      const pairs = []
      for (let i = 0; i + 1 < text.length; i += 2) {
        const n = Number('0x' + text[i] + text[i + 1])
        if (Number.isNaN(n)) break
        pairs.push(n)
      }
      return Uint8Array.from(pairs)
    }
    case 'base64': case 'base64url': return fromBase64(text)
    case 'latin1': case 'ascii': return Uint8Array.from({ length: text.length }, (_, i) => text.charCodeAt(i))
    case 'utf16le': return new Uint8Array(Uint16Array.from({ length: text.length }, (_, i) => text.charCodeAt(i)).buffer)
  }
}
const chars = bytes => { let out = ''; for (let i = 0; i < bytes.length; i += 4096) out += String.fromCharCode(...bytes.subarray(i, i + 4096)); return out }
const range = (value, at, length) => {
  if (at < 0 || at + length > value.length || !Number.isInteger(at)) throw Object.assign(new RangeError(`The value of "offset" is out of range. Received ${at}`), { code: 'ERR_OUT_OF_RANGE' })
}

/** `Buffer(…)` and `new Buffer(…)`, as old packages still write them, and what a typed array's own methods make. */
function Buffer(value, offset, length) { return typeof value === 'number' ? new Bytes(value) : Buffer.from(value, offset, length) }
const sizeOf = size => {
  if (typeof size !== 'number') throw Object.assign(new TypeError(`The "size" argument must be of type number. Received ${load('inspect').inspect(size)}`), { code: 'ERR_INVALID_ARG_TYPE' })
  if (!(size >= 0 && size <= 2 ** 31 - 1)) throw Object.assign(new RangeError(`The value of "size" is out of range. It must be >= 0 && <= 2147483647. Received ${size}`), { code: 'ERR_OUT_OF_RANGE' })
  return size
}
class Bytes extends Uint8Array {
  static alloc(size, fill = 0, encoding) { const out = new Bytes(sizeOf(size)); if (fill !== 0) out.fill(fill, 0, size, encoding); return out }
  static allocUnsafe(size) { return new Bytes(sizeOf(size)) }
  static allocUnsafeSlow(size) { return new Bytes(sizeOf(size)) }
  static from(value, offset, length) {
    if (typeof value === 'string') { const b = bytesOf(value, offset); return new Bytes(b.buffer, b.byteOffset, b.length) }
    if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) return new Bytes(value, offset ?? 0, length ?? value.byteLength - (offset ?? 0))
    if (value && value.type === 'Buffer' && Array.isArray(value.data)) value = value.data
    if (value === null || typeof value !== 'object') throw Object.assign(new TypeError('The first argument must be of type string or an instance of Buffer, ArrayBuffer, or Array or an Array-like Object'), { code: 'ERR_INVALID_ARG_TYPE' })
    if (typeof value.valueOf === 'function' && value.valueOf() !== value && value.valueOf() !== null) return Buffer.from(value.valueOf(), offset, length)
    if (typeof value[Symbol.toPrimitive] === 'function') return Buffer.from(value[Symbol.toPrimitive]('string'), offset)
    const out = new Bytes(value.length ?? 0)
    for (let i = 0; i < out.length; i++) out[i] = value[i]
    return out
  }
  static isBuffer(b) { return b instanceof Bytes }
  static copyBytesFrom(view, offset = 0, length = view.length - offset) { const part = view.subarray(offset, offset + length); return Buffer.from(new Uint8Array(part.buffer, part.byteOffset, part.byteLength)) }
  static isEncoding(e) { return Object.hasOwn(kinds, String(e).toLowerCase()) }
  static byteLength(value, encoding) { return typeof value === 'string' ? bytesOf(value, encoding).length : value.byteLength }
  static compare(a, b) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
    return Math.sign(a.length - b.length)
  }
  static concat(list, total) {
    total ??= list.reduce((n, b) => n + b.length, 0)
    const out = new Bytes(total)
    let at = 0
    for (const item of list) {
      if (at >= total) break
      const piece = item.subarray(0, total - at)
      out.set(piece, at)
      at += piece.length
    }
    return out
  }
  toString(encoding, start = 0, end = this.length) {
    const view = start === 0 && end === this.length ? this : this.subarray(start, end)
    switch (kindOf(encoding)) {
      case 'utf8': return native.decode(view)
      case 'hex': return hexDigits(view)
      case 'base64': return toBase64(view, false)
      case 'base64url': return toBase64(view, true)
      case 'latin1': return chars(view)
      case 'ascii': return chars(view.map(b => b & 127))
      case 'utf16le': { let out = ''; for (let i = 0; i + 1 < view.length; i += 2) out += String.fromCharCode(view[i] | view[i + 1] << 8); return out }
    }
  }
  toJSON() { return { type: 'Buffer', data: Array.from(this) } }
  slice(start, end) { return this.subarray(start, end) }
  equals(other) { return Buffer.compare(this, other) === 0 }
  compare(other, start = 0, end = other.length, from = 0, to = this.length) { return Buffer.compare(this.subarray(from, to), other.subarray(start, end)) }
  copy(target, targetStart = 0, start = 0, end = this.length) {
    const piece = this.subarray(start, Math.min(end, start + target.length - targetStart))
    target.set(piece, targetStart)
    return piece.length
  }
  write(text, offset = 0, length, encoding) {
    if (typeof offset === 'string') { encoding = offset; offset = 0 }
    else if (typeof length === 'string') { encoding = length; length = undefined }
    const b = bytesOf(text, encoding).subarray(0, Math.min(length ?? Infinity, this.length - offset))
    this.set(b, offset)
    return b.length
  }
  fill(value, start = 0, end = this.length, encoding) {
    if (typeof start === 'string') { encoding = start; start = 0 }
    if (typeof value !== 'string' && !(value instanceof Uint8Array)) return super.fill(value & 255, start, end)
    const pattern = typeof value === 'string' ? bytesOf(value, encoding) : value
    for (let i = start; i < end; i++) this[i] = pattern.length ? pattern[(i - start) % pattern.length] : 0
    return this
  }
  indexOf(value, offset = 0, encoding) {
    if (typeof value === 'number') return super.indexOf(value & 255, offset)
    const needle = typeof value === 'string' ? bytesOf(value, typeof offset === 'string' ? offset : encoding) : value
    let at = typeof offset === 'number' ? (offset < 0 ? Math.max(0, this.length + offset) : offset) : 0
    for (; at + needle.length <= this.length; at++) {
      let same = true
      for (let i = 0; same && i < needle.length; i++) same = this[at + i] === needle[i]
      if (same) return at
    }
    return -1
  }
  lastIndexOf(value, offset = this.length, encoding) {
    if (typeof value === 'number') return super.lastIndexOf(value & 255, offset)
    const needle = typeof value === 'string' ? bytesOf(value, typeof offset === 'string' ? offset : encoding) : value
    let at = typeof offset === 'number' ? (offset < 0 ? this.length + offset : offset) : this.length
    for (at = Math.min(at, this.length - needle.length); at >= 0; at--) {
      let same = true
      for (let i = 0; same && i < needle.length; i++) same = this[at + i] === needle[i]
      if (same) return at
    }
    return -1
  }
  toLocaleString(encoding, start, end) { return this.toString(encoding, start, end) }
  get parent() { return this.buffer }
  get offset() { return this.byteOffset }
  readUIntLE(offset, size) { range(this, offset, size); let out = 0; for (let i = size - 1; i >= 0; i--) out = out * 256 + this[offset + i]; return out }
  readUIntBE(offset, size) { range(this, offset, size); let out = 0; for (let i = 0; i < size; i++) out = out * 256 + this[offset + i]; return out }
  readIntLE(offset, size) { const n = this.readUIntLE(offset, size); return n >= 2 ** (8 * size - 1) ? n - 2 ** (8 * size) : n }
  readIntBE(offset, size) { const n = this.readUIntBE(offset, size); return n >= 2 ** (8 * size - 1) ? n - 2 ** (8 * size) : n }
  writeUIntLE(value, offset, size) { range(this, offset, size); if (value < 0) value += 2 ** (8 * size); for (let i = 0; i < size; i++) { this[offset + i] = value % 256; value = Math.floor(value / 256) } return offset + size }
  writeUIntBE(value, offset, size) { range(this, offset, size); if (value < 0) value += 2 ** (8 * size); for (let i = size - 1; i >= 0; i--) { this[offset + i] = value % 256; value = Math.floor(value / 256) } return offset + size }
  writeIntLE(value, offset, size) { return this.writeUIntLE(value, offset, size) }
  writeIntBE(value, offset, size) { return this.writeUIntBE(value, offset, size) }
  includes(value, offset, encoding) { return this.indexOf(value, offset, encoding) !== -1 }
  swap16() { return this._swap(2) }
  swap32() { return this._swap(4) }
  swap64() { return this._swap(8) }
  _swap(size) {
    if (this.length % size) throw Object.assign(new RangeError(`Buffer size must be a multiple of ${size * 8}-bits`), { code: 'ERR_INVALID_BUFFER_SIZE' })
    for (let i = 0; i < this.length; i += size) this.subarray(i, i + size).reverse()
    return this
  }
}
for (const name of Object.getOwnPropertyNames(Bytes)) if (typeof Bytes[name] === 'function' && name !== 'prototype') Object.defineProperty(Buffer, name, { configurable: true, writable: true, enumerable: true, value: Bytes[name] })
Object.setPrototypeOf(Buffer, Uint8Array)
Buffer.prototype = Bytes.prototype
Buffer.poolSize = 8192
Object.defineProperty(Bytes.prototype, 'constructor', { configurable: true, writable: true, value: Buffer })
Object.defineProperty(Buffer, Symbol.species, { configurable: true, get: () => Bytes })
for (const kind of ['utf8', 'hex', 'base64', 'base64url', 'latin1', 'ascii', 'ucs2']) {
  Bytes.prototype[kind + 'Slice'] = function (start, end) { return this.toString(kind, start, end) }
  Bytes.prototype[kind + 'Write'] = function (text, offset, length) { return this.write(text, offset, length, kind) }
}
const view = b => new DataView(b.buffer, b.byteOffset, b.byteLength)
for (const [name, method, size] of [['UInt8', 'Uint8', 1], ['Int8', 'Int8', 1], ['UInt16', 'Uint16', 2], ['Int16', 'Int16', 2], ['UInt32', 'Uint32', 4], ['Int32', 'Int32', 4],
  ['Float', 'Float32', 4], ['Double', 'Float64', 8], ['BigUInt64', 'BigUint64', 8], ['BigInt64', 'BigInt64', 8]]) {
  for (const [suffix, little] of size === 1 ? [['', true]] : [['LE', true], ['BE', false]]) {
    Buffer.prototype['read' + name + suffix] = function (offset = 0) { range(this, offset, size); return view(this)['get' + method](offset, little) }
    if (name.startsWith('UInt') || name.startsWith('BigUInt')) for (const verb of ['read', 'write']) Object.defineProperty(Buffer.prototype, verb + name.replace('UInt', 'Uint') + suffix, { configurable: true, get() { return this[verb + name + suffix] } })
    Buffer.prototype['write' + name + suffix] = function (value, offset = 0) { range(this, offset, size); view(this)['set' + method](offset, value, little); return offset + size }
  }
}

class Blob {
  #bytes
  constructor(parts = [], options = {}) {
    this.#bytes = Buffer.concat(Array.from(parts, p => typeof p === 'string' ? Buffer.from(p) : p instanceof Blob ? p.#bytes : Buffer.from(p.buffer ?? p)))
    this.type = String(options.type ?? '').toLowerCase()
  }
  get size() { return this.#bytes.length }
  async text() { return this.#bytes.toString() }
  async arrayBuffer() { return this.#bytes.slice().buffer }
  async bytes() { return new Uint8Array(this.#bytes) }
  slice(start, end, type) { return new Blob([this.#bytes.subarray(start, end)], { type }) }
  stream() { const bytes = this.#bytes; return load('webstreams').ReadableStream.from((function* () { if (bytes.length) yield new Uint8Array(bytes) })()) }
}
class File extends Blob {
  constructor(parts, name, options = {}) { super(parts, options); this.name = String(name); this.lastModified = options.lastModified ?? Date.now() }
}
const invalid = () => Object.assign(new Error('Invalid character'), { name: 'InvalidCharacterError' })
Object.assign(exports, {
  Buffer, Blob, File, SlowBuffer: Buffer, INSPECT_MAX_BYTES: 50, kStringMaxLength: 2 ** 28, resolveObjectURL: () => undefined,
  isUtf8: bytes => { const text = native.decode(bytes), back = new Uint8Array(native.encode(text)); return back.length === bytes.byteLength && Buffer.compare(back, Buffer.from(bytes.buffer ?? bytes, bytes.byteOffset, bytes.byteLength)) === 0 },
  isAscii: bytes => Buffer.from(bytes.buffer ?? bytes, bytes.byteOffset, bytes.byteLength).every(b => b < 128),
  transcode: (bytes, from, to) => Buffer.from(Buffer.from(bytes).toString(from), to),
  kMaxLength: 2 ** 31 - 1, constants: { MAX_LENGTH: 2 ** 31 - 1, MAX_STRING_LENGTH: 2 ** 28 },
  atob(text) {
    const clean = String(text).replace(/[\t\n\f\r ]/g, '')
    if (clean.length % 4 === 1 || /[^A-Za-z0-9+/=]/.test(clean)) throw invalid()
    return chars(fromBase64(clean))
  },
  btoa(text) {
    const s = String(text)
    if (/[^\x00-\xff]/.test(s)) throw invalid()
    return toBase64(bytesOf(s, 'latin1'), false)
  },
})
