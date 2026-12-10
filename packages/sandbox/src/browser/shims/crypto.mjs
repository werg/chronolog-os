//! `node:crypto` for a browser bundle: sha256 `createHash`, the one use the live machine's modules make.
import { sha256 } from '@noble/hashes/sha2.js'

export function createHash(algorithm) {
  if (algorithm !== 'sha256') throw new Error(`createHash(${algorithm}) is not available in a browser machine`)
  const parts = []
  const hash = {
    update(data) { parts.push(typeof data === 'string' ? new TextEncoder().encode(data) : data); return hash },
    digest(encoding) {
      const all = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
      let o = 0
      for (const p of parts) { all.set(p, o); o += p.byteLength }
      const out = sha256(all)
      return encoding === 'hex' ? Array.from(out, b => b.toString(16).padStart(2, '0')).join('') : out
    },
  }
  return hash
}
export const randomBytes = n => crypto.getRandomValues(new Uint8Array(n))
export default { createHash, randomBytes }
