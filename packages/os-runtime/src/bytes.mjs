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
  let out = ''
  for (let i = 0; i < b.length; i++) out += b[i].toString(16).padStart(2, '0')
  return out
}

export function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

export function sha256Sync(b) {
  return new Uint8Array(createHash('sha256').update(b).digest())
}

/** The bytes a `chronolog/vfs` `readRange` answer carries (`base64`; older programs sent `bytes`). */
export function rangeBytes(res) {
  if (typeof res?.base64 === 'string') return new Uint8Array(Buffer.from(res.base64, 'base64'))
  return Uint8Array.from(res?.bytes ?? [])
}

/** File content for a `chronolog/vfs` write: base64 crosses the reducer boundary at any size. */
export function toBase64(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
}
