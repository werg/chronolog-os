// SPDX-License-Identifier: MIT
//! Base64 for bytes that cross the reducer boundary. Portable: no imports. Uses the engine's
//! Uint8Array base64 where it has one, Node's native encoder where present (much faster than the
//! fallback), and btoa/atob elsewhere; every path gives the same text for the same bytes, and throws
//! for a text that is no base64.

type NodeBufferCtor = {
  from(buf: ArrayBufferLike, byteOffset: number, byteLength: number): { toString(encoding: 'base64'): string }
  from(text: string, encoding: 'latin1'): Uint8Array
}
const nodeBuffer = (): NodeBufferCtor | undefined => (globalThis as { Buffer?: NodeBufferCtor }).Buffer

/** Standard base64 (with padding) of `bytes`. */
export function bytesToBase64(bytes: Uint8Array & { toBase64?(): string }): string {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64()
  const NodeBuffer = nodeBuffer()
  if (NodeBuffer) return NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  let text = ''
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return globalThis.btoa(text)
}

/** The bytes of standard base64 `text`; throws where it is none. */
export function base64ToBytes(text: string): Uint8Array<ArrayBuffer> {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(text)
  // (Node's Buffer decodes what it can of any text, so it does not read the base64 itself)
  const raw = globalThis.atob(text)
  const NodeBuffer = nodeBuffer()
  if (NodeBuffer) return new Uint8Array(NodeBuffer.from(raw, 'latin1'))
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}
