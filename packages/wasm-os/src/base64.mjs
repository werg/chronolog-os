// SPDX-License-Identifier: MIT
//! Base64 for bytes that cross the reducer boundary. Portable: no imports. Uses the engine's
//! Uint8Array base64 where it has one, Node's native encoder where present (much faster than the
//! fallback), and btoa/atob elsewhere; every path gives the same text for the same bytes.

/**
 * Standard base64 (with padding) of `bytes`.
 * @param {Uint8Array & { toBase64?(): string }} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64()
  const NodeBuffer = globalThis.Buffer
  if (NodeBuffer) return NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  let text = ''
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return globalThis.btoa(text)
}

/**
 * The bytes of standard base64 `text`.
 * @param {string} text
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function base64ToBytes(text) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(text)
  const NodeBuffer = globalThis.Buffer
  if (NodeBuffer) return new Uint8Array(NodeBuffer.from(text, 'base64'))
  const raw = globalThis.atob(text)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}
