// SPDX-License-Identifier: MIT
// Browser-safe internal utilities shared across `@chronolog/wasm-os`.

import type { ContentAddressedStore } from '@chronolog/peer-session/kernel'

const TEXT_ENCODER = new TextEncoder()

/**
 * Deterministic JSON with sorted object keys (omitting `undefined` object properties, matching
 * `JSON.stringify` and the reducer's `canonicalJson`). When `maxBytes` is given, enforces the
 * same complexity and UTF-8 byte ceiling as Chronolog's `canonicalJson`.
 */
export function canonicalJson(value: unknown, maxBytes?: number): string {
  if (maxBytes === undefined) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value)
    if (Array.isArray(value)) return `[${value.map(v => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`
    const fields = (value as Record<string, unknown>)
    return `{${Object.keys(fields).filter(k => fields[k] !== undefined).sort()
      .map(k => `${JSON.stringify(k)}:${canonicalJson(fields[k])}`).join(',')}}`
  }
  let nodes = 0
  const visit = (item: unknown, depth: number): string => {
    if (++nodes > 4096 || depth > 24) throw new Error('PAYLOAD_TOO_COMPLEX')
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return JSON.stringify(item)
    if (typeof item === 'number' && Number.isFinite(item)) return JSON.stringify(item)
    if (Array.isArray(item)) {
      if (Object.keys(item).length !== item.length) throw new Error('INVALID_PAYLOAD')
      return `[${item.map(child => visit(child, depth + 1)).join(',')}]`
    }
    if (typeof item !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(item))) {
      throw new Error('INVALID_PAYLOAD')
    }
    const fields = (item as Record<string, unknown>)
    return `{${Object.keys(fields).filter(k => fields[k] !== undefined).sort().map(key => {
      const descriptor = Object.getOwnPropertyDescriptor(item, key)
      if (descriptor === undefined || !('value' in descriptor)) throw new Error('INVALID_PAYLOAD')
      return `${JSON.stringify(key)}:${visit(fields[key], depth + 1)}`
    }).join(',')}}`
  }
  const encoded = visit(value, 0)
  if (TEXT_ENCODER.encode(encoded).length > maxBytes) throw new Error('PAYLOAD_TOO_LARGE')
  return encoded
}

/** Concatenate byte chunks into one contiguous buffer. */
export function concatBytes(parts: readonly Uint8Array[], totalLength?: number): Uint8Array<ArrayBuffer> {
  let total = totalLength
  if (total === undefined) {
    total = 0
    for (const part of parts) total += part.length
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const part of parts) { out.set(part, at); at += part.length }
  return out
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
