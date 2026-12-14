import { createHash } from 'node:crypto'

const enc = new TextEncoder()
const dec = new TextDecoder()

export function utf8(s) {
  return enc.encode(s)
}

export function decodeUtf8(b) {
  return dec.decode(b)
}

export function bytesToHex(b) {
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex')
}

export function hexToBytes(hex) {
  const buf = Buffer.from(hex, 'hex')
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

export function sha256Sync(b) {
  return new Uint8Array(createHash('sha256').update(b).digest())
}

/** The bytes a `chronolog/vfs` `readRange` answer carries (base64); empty when the answer is null. */
export function rangeBytes(res) {
  if (!res) return new Uint8Array(0)
  if (globalThis.Buffer) return new Uint8Array(globalThis.Buffer.from(res.base64, 'base64'))
  return Uint8Array.from(atob(res.base64 ?? ''), c => c.charCodeAt(0))
}
