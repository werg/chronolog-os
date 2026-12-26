// SPDX-License-Identifier: MIT
// Browser-safe internal utilities shared across `@chronolog/wasm-os`.

/** @import { ContentAddressedStore } from '@chronolog/peer-session/kernel' */

/**
 * Deterministic JSON with sorted object keys (omitting `undefined` object properties, matching
 * `JSON.stringify` and the reducer's `canonicalJson`).
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(v => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`
  const fields = /** @type {Record<string, unknown>} */ (value)
  return `{${Object.keys(fields).filter(k => fields[k] !== undefined).sort()
    .map(k => `${JSON.stringify(k)}:${canonicalJson(fields[k])}`).join(',')}}`
}

/**
 * Stage CAS writes inside a single `beginBatch()`/`flushBatch()` transaction when `cas` supports
 * batching, avoiding per-blob persistence round trips while keeping identical CAS hashes.
 * @template R
 * @param {ContentAddressedStore} cas
 * @param {(store: ContentAddressedStore) => Promise<R>} fn
 * @returns {Promise<R>}
 */
export async function withCasBatch(cas, fn) {
  if (typeof cas?.beginBatch !== 'function' || typeof cas?.flushBatch !== 'function') return fn(cas)
  const batch = cas.beginBatch()
  const staged = new Proxy(cas, {
    get(target, prop) {
      if (prop === 'put') {
        return (/** @type {Parameters<ContentAddressedStore['put']>} */ ...[bytes, links = [], partition = 'public', opts = {}]) =>
          target.put(bytes, links, partition, { ...opts, staged: true })
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  try {
    const result = await fn(staged)
    await cas.flushBatch(batch)
    return result
  } catch (error) {
    cas.rollbackBatch?.(batch)
    throw error
  }
}

/**
 * Portable WebCrypto SHA-256 digest as 64 lowercase hex characters.
 * @param {Uint8Array | string} data
 * @returns {Promise<string>}
 */
export async function sha256Hex(data) {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  const input = bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? /** @type {Uint8Array<ArrayBuffer>} */ (bytes)
    : new Uint8Array(bytes)
  const digest = await globalThis.crypto.subtle.digest('SHA-256', input)
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Resolve the domain for `topic` on `app`: explicit `domain` wins, else `app.session.domainOfTopic(topic)`,
 * else the declared domain containing `topic` or the log's default/single domain, else `'app'`.
 * @param {{ session?: { domainOfTopic?: (topic: string) => string | null | undefined, domains?: readonly { domain: string, isDefaultDomain?: boolean, topics?: readonly string[] }[] }, genesis?: { domains?: readonly { domain: string, isDefaultDomain?: boolean, topics?: readonly string[] }[] } } | null | undefined} app
 * @param {string | null | undefined} [topic]
 * @param {string | null | undefined} [domain]
 * @returns {string}
 */
export function resolveTopicDomain(app, topic = null, domain = undefined) {
  if (typeof domain === 'string' && domain !== '') return domain
  if (typeof topic === 'string' && topic !== '') {
    const bound = app?.session?.domainOfTopic?.(topic)
    if (typeof bound === 'string' && bound !== '') return bound
  }
  const domains = app?.session?.domains ?? app?.genesis?.domains
  if (Array.isArray(domains)) {
    if (typeof topic === 'string' && topic !== '') {
      const declared = domains.find(d => Array.isArray(d?.topics) && d.topics.includes(topic))
      if (typeof declared?.domain === 'string' && declared.domain !== '') return declared.domain
    }
    const def = domains.find(d => d?.isDefaultDomain) ?? (domains.length === 1 ? domains[0] : null)
    if (typeof def?.domain === 'string' && def.domain !== '') return def.domain
  }
  return 'app'
}
