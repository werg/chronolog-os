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

export function sha256Sync(b) {
  return new Uint8Array(createHash('sha256').update(b).digest())
}
