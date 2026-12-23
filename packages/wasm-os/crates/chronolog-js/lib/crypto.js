// SPDX-License-Identifier: MIT
// node:crypto: digests, HMAC, key derivation and random values. Ciphers and signatures are not in it.
const { Buffer } = load('buffer')

const HASHES = { md5: 64, sha1: 64, sha224: 64, sha256: 64, sha384: 128, sha512: 128, ripemd160: 64 }
const nameOf = name => {
  const found = String(name).toLowerCase().replace(/^rsa-/, '').replace(/^sha-?(\d)/, 'sha$1').replace('rmd160', 'ripemd160').replace(/^ripemd$/, 'ripemd160')
  if (!Object.hasOwn(HASHES, found)) throw Object.assign(new Error(`Digest method not supported: ${name} (this runtime has ${Object.keys(HASHES).join(', ')})`), { code: 'ERR_OSSL_EVP_UNSUPPORTED' })
  return found
}
/** The digest of `data`; SHA-256 is the host's own. */
const algorithm = name => { const found = nameOf(name); return data => found === 'sha256' ? Buffer.from(native.sha256(data), 'hex') : Buffer.from(native.digest(found, data)) }
const bytes = (data, encoding) => typeof data === 'string' ? Buffer.from(data, encoding) : new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength)
const { Transform } = load('stream')
const finalized = () => Object.assign(new Error('Digest already called'), { code: 'ERR_CRYPTO_HASH_FINALIZED' })
/** What Hash and Hmac share: a stream too, whose one chunk is the digest. */
class Hasher extends Transform {
  constructor(finish, options) { super(options); Object.defineProperties(this, { _finish: { value: finish }, _chunks: { value: [], writable: true }, _done: { value: false, writable: true } }) }
  update(data, encoding) {
    if (this._done) throw finalized()
    if (typeof data !== 'string' && !ArrayBuffer.isView(data)) throw Object.assign(new TypeError('The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received ' + load('inspect').inspect(data)), { code: 'ERR_INVALID_ARG_TYPE' })
    this._chunks.push(Buffer.from(bytes(data, encoding)))
    return this
  }
  digest(encoding) {
    if (this._done) throw finalized()
    this._done = true
    const digest = this._finish(this._chunks.length === 1 ? this._chunks[0] : Buffer.concat(this._chunks))
    return encoding && encoding !== 'buffer' ? digest.toString(encoding) : digest
  }
  _transform(chunk, encoding, done) { this.update(chunk, encoding); done() }
  _flush(done) { done(null, this.digest()) }
}
class Hash extends Hasher {
  copy(options) { if (this._done) throw finalized(); const out = new Hash(this._finish, options); out._chunks = [...this._chunks]; return out }
}
class Hmac extends Hasher {}
class KeyObject {
  constructor(type, data) { this.type = type; Object.defineProperty(this, '_data', { value: data }) }
  get symmetricKeySize() { return this._data.length }
  export(options) { return options?.format === 'jwk' ? { kty: 'oct', k: this._data.toString('base64url') } : Buffer.from(this._data) }
  equals(other) { return other instanceof KeyObject && this._data.equals(other._data) }
}
const keyBytes = key => key instanceof KeyObject ? key._data : bytes(key)
const createHash = (name, options) => new Hash(algorithm(name), options)
const createHmac = (name, key, options) => { const found = nameOf(name), secret = keyBytes(key); return new Hmac(data => Buffer.from(native.digest(found, data, secret)), options) }
const count = (name, value, least = 0) => {
  if (typeof value !== 'number') throw Object.assign(new TypeError(`The "${name}" argument must be of type number. Received ${load('inspect').inspect(value)}`), { code: 'ERR_INVALID_ARG_TYPE' })
  if (!Number.isInteger(value) || value < least || value > 2 ** 31 - 1) throw Object.assign(new RangeError(`The value of "${name}" is out of range. It must be >= ${least} && <= 2147483647. Received ${value}`), { code: 'ERR_OUT_OF_RANGE' })
  return value
}
const pbkdf2Sync = (password, salt, rounds, length, name) => Buffer.from(native.derive(nameOf(name), keyBytes(password), bytes(salt), count('iterations', rounds, 1), count('keylen', length)))
function hkdfSync(name, key, salt, info, length) {
  const found = nameOf(name), secret = Buffer.from(native.digest(found, keyBytes(key), bytes(salt)))
  if (length > 255 * secret.length) throw Object.assign(new RangeError('Invalid key length'), { code: 'ERR_CRYPTO_INVALID_KEYLEN' })
  const out = []
  for (let last = Buffer.alloc(0), i = 1, have = 0; have < length; i++, have += last.length) out.push(last = Buffer.from(native.digest(found, Buffer.concat([last, bytes(info), Buffer.from([i])]), secret)))
  return Uint8Array.from(Buffer.concat(out).subarray(0, length)).buffer
}
function scryptSync(password, salt, length, options = {}) {
  const N = options.N ?? options.cost ?? 16384, r = options.r ?? options.blockSize ?? 8, p = options.p ?? options.parallelization ?? 1, most = options.maxmem ?? 32 * 1024 * 1024
  if (N < 2 || N & (N - 1)) throw Object.assign(new RangeError('Invalid scrypt params'), { code: 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS' })
  if (128 * N * r > most) throw Object.assign(new RangeError('Invalid scrypt params: memory limit exceeded'), { code: 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS' })
  return Buffer.from(native.scrypt(keyBytes(password), bytes(salt), N, r, p, count('keylen', length)))
}
/** The form with a callback of a function that answers at once. */
const later = fn => (...args) => { const done = args.pop(); let out; try { out = fn(...args) } catch (error) { if (/^ERR_(INVALID_ARG|OUT_OF)/.test(error.code)) throw error; return void setImmediate(done, error) } setImmediate(done, null, out) }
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
const createSecretKey = (key, encoding) => new KeyObject('secret', Buffer.from(bytes(key, encoding)))
const missing = what => () => { throw Object.assign(new Error(`This sandbox's node has no ${what}: use the package's JavaScript or WebAssembly build`), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' }) }
const absent = {}
for (const [what, names] of Object.entries({ ciphers: ['createCipheriv', 'createDecipheriv'], 'public keys': ['createPrivateKey', 'createPublicKey', 'createSign', 'createVerify', 'sign', 'verify', 'generateKeyPair', 'generateKeyPairSync', 'publicEncrypt', 'publicDecrypt', 'privateEncrypt',
  'privateDecrypt', 'createECDH', 'createDiffieHellman', 'createDiffieHellmanGroup', 'getDiffieHellman', 'diffieHellman', 'argon2', 'argon2Sync', 'encapsulate', 'decapsulate'] })) for (const name of names) absent[name] = missing(what)
const hashName = of => nameOf(typeof of === 'string' ? of : of.name)
const subtle = {
  digest: async (of, data) => Uint8Array.from(algorithm(hashName(of))(Buffer.from(bytes(data)))).buffer,
  async importKey(format, key, of, extractable, usages) {
    if (format !== 'raw' && format !== 'jwk') throw new DOMException(`Unable to import a key in the format ${format}`, 'NotSupportedError')
    const algorithm = typeof of === 'string' ? { name: of } : { ...of }
    return Object.defineProperty({ type: 'secret', extractable, algorithm, usages }, '_data', { value: format === 'jwk' ? Buffer.from(key.k, 'base64url') : Buffer.from(bytes(key)) })
  },
  exportKey: async (format, key) => format === 'jwk' ? { kty: 'oct', k: key._data.toString('base64url'), ext: true, key_ops: key.usages } : Uint8Array.from(key._data).buffer,
  sign: async (_of, key, data) => Uint8Array.from(createHmac(hashName(key.algorithm.hash), key._data).update(Buffer.from(bytes(data))).digest()).buffer,
  verify: async (_of, key, signature, data) => createHmac(hashName(key.algorithm.hash), key._data).update(Buffer.from(bytes(data))).digest().equals(Buffer.from(bytes(signature))),
  async deriveBits(of, key, length) {
    if (of.name.toUpperCase() === 'PBKDF2') return Uint8Array.from(pbkdf2Sync(key._data, Buffer.from(bytes(of.salt)), of.iterations, length / 8, hashName(of.hash))).buffer
    if (of.name.toUpperCase() === 'HKDF') return hkdfSync(hashName(of.hash), key._data, Buffer.from(bytes(of.salt)), Buffer.from(bytes(of.info)), length / 8)
    throw new DOMException(`Unrecognized algorithm name ${of.name}`, 'NotSupportedError')
  },
}
for (const name of ['encrypt', 'decrypt', 'generateKey', 'deriveKey', 'wrapKey', 'unwrapKey']) subtle[name] = async () => { throw new DOMException(`${name} is not in this sandbox's node`, 'NotSupportedError') }
const randomFillSync = (buffer, offset = 0, size = buffer.byteLength - offset) => { getRandomValues(new Uint8Array(buffer.buffer ?? buffer, (buffer.byteOffset ?? 0) + offset, size)); return buffer }
const webcrypto = { getRandomValues, randomUUID, subtle }
Object.assign(exports, absent, { Hash, Hmac, KeyObject, createHash, createHmac, createSecretKey, getRandomValues, randomBytes, pseudoRandomBytes: randomBytes, randomFillSync, randomInt, randomUUID, timingSafeEqual, webcrypto, subtle,
  randomFill: (buffer, ...rest) => { const done = rest.pop(); setImmediate(done, null, randomFillSync(buffer, ...rest)) },
  pbkdf2Sync, hkdfSync, scryptSync, pbkdf2: later(pbkdf2Sync), hkdf: later(hkdfSync), scrypt: later((password, salt, length, options) => scryptSync(password, salt, length, options)),
  generateKeySync: (_type, { length }) => createSecretKey(randomBytes(length >> 3)), generateKey: later((_type, { length }) => createSecretKey(randomBytes(length >> 3))),
  randomUUIDv7: () => { const at = Date.now().toString(16).padStart(12, '0'), rest = randomUUID(); return `${at.slice(0, 8)}-${at.slice(8)}-7${rest.slice(15)}` },
  hash: (name, data, encoding = 'hex') => createHash(name).update(data).digest(encoding), getHashes: () => Object.keys(HASHES), getCiphers: () => [], getCurves: () => [], getCipherInfo: () => undefined, getFips: () => 0, setFips() {}, setEngine() {},
  secureHeapUsed: () => ({ total: 0, used: 0, utilization: 0, min: 0 }), Certificate: class Certificate {}, X509Certificate: class X509Certificate { constructor() { missing('certificates')() } },
  constants: { RSA_PKCS1_PADDING: 1, RSA_NO_PADDING: 3, RSA_PKCS1_OAEP_PADDING: 4, RSA_PKCS1_PSS_PADDING: 6, RSA_PSS_SALTLEN_DIGEST: -1, RSA_PSS_SALTLEN_MAX_SIGN: -2, RSA_PSS_SALTLEN_AUTO: -2, SSL_OP_ALL: 2147485776, SSL_OP_NO_SSLv2: 0, SSL_OP_NO_SSLv3: 33554432, SSL_OP_NO_TLSv1: 67108864, SSL_OP_LEGACY_SERVER_CONNECT: 4, TLS1_2_VERSION: 771, TLS1_3_VERSION: 772, defaultCipherList: '', defaultCoreCipherList: '' } })
