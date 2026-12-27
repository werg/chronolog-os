// SPDX-License-Identifier: MIT
// Browser-safe internal utilities shared across `@chronolog/wasm-os`.

import type { ContentAddressedStore } from '@chronolog/peer-session/kernel'

/**
 * Deterministic JSON with sorted object keys (omitting `undefined` object properties, matching
 * `JSON.stringify` and the reducer's `canonicalJson`).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(v => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`
  const fields = (value as Record<string, unknown>)
  return `{${Object.keys(fields).filter(k => fields[k] !== undefined).sort()
    .map(k => `${JSON.stringify(k)}:${canonicalJson(fields[k])}`).join(',')}}`
}

/**
 * Stage CAS writes inside a single `beginBatch()`/`flushBatch()` transaction when `cas` supports
 * batching, avoiding per-blob persistence round trips while keeping identical CAS hashes.
 */
export async function withCasBatch<R>(cas: ContentAddressedStore, fn: (store: ContentAddressedStore) => Promise<R>): Promise<R> {
  if (typeof cas?.beginBatch !== 'function' || typeof cas?.flushBatch !== 'function') return fn(cas)
  const batch = cas.beginBatch()
  const staged = new Proxy(cas, {
    get(target, prop) {
      if (prop === 'put') {
        return (...[bytes, links = [], partition = 'public', opts = {}]: Parameters<ContentAddressedStore['put']>) =>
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

/** Portable WebCrypto SHA-256 digest as 64 lowercase hex characters. */
export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  const input = bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? (bytes as Uint8Array<ArrayBuffer>)
    : new Uint8Array(bytes)
  const digest = await globalThis.crypto.subtle.digest('SHA-256', input)
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}
