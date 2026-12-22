//! Bytes for code that runs in the reducer sandbox: no TextEncoder, Buffer or atob there.

const CHUNK = 4096

const HAS_BUFFER = typeof Buffer === 'function'
const TEXT_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null
const TEXT_DECODER = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null

/** @param {string} s */
export function utf8Encode(s) {
  if (TEXT_ENCODER !== null) return TEXT_ENCODER.encode(s)
  const len = s.length
  const out = new Uint8Array(len * 3)
  let o = 0
  for (let i = 0; i < len; i++) {
    let c = s.charCodeAt(i)
    if (c < 0x80) {
      out[o++] = c
      continue
    }
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const d = s.charCodeAt(i + 1)
      if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++ }
    }
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd
    if (c < 0x800) {
      out[o++] = 0xc0 | (c >> 6)
      out[o++] = 0x80 | (c & 63)
    } else if (c < 0x10000) {
      out[o++] = 0xe0 | (c >> 12)
      out[o++] = 0x80 | ((c >> 6) & 63)
      out[o++] = 0x80 | (c & 63)
    } else {
      out[o++] = 0xf0 | (c >> 18)
      out[o++] = 0x80 | ((c >> 12) & 63)
      out[o++] = 0x80 | ((c >> 6) & 63)
      out[o++] = 0x80 | (c & 63)
    }
  }
  return out.subarray(0, o)
}

/**
 * Lenient UTF-8 decoding: a malformed sequence is U+FFFD, as TextDecoder does.
 * @param {Uint8Array} b
 */
export function utf8Decode(b) {
  const len = b.length
  if (len === 0) return ''
  if (TEXT_DECODER !== null) return TEXT_DECODER.decode(b)
  const codes = new Array(Math.min(len, CHUNK))
  let ci = 0
  let s = ''
  for (let i = 0; i < len;) {
    const c = b[i]
    if (c < 0x80) {
      codes[ci++] = c
      i += 1
    } else {
      let cp = 0xfffd
      let n = 1
      if (c >= 0xc2 && c < 0xe0 && i + 1 < len && (b[i + 1] & 0xc0) === 0x80) {
        cp = ((c & 31) << 6) | (b[i + 1] & 63)
        n = 2
      } else if (c >= 0xe0 && c < 0xf0 && i + 2 < len && (b[i + 1] & 0xc0) === 0x80 && (b[i + 2] & 0xc0) === 0x80) {
        const v = ((c & 15) << 12) | ((b[i + 1] & 63) << 6) | (b[i + 2] & 63)
        if (v >= 0x800 && (v < 0xd800 || v > 0xdfff)) { cp = v; n = 3 }
      } else if (c >= 0xf0 && c < 0xf5 && i + 3 < len && (b[i + 1] & 0xc0) === 0x80 && (b[i + 2] & 0xc0) === 0x80 && (b[i + 3] & 0xc0) === 0x80) {
        const v = ((c & 7) << 18) | ((b[i + 1] & 63) << 12) | ((b[i + 2] & 63) << 6) | (b[i + 3] & 63)
        if (v >= 0x10000 && v <= 0x10ffff) { cp = v; n = 4 }
      }
      if (cp <= 0xffff) {
        codes[ci++] = cp
      } else {
        const u = cp - 0x10000
        if (ci + 2 > CHUNK) {
          s += String.fromCharCode.apply(null, ci === codes.length ? codes : codes.slice(0, ci))
          ci = 0
        }
        codes[ci++] = 0xd800 + (u >> 10)
        codes[ci++] = 0xdc00 + (u & 0x3ff)
      }
      i += n
    }
    if (ci >= CHUNK) {
      s += String.fromCharCode.apply(null, codes)
      ci = 0
    }
  }
  if (ci > 0) s += String.fromCharCode.apply(null, ci === codes.length ? codes : codes.slice(0, ci))
  return s
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_CODES = (() => { const a = new Uint8Array(64); for (let i = 0; i < 64; i++) a[i] = B64.charCodeAt(i); return a })()
const B64_INDEX = (() => { const t = new Int16Array(256).fill(-1); for (let i = 0; i < 64; i++) t[B64.charCodeAt(i)] = i; return t })()

/** @param {Uint8Array} b */
export function base64Encode(b) {
  const len = b.length
  if (len === 0) return ''
  if (HAS_BUFFER) return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('base64')
  const codes = new Array(Math.min(((len + 2) / 3 | 0) * 4, CHUNK))
  let ci = 0
  let s = ''
  let i = 0
  for (; i + 2 < len; i += 3) {
    const n = (b[i] << 16) | (b[i + 1] << 8) | b[i + 2]
    codes[ci++] = B64_CODES[n >> 18]
    codes[ci++] = B64_CODES[(n >> 12) & 63]
    codes[ci++] = B64_CODES[(n >> 6) & 63]
    codes[ci++] = B64_CODES[n & 63]
    if (ci >= CHUNK) {
      s += String.fromCharCode.apply(null, codes)
      ci = 0
    }
  }
  if (i < len) {
    const n = (b[i] << 16) | ((i + 1 < len ? b[i + 1] : 0) << 8)
    codes[ci++] = B64_CODES[n >> 18]
    codes[ci++] = B64_CODES[(n >> 12) & 63]
    codes[ci++] = i + 1 < len ? B64_CODES[(n >> 6) & 63] : 61
    codes[ci++] = 61
  }
  if (ci > 0) s += String.fromCharCode.apply(null, ci === codes.length ? codes : codes.slice(0, ci))
  return s
}

/** @param {string} s */
export function base64Decode(s) {
  let end = s.length
  while (end > 0 && s.charCodeAt(end - 1) === 61) end--
  if (HAS_BUFFER && end >= 64) {
    for (let i = 0; i < end; i++) {
      if (B64_INDEX[s.charCodeAt(i)] < 0) throw new Error('BASE64_INVALID')
    }
    const buf = Buffer.from(s, 'base64')
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  const out = new Uint8Array(Math.floor(end * 3 / 4))
  let o = 0
  let acc = 0
  let bits = 0
  for (let i = 0; i < end; i++) {
    const v = B64_INDEX[s.charCodeAt(i)]
    if (v < 0) throw new Error('BASE64_INVALID')
    acc = (acc << 6) | v
    bits += 6
    if (bits >= 8) { bits -= 8; out[o++] = (acc >> bits) & 0xff }
  }
  return out.subarray(0, o)
}

/** @param {readonly Uint8Array[]} parts */
export function concatBytes(parts) {
  let n = 0
  for (const p of parts) n += p.byteLength
  const out = new Uint8Array(n)
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.byteLength }
  return out
}

/**
 * `existing` with `chunk` written at `offset` (growing it, zero-filled, as needed).
 * @param {Uint8Array} existing
 * @param {number} offset
 * @param {Uint8Array} chunk
 */
export function writeAt(existing, offset, chunk) {
  const end = offset + chunk.byteLength
  const newLen = Math.max(existing.byteLength, end)
  if (existing.byteOffset === 0 && newLen <= existing.buffer.byteLength) {
    const view = new Uint8Array(existing.buffer, 0, newLen)
    if (offset > existing.byteLength) view.fill(0, existing.byteLength, offset)
    view.set(chunk, offset)
    return view
  }
  const cap = Math.max(newLen, existing.buffer.byteLength * 2, 4096)
  const view = new Uint8Array(new ArrayBuffer(cap), 0, newLen)
  view.set(existing, 0)
  view.set(chunk, offset)
  return view
}
