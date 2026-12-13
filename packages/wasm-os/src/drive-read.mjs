// SPDX-License-Identifier: MIT
//! Reading drive files from the host, whichever way the drive stores them. Portable: no imports.

const REF = /^cas:sha256-[0-9a-f]{64}$/u
const TEXT = new TextDecoder()

function toBase64(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64()
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

/**
 * A `chronolog/vfs` `readRange` answer through `query`, with the bytes of a file stored by
 * reference (an entry with a `ref` and no `pageRoot`, as a shell command records a large file)
 * read through `app.content` (public blobs up to 16 MiB): the answer a file in pages gives.
 * `blobs` keeps whole blobs across one caller's reads.
 */
export async function readDriveRange(app, query, drive, args, blobs = new Map()) {
  const res = await query(drive, { query: 'readRange', arguments: args })
  if (!res || res.pageRoot || typeof res.ref !== 'string' || !REF.test(res.ref)) return res
  let bytes = blobs.get(res.ref)
  if (bytes === undefined) {
    bytes = await app.content.get(res.ref.slice('cas:sha256-'.length))
    blobs.set(res.ref, bytes)
  }
  if (bytes.byteLength !== res.size) throw new Error('OS_DRIVE_BLOB_SIZE_MISMATCH')
  const size = bytes.byteLength
  const offset = Number.isSafeInteger(args?.offset) && args.offset >= 0 ? Math.min(args.offset, size) : 0
  const wanted = Number.isSafeInteger(args?.length) && args.length >= 0 ? args.length : size - offset
  const length = Math.min(wanted, size - offset)
  const part = bytes.subarray(offset, offset + length)
  const base = { size, offset, length, pageRoot: null, ref: res.ref, version: res.version }
  return args?.encoding === 'utf8' || args?.encoding === 'text' ? { ...base, text: TEXT.decode(part) } : { ...base, base64: toBase64(part) }
}
