// SPDX-License-Identifier: MIT
// Reading the tar archives the image fetchers check (scripts/fetch-clang-image.ts,
// scripts/fetch-os-image.ts). No dependencies, so a fetch runs before `npm ci`.
import { gunzipSync, zstdDecompressSync } from 'node:zlib'

/** The bytes of a tar, from a zstd, gzip or plain archive. */
export function decompress(bytes: Uint8Array): Uint8Array {
  if (bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd) return new Uint8Array(zstdDecompressSync(bytes))
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return new Uint8Array(gunzipSync(bytes))
  return bytes
}

const fail = (code: string): never => { throw new Error(code) }

const text = (block: Uint8Array, at: number, length: number): string => {
  const field = block.subarray(at, at + length)
  const end = field.indexOf(0)
  return new TextDecoder().decode(end < 0 ? field : field.subarray(0, end))
}

function octal(block: Uint8Array, at: number, length: number, prefix: string): number {
  if ((block[at] ?? 0) & 0x80) { // base-256, for sizes past 8 GiB
    let n = 0n
    for (let i = at + 1; i < at + length; i++) n = (n << 8n) | BigInt(block[i] ?? 0)
    return Number(n)
  }
  const digits = text(block, at, length).trim()
  if (!/^[0-7]*$/u.test(digits)) fail(`${prefix}_ARCHIVE_CORRUPT`)
  return digits ? parseInt(digits, 8) : 0
}

/** pax records (`<len> key=value\n`). */
function paxRecords(bytes: Uint8Array, prefix: string) {
  const out: Record<string, string> = {}
  const body = new TextDecoder().decode(bytes)
  for (let at = 0; at < body.length;) {
    const space = body.indexOf(' ', at)
    const length = Number(body.slice(at, space))
    if (!(length > 0) || space < 0) fail(`${prefix}_ARCHIVE_CORRUPT`)
    const record = body.slice(space + 1, at + length - 1)
    const eq = record.indexOf('=')
    out[record.slice(0, eq)] = record.slice(eq + 1)
    at += length
  }
  return out
}

/**
 * The entries of a tar (ustar, pax or GNU long names): `[{ path, type: 'file' | 'dir', mode, data }]`.
 * Any other entry (a link, a device) or a path that leaves the archive is refused, with an error
 * code starting with `prefix`.
 */
export function readTar(tar: Uint8Array, prefix: string = 'TAR') {
  const entries: { path: string, type: 'file' | 'dir', mode: number, data: Uint8Array }[] = []
  let longName: string | null = null
  for (let at = 0; ;) {
    if (at + 512 > tar.length) fail(`${prefix}_ARCHIVE_CORRUPT`)
    const block = tar.subarray(at, at + 512)
    if (block.every(b => b === 0)) break
    const size = octal(block, 124, 12, prefix)
    const type = String.fromCharCode(block[156] || 0x30)
    const data = tar.subarray(at + 512, at + 512 + size)
    if (data.length !== size) fail(`${prefix}_ARCHIVE_CORRUPT`)
    at += 512 + Math.ceil(size / 512) * 512
    if (type === 'x') { longName = paxRecords(data, prefix).path ?? longName; continue }
    if (type === 'L') { longName = text(data, 0, data.length); continue }
    if (type === 'g') continue
    const ustarPrefix = text(block, 257, 6) === 'ustar' ? text(block, 345, 155) : ''
    const name = longName ?? (ustarPrefix ? `${ustarPrefix}/${text(block, 0, 100)}` : text(block, 0, 100))
    longName = null
    if (type !== '0' && type !== '5') fail(`${prefix}_ARCHIVE_ENTRY:${name}`)
    const parts = name.split('/').filter(part => part !== '' && part !== '.')
    if (name.startsWith('/') || parts.includes('..') || !parts.length) fail(`${prefix}_ARCHIVE_ENTRY:${name}`)
    entries.push({ path: parts.join('/'), type: type === '5' ? 'dir' : 'file', mode: octal(block, 100, 8, prefix), data })
  }
  return entries
}
