// SPDX-License-Identifier: MIT
//! Reading drive files from the host, whichever way the drive stores them. Portable.
import { base64ToBytes, bytesToBase64 } from './base64.mjs'

const REF = /^cas:sha256-[0-9a-f]{64}$/u
const TEXT = new TextDecoder()

/** @param {unknown} n @returns {n is number} */
const isCount = n => Number.isSafeInteger(n) && Number(n) >= 0

/** @import { CasRef, OsApp, VfsEntry, VfsRange, VfsRangeRequest } from './shapes.mjs' */
/** @typedef {Pick<OsApp, 'content'>} BlobApp what reads a file stored by reference */
/** @typedef {(drive: string, query: { query: string, arguments: VfsRangeRequest }) => Promise<unknown>} DriveQuery */
/** @typedef {Map<CasRef, Uint8Array>} BlobCache whole blobs, by reference */
/** @typedef {Pick<VfsEntry, 'size'> & Partial<VfsEntry>} ExpectedFile what a file must be: a `stat` answer, or its size alone */

/**
 * A `chronolog/vfs` `readRange` answer through `query`, with the bytes of a file stored by
 * reference (an entry with a `ref` and no `pageRoot`, as a shell command records a large file)
 * read through `app.content` (public blobs up to 16 MiB): the answer a file in pages gives.
 * `blobs` keeps whole blobs across one caller's reads.
 * @param {BlobApp} app
 * @param {DriveQuery} query
 * @param {string} drive
 * @param {VfsRangeRequest} args
 * @param {BlobCache} [blobs]
 * @returns {Promise<VfsRange | null>} null when there is no file at the path
 */
export async function readDriveRange(app, query, drive, args, blobs = new Map()) {
  const res = /** @type {VfsRange | null} */ (await query(drive, { query: 'readRange', arguments: args }))
  if (!res || res.pageRoot || typeof res.ref !== 'string' || !REF.test(res.ref)) return res
  let bytes = blobs.get(res.ref)
  if (bytes === undefined) {
    const read = await app.content?.get(res.ref.slice('cas:sha256-'.length))
    if (!read) throw new Error(`CAS_MISSING_NODE:${res.ref}`)
    bytes = read
    blobs.set(res.ref, bytes)
  }
  if (bytes.byteLength !== res.size) throw new Error('OS_DRIVE_BLOB_SIZE_MISMATCH')
  const size = bytes.byteLength
  const offset = isCount(args?.offset) ? Math.min(args.offset, size) : 0
  const wanted = isCount(args?.length) ? args.length : size - offset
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
 * @param {BlobApp} app
 * @param {DriveQuery} query
 * @param {string} drive
 * @param {string} path
 * @param {{ expect: ExpectedFile, blobs?: BlobCache, changed?: string, partBytes?: number }} options with `expect`, the file is not looked up: it is bytes or it throws
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
/**
 * @overload
 * @param {BlobApp} app
 * @param {DriveQuery} query
 * @param {string} drive
 * @param {string} path
 * @param {{ expect?: null, blobs?: BlobCache, changed?: string, partBytes?: number }} [options]
 * @returns {Promise<Uint8Array<ArrayBuffer> | null>}
 */
/**
 * @param {BlobApp} app
 * @param {DriveQuery} query
 * @param {string} drive
 * @param {string} path
 * @param {{ expect?: ExpectedFile | null, blobs?: BlobCache, changed?: string, partBytes?: number }} [options]
 * @returns {Promise<Uint8Array<ArrayBuffer> | null>}
 */
export async function readDriveFile(app, query, drive, path, { expect = null, blobs = new Map(), changed = 'OS_DRIVE_FILE_CHANGED', partBytes = 65536 } = {}) {
  let want = expect
  if (want === null) {
    want = /** @type {VfsEntry | null} */ (await query(drive, { query: 'stat', arguments: { path } }))
    if (want?.kind !== 'file') return null
  }
  const { size, version, pageRoot, ref } = want
  if (!isCount(size)) throw new Error(changed)
  const bytes = new Uint8Array(size)
  const readPart = async (/** @type {number} */ offset) => {
    const length = Math.min(partBytes, size - offset)
    const part = await readDriveRange(app, query, drive, { path, offset, length }, blobs)
    if (part?.size !== size || part.offset !== offset || part.length !== length || typeof part.base64 !== 'string' ||
        (version !== undefined && (part.version !== version || (part.pageRoot ?? null) !== (pageRoot ?? null) ||
          (!pageRoot && part.ref !== ref)))) throw new Error(changed)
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
