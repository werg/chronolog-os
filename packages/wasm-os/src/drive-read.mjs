// SPDX-License-Identifier: MIT
//! Reading drive files from the host, whichever way the drive stores them. Portable.
import { base64ToBytes, bytesToBase64 } from './base64.mjs'

const REF = /^cas:sha256-[0-9a-f]{64}$/u
const TEXT = new TextDecoder()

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
  return args?.encoding === 'utf8' || args?.encoding === 'text' ? { ...base, text: TEXT.decode(part) } : { ...base, base64: bytesToBase64(part) }
}

/**
 * The whole file at `path` on `drive` as bytes, read in `readDriveRange` parts, so a file a command
 * wrote by reference reads from its blob. `expect` is what the file must be in every part: a
 * `stat` answer (size, version, pageRoot or ref), or `{ size }` alone, as a manifest records it.
 * Without `expect` the file is looked up with `stat` first, and a missing file or a directory
 * gives null. A part that disagrees (the file changed between reads) throws `changed`. The first
 * part is read alone, so a file stored by reference fetches its blob once.
 *
 * @overload
 * @param {any} app
 * @param {any} query
 * @param {string} drive
 * @param {string} path
 * @param {{ expect: object, blobs?: any, changed?: string, partBytes?: number }} options with `expect`, the file is not looked up: it is bytes or it throws
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
/**
 * @overload
 * @param {any} app
 * @param {any} query
 * @param {string} drive
 * @param {string} path
 * @param {{ expect?: null, blobs?: any, changed?: string, partBytes?: number }} [options]
 * @returns {Promise<Uint8Array<ArrayBuffer> | null>}
 */
/**
 * @param {any} app
 * @param {any} query
 * @param {string} drive
 * @param {string} path
 * @param {{ expect?: any, blobs?: any, changed?: string, partBytes?: number }} [options]
 * @returns {Promise<Uint8Array<ArrayBuffer> | null>}
 */
export async function readDriveFile(app, query, drive, path, { expect = null, blobs = new Map(), changed = 'OS_DRIVE_FILE_CHANGED', partBytes = 65536 } = {}) {
  let want = expect
  if (want === null) {
    want = await query(drive, { query: 'stat', arguments: { path } })
    if (want?.kind !== 'file') return null
  }
  const size = want.size
  if (!Number.isSafeInteger(size) || size < 0) throw new Error(changed)
  const bytes = new Uint8Array(size)
  const readPart = async offset => {
    const length = Math.min(partBytes, size - offset)
    const part = await readDriveRange(app, query, drive, { path, offset, length }, blobs)
    if (part?.size !== size || part.offset !== offset || part.length !== length || typeof part.base64 !== 'string' ||
        (want.version !== undefined && (part.version !== want.version || (part.pageRoot ?? null) !== (want.pageRoot ?? null) ||
          (!want.pageRoot && part.ref !== want.ref)))) throw new Error(changed)
    const decoded = base64ToBytes(part.base64)
    if (decoded.length !== length) throw new Error(changed)
    bytes.set(decoded, offset)
  }
  await readPart(0)
  const rest = []
  for (let offset = partBytes; offset < size; offset += partBytes) rest.push(offset)
  await Promise.all(rest.map(readPart))
  return bytes
}
