// SPDX-License-Identifier: MIT
// node:crypto: sha256 (the host's), sha1 and md5, HMAC over them, and random values.
const { Buffer } = load('buffer')

const rotl = (x, n) => (x << n | x >>> (32 - n)) >>> 0
/** The Merkle-Damgård padding both hashes share, as 32-bit words. */
function words(bytes, little) {
  const size = (bytes.length + 72) >>> 6 << 6
  const data = new Uint8Array(size)
  data.set(bytes)
  data[bytes.length] = 0x80
  const view = new DataView(data.buffer)
  const bits = bytes.length * 8
  view.setUint32(little ? size - 8 : size - 4, bits >>> 0, little)
  view.setUint32(little ? size - 4 : size - 8, Math.floor(bits / 2 ** 32), little)
  return { view, size }
}
const out = (state, little) => {
  const bytes = new Uint8Array(state.length * 4)
  const view = new DataView(bytes.buffer)
  state.forEach((v, i) => view.setUint32(i * 4, v >>> 0, little))
  return bytes
}
function sha1(input) {
  const { view, size } = words(input, false)
  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]
  const w = new Array(80)
  for (let at = 0; at < size; at += 64) {
    for (let i = 0; i < 80; i++) w[i] = i < 16 ? view.getUint32(at + i * 4) : rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1)
    let [a, b, c, d, e] = h
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? (b & c | ~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c | b & d | c & d) : b ^ c ^ d
      const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6
      const t = (rotl(a, 5) + (f >>> 0) + e + k + w[i]) >>> 0
      e = d; d = c; c = rotl(b, 30); b = a; a = t
    }
    ;[a, b, c, d, e].forEach((v, i) => { h[i] = (h[i] + v) >>> 0 })
  }
  return out(h, false)
}
const SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21]
function md5(input) {
  const { view, size } = words(input, true)
  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]
  for (let at = 0; at < size; at += 64) {
    let [a, b, c, d] = h
    for (let i = 0; i < 64; i++) {
      const round = i >>> 4
      const f = round === 0 ? b & c | ~b & d : round === 1 ? d & b | ~d & c : round === 2 ? b ^ c ^ d : c ^ (b | ~d)
      const g = round === 0 ? i : round === 1 ? (5 * i + 1) % 16 : round === 2 ? (3 * i + 5) % 16 : (7 * i) % 16
      const k = Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32)
      const t = d
      d = c; c = b
      b = (b + rotl((a + (f >>> 0) + k + view.getUint32(at + g * 4, true)) >>> 0, SHIFTS[round * 4 + i % 4])) >>> 0
      a = t
    }
    ;[a, b, c, d].forEach((v, i) => { h[i] = (h[i] + v) >>> 0 })
  }
  return out(h, true)
}
const hashes = {
  sha256: bytes => Buffer.from(native.sha256(bytes), 'hex'),
  sha1: bytes => Buffer.from(sha1(bytes).buffer),
  md5: bytes => Buffer.from(md5(bytes).buffer),
}
const algorithm = name => {
  const found = hashes[String(name).toLowerCase().replace('-', '')]
  if (!found) throw Object.assign(new Error(`Digest method not supported: ${name} (this runtime has sha256, sha1 and md5)`), { code: 'ERR_OSSL_EVP_UNSUPPORTED' })
  return found
}
const bytes = (data, encoding) => typeof data === 'string' ? Buffer.from(data, encoding) : new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength)
function hasher(finish) {
  const chunks = []
  let done = false
  return {
    update(data, encoding) {
      if (done) throw Object.assign(new Error('Digest already called'), { code: 'ERR_CRYPTO_HASH_FINALIZED' })
      chunks.push(Buffer.from(bytes(data, encoding)))
      return this
    },
    digest(encoding) {
      if (done) throw Object.assign(new Error('Digest already called'), { code: 'ERR_CRYPTO_HASH_FINALIZED' })
      done = true
      const digest = finish(Buffer.concat(chunks))
      return encoding && encoding !== 'buffer' ? digest.toString(encoding) : digest
    },
  }
}
const createHash = name => { const hash = algorithm(name); return hasher(hash) }
function createHmac(name, key) {
  const hash = algorithm(name)
  let k = bytes(key)
  if (k.length > 64) k = hash(k)
  const inner = new Uint8Array(64).fill(0x36), outer = new Uint8Array(64).fill(0x5c)
  for (let i = 0; i < k.length; i++) { inner[i] ^= k[i]; outer[i] ^= k[i] }
  return hasher(data => hash(Buffer.concat([outer, hash(Buffer.concat([inner, data]))])))
}
function getRandomValues(array) {
  const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
  for (let i = 0; i < view.length; i++) view[i] = Math.floor(Math.random() * 256)
  return array
}
const randomBytes = (n, done) => {
  const out = getRandomValues(Buffer.alloc(n))
  if (done) return void process.nextTick(done, null, out)
  return out
}
function randomUUID() {
  const b = getRandomValues(new Uint8Array(16))
  b[6] = b[6] & 0x0f | 0x40
  b[8] = b[8] & 0x3f | 0x80
  const h = Array.from(b, x => (x < 16 ? '0' : '') + x.toString(16)).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
function timingSafeEqual(a, b) {
  const x = bytes(a), y = bytes(b)
  if (x.length !== y.length) throw Object.assign(new RangeError('Input buffers must have the same byte length'), { code: 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH' })
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}
const randomInt = (a, b) => { const [min, max] = b === undefined ? [0, a] : [a, b]; return min + Math.floor(Math.random() * (max - min)) }
const webcrypto = { getRandomValues, randomUUID }
Object.assign(exports, { createHash, createHmac, getRandomValues, randomBytes, randomFillSync: getRandomValues, randomInt, randomUUID, timingSafeEqual, webcrypto,
  hash: (name, data, encoding = 'hex') => createHash(name).update(data).digest(encoding), getHashes: () => ['md5', 'sha1', 'sha256'] })
