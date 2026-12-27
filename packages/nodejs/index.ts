// index.ts <store>: writes <store>.index, by which Node reads one module's compiled form at a time
import { readFileSync, writeFileSync } from 'node:fs'
const file = process.argv[2]
if (!file) throw new Error('usage: index.ts <store>')
const b = readFileSync(file), tag = b.readUInt32LE(16), out = [b.subarray(16, 20), b.subarray(32, 32 + tag)]
let at = 32 + tag
for (let i = 0, n = b.readUInt32LE(12); i < n; i++) {
  const id = b.readUInt16LE(at + 2), size = b.readUInt32LE(at + 4), where = Buffer.alloc(8); where.writeBigUInt64LE(BigInt(at + 16 + id))
  out.push(b.subarray(at, at + 16), where, b.subarray(at + 16, at + 16 + id)); at += 16 + id + size
}
if (at !== b.length) throw new Error('not a store')
writeFileSync(file + '.index', Buffer.concat(out))
