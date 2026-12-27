// SPDX-License-Identifier: MIT
// Reading a tar as it arrives, a file at a time. No dependencies, so scripts/image.ts runs before `npm ci`.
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

/** Hands out the bytes of `chunks` in the lengths asked for. */
function reader(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, prefix: string) {
  const from = Symbol.asyncIterator in chunks ? chunks[Symbol.asyncIterator]() : chunks[Symbol.iterator]()
  let rest: Uint8Array = new Uint8Array(0)
  return async (length: number) => {
    const out = new Uint8Array(length)
    for (let at = 0; at < length;) {
      if (rest.length === 0) {
        const { done, value } = await from.next()
        if (done) return fail(`${prefix}_ARCHIVE_CORRUPT`)
        rest = value
      }
      const part = rest.subarray(0, length - at)
      out.set(part, at)
      at += part.length
      rest = rest.subarray(part.length)
    }
    return out
  }
}

/**
 * The entries of a tar (ustar, pax or GNU long names), one after the other: `{ path, type: 'file' | 'dir', mode, data }`.
 * Any other entry (a link, a device) or a path that leaves the archive is refused, with an error
 * code starting with `prefix`.
 */
export async function* readTar(tar: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, prefix: string = 'TAR') {
  const take = reader(tar, prefix)
  let longName: string | null = null
  for (;;) {
    const block = await take(512)
    if (block.every(b => b === 0)) return
    const size = octal(block, 124, 12, prefix)
    const type = String.fromCharCode(block[156] || 0x30)
    const data = await take(size)
    await take((512 - size % 512) % 512)
    if (type === 'x') { longName = paxRecords(data, prefix).path ?? longName; continue }
    if (type === 'L') { longName = text(data, 0, data.length); continue }
    if (type === 'g') continue
    const ustarPrefix = text(block, 257, 6) === 'ustar' ? text(block, 345, 155) : ''
    const name = longName ?? (ustarPrefix ? `${ustarPrefix}/${text(block, 0, 100)}` : text(block, 0, 100))
    longName = null
    if (type !== '0' && type !== '5') fail(`${prefix}_ARCHIVE_ENTRY:${name}`)
    const parts = name.split('/').filter(part => part !== '' && part !== '.')
    if (name.startsWith('/') || parts.includes('..') || !parts.length) fail(`${prefix}_ARCHIVE_ENTRY:${name}`)
    yield { path: parts.join('/'), type: type === '5' ? 'dir' as const : 'file' as const, mode: octal(block, 100, 8, prefix), data }
  }
}
