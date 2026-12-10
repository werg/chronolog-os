//! Portable bounded access to the existing Chronolog blob/tree formats from a reducer.
//! The codec is deliberately limited to these two records. Interoperability is tested against
//! @chronolog/records, including canonical topology, links, Unicode keys and allocation limits.
import { utf8Encode, utf8Decode } from '../../vm/src/machine-host/bytes.mjs'

const HASH = /^[0-9a-f]{64}$/u
const REF = /^cas:sha256-([0-9a-f]{64})$/u
const CHUNK = 65536
const FANOUT = 64
const fail = () => { throw new Error('WASM_CONTENT_INVALID') }
const check = ok => { if (!ok) fail() }
const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i])
const keysAre = (value, names) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value, k))

export function contentHash(ref) {
  const m = typeof ref === 'string' && REF.exec(ref)
  check(m)
  return m[1]
}

function compareBytes(a, b) {
  if (a.length !== b.length) return a.length - b.length
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

/** The canonical CBOR subset used by chronolog-tree/v1 and chronolog-blob/v1. */
export function encodeContentRecord(value) {
  const out = []
  function head(major, n) {
    check(Number.isSafeInteger(n) && n >= 0)
    if (n < 24) out.push((major << 5) | n)
    else {
      const size = n <= 0xff ? 1 : n <= 0xffff ? 2 : n <= 0xffffffff ? 4 : 8
      out.push((major << 5) | ({ 1: 24, 2: 25, 4: 26, 8: 27 })[size])
      for (let i = size - 1; i >= 0; i--) out.push(Math.floor(n / 256 ** i) % 256)
    }
  }
  function write(v, depth) {
    check(depth < 8)
    if (typeof v === 'string') {
      const b = utf8Encode(v)
      head(3, b.length)
      for (const byte of b) out.push(byte)
    } else if (typeof v === 'number') head(0, v)
    else if (Array.isArray(v)) {
      check(v.length <= 256)
      head(4, v.length)
      for (const item of v) write(item, depth + 1)
    } else {
      check(v !== null && typeof v === 'object')
      const entries = Object.entries(v).map(([k, item]) => ({ k, item, encoded: encodeContentRecord(k) }))
        .sort((a, b) => compareBytes(a.encoded, b.encoded))
      check(entries.length <= 256)
      head(5, entries.length)
      for (const { encoded, item } of entries) {
        for (const byte of encoded) out.push(byte)
        write(item, depth + 1)
      }
    }
  }
  write(value, 0)
  return Uint8Array.from(out)
}

export function decodeContentRecord(bytes) {
  check(bytes instanceof Uint8Array && bytes.length <= 65536)
  let at = 0
  let items = 0
  function read(depth) {
    check(depth < 8 && at < bytes.length && ++items <= 2048)
    const tag = bytes[at++]
    const major = tag >> 5, info = tag & 31
    let n = info
    if (info >= 24) {
      check(info <= 27)
      const width = 2 ** (info - 24)
      check(at + width <= bytes.length)
      n = 0
      for (let i = 0; i < width; i++) n = n * 256 + bytes[at++]
      check(Number.isSafeInteger(n))
    }
    if (major === 0) return n
    if (major === 3) {
      check(n <= bytes.length - at)
      const raw = bytes.subarray(at, at + n)
      at += n
      const value = utf8Decode(raw)
      check(equal(utf8Encode(value), raw))
      return value
    }
    if (major === 4) {
      check(n <= 256)
      return Array.from({ length: n }, () => read(depth + 1))
    }
    if (major === 5) {
      check(n <= 256)
      const entries = []
      const seen = new Set()
      for (let i = 0; i < n; i++) {
        const key = read(depth + 1)
        check(typeof key === 'string' && !seen.has(key))
        seen.add(key)
        entries.push([key, read(depth + 1)])
      }
      return Object.fromEntries(entries)
    }
    return fail()
  }
  const value = read(0)
  check(at === bytes.length && equal(encodeContentRecord(value), bytes))
  return value
}

function checkedPath(path, absolute) {
  // Only relative guest keys pass through the CAS tree's 512-unit codec.
  // For drive paths count the leading slash in the full UTF-8 byte budget.
  check(typeof path === 'string' && path.length <= (absolute ? 1024 : 512) &&
    path.startsWith('/') === absolute && !/[\u0000-\u001f\\]/u.test(path))
  const bytes = utf8Encode(path)
  const parts = (absolute ? path.slice(1) : path).split('/')
  check(bytes.length <= 1024 && utf8Decode(bytes) === path &&
    parts.every(p => p !== '' && p !== '.' && p !== '..' && utf8Encode(p).length <= 255))
  return path
}

export const guestPath = path => checkedPath(path, false)
export const drivePath = path => checkedPath(path, true)

/**
 * get(ref) and put(bytes, links) are the chronolog:cas functions. Reads have an aggregate
 * payload allowance, plus fixed per-node metadata bounds; counts and tree height are checked
 * before traversal. No host paths, asynchronous work or ambient state enter the reducer.
 */
export function createReducerContent({ get, put }, { maxBytes = 1024 * 1024, maxFiles = 32 } = {}) {
  check(Number.isSafeInteger(maxBytes) && maxBytes >= 0 && maxBytes <= 16 * 1024 * 1024)
  check(Number.isSafeInteger(maxFiles) && maxFiles >= 0 && maxFiles <= 128)
  let remaining = maxBytes
  function node(hash, limit) {
    check(HASH.test(hash))
    const record = JSON.parse(get(hash))
    check(keysAre(record, ['bytesHex', 'links']) && typeof record.bytesHex === 'string' &&
      record.bytesHex.length % 2 === 0 && record.bytesHex.length <= limit * 2 &&
      /^[0-9a-f]*$/u.test(record.bytesHex) && Array.isArray(record.links) &&
      record.links.length <= 256 && record.links.every(h => typeof h === 'string' && HASH.test(h)))
    const bytes = new Uint8Array(record.bytesHex.length / 2)
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(record.bytesHex.slice(2 * i, 2 * i + 2), 16)
    return { bytes, links: record.links }
  }
  function branch(n) {
    check(n.bytes.length <= 8192 && n.links.length > 0 && n.links.length <= FANOUT)
    const b = decodeContentRecord(n.bytes)
    check(keysAre(b, ['format', 'bytes', 'children']) && b.format === 'chronolog-blob/v1' &&
      Number.isSafeInteger(b.bytes) && b.bytes > 0 && Array.isArray(b.children) &&
      b.children.length > 0 && b.children.length <= FANOUT)
    for (const child of b.children) check(Array.isArray(child) && child.length === 2 &&
      typeof child[0] === 'string' && HASH.test(child[0]) && Number.isSafeInteger(child[1]) && child[1] > 0)
    check(equal(n.links, [...new Set(b.children.map(c => c[0]))].sort()))
    return b
  }
  function readBlob(ref) {
    const hash = contentHash(ref)
    const root = node(hash, Math.max(remaining, 8192))
    if (root.links.length === 0) {
      check(root.bytes.length <= remaining)
      remaining -= root.bytes.length
      return root.bytes
    }
    const tree = branch(root)
    check(tree.bytes <= remaining)
    let count = Math.ceil(tree.bytes / CHUNK), height = 0
    while (count > 1) { count = Math.ceil(count / FANOUT); height++ }
    check(height > 0)
    remaining -= tree.bytes
    const out = new Uint8Array(tree.bytes)
    let offset = 0
    function walk(hash, expected, level, loaded) {
      const n = loaded ?? node(hash, level === 0 ? expected : 8192)
      if (level === 0) {
        check(n.links.length === 0 && n.bytes.length === expected)
        out.set(n.bytes, offset)
        offset += expected
        return
      }
      const b = loaded === root ? tree : branch(n)
      const capacity = CHUNK * FANOUT ** (level - 1)
      const children = Math.ceil(expected / capacity)
      check(b.bytes === expected && b.children.length === children)
      for (let i = 0; i < children; i++) {
        const size = Math.min(capacity, expected - i * capacity)
        check(b.children[i][1] === size)
        walk(b.children[i][0], size, level - 1)
      }
    }
    walk(hash, tree.bytes, height, root)
    return out
  }
  function readTree(ref) {
    const n = node(contentHash(ref), 65536)
    const value = decodeContentRecord(n.bytes)
    check(keysAre(value, ['format', 'entries']) && value.format === 'chronolog-tree/v1' &&
      value.entries !== null && typeof value.entries === 'object' && !Array.isArray(value.entries))
    const entries = Object.entries(value.entries)
    check(entries.length <= maxFiles)
    for (const [path, ref] of entries) { guestPath(path); contentHash(ref) }
    check(equal(n.links, [...new Set(entries.map(([, ref]) => contentHash(ref)))].sort()))
    return value.entries
  }
  function putBlob(bytes) {
    check(bytes instanceof Uint8Array && bytes.length <= remaining)
    remaining -= bytes.length
    if (bytes.length <= CHUNK) return 'cas:sha256-' + put(Array.from(bytes), [])
    let level = []
    for (let at = 0; at < bytes.length; at += CHUNK) {
      const chunk = bytes.subarray(at, Math.min(at + CHUNK, bytes.length))
      level.push([put(Array.from(chunk), []), chunk.length])
    }
    while (level.length > 1) {
      const next = []
      for (let at = 0; at < level.length; at += FANOUT) {
        const children = level.slice(at, at + FANOUT)
        const size = children.reduce((n, child) => n + child[1], 0)
        const encoded = encodeContentRecord({ format: 'chronolog-blob/v1', bytes: size, children })
        next.push([put(Array.from(encoded), [...new Set(children.map(c => c[0]))].sort()), size])
      }
      level = next
    }
    return 'cas:sha256-' + level[0][0]
  }
  function putTree(entries) {
    const pairs = Object.entries(entries)
    check(pairs.length <= maxFiles)
    for (const [path, ref] of pairs) { guestPath(path); contentHash(ref) }
    const encoded = encodeContentRecord({ format: 'chronolog-tree/v1', entries })
    check(encoded.length <= 65536)
    return 'cas:sha256-' + put(Array.from(encoded), [...new Set(pairs.map(([, ref]) => contentHash(ref)))].sort())
  }
  return { readBlob, readTree, putBlob, putTree, remaining: () => remaining }
}
