// SPDX-License-Identifier: MIT
//! Reading drive files from the host, whichever way the drive stores them. Portable.
import { base64ToBytes, bytesToBase64 } from './base64.ts'

const REF = /^cas:sha256-[0-9a-f]{64}$/u
const TEXT = new TextDecoder()

const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0

import type { CasRef, OsApp, VfsEntry, VfsRange, VfsRangeRequest } from './shapes.ts'
/** what reads a file stored by reference */
export type BlobApp = Pick<OsApp, 'content'>
export type DriveQuery = (drive: string, query: { query: string, arguments: VfsRangeRequest }) => Promise<unknown>
/** whole blobs, by reference */
export type BlobCache = Map<CasRef, Uint8Array>
/** what a file must be: a `stat` answer, or its size alone */
export type ExpectedFile = Pick<VfsEntry, 'size'> & Partial<VfsEntry>

/**
 * A `chronolog/vfs` `readRange` answer through `query`, with the bytes of a file stored by
 * reference (an entry with a `ref` and no `pageRoot`, as a shell command records a large file)
 * read through `app.content` (public blobs up to 16 MiB): the answer a file in pages gives.
 * `blobs` keeps whole blobs across one caller's reads.
 */
export async function readDriveRange(app: BlobApp, query: DriveQuery, drive: string, args: VfsRangeRequest, blobs: BlobCache = new Map()): Promise<VfsRange | null> {
  const res = (await query(drive, { query: 'readRange', arguments: args }) as VfsRange | null)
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
 */
export function readDriveFile(app: BlobApp, query: DriveQuery, drive: string, path: string, options: { expect: ExpectedFile, blobs?: BlobCache, changed?: string, partBytes?: number }): Promise<Uint8Array<ArrayBuffer>>
export function readDriveFile(app: BlobApp, query: DriveQuery, drive: string, path: string, options?: { expect?: null, blobs?: BlobCache, changed?: string, partBytes?: number }): Promise<Uint8Array<ArrayBuffer> | null>
export async function readDriveFile(app: BlobApp, query: DriveQuery, drive: string, path: string, { expect = null, blobs = new Map(), changed = 'OS_DRIVE_FILE_CHANGED', partBytes = 65536 }: { expect?: ExpectedFile | null, blobs?: BlobCache, changed?: string, partBytes?: number } = {}): Promise<Uint8Array<ArrayBuffer> | null> {
  let want = expect
  if (want === null) {
    want = (await query(drive, { query: 'stat', arguments: { path } }) as VfsEntry | null)
    if (want?.kind !== 'file') return null
  }
  const { size, version, pageRoot, ref } = want
  if (!isCount(size)) throw new Error(changed)
  const checkPart = (part: VfsRange | null, offset: number, length: number): part is VfsRange =>
    part !== null && part.size === size && part.offset === offset && part.length === length &&
    (version === undefined || (part.version === version && (part.pageRoot ?? null) === (pageRoot ?? null) &&
      (!pageRoot ? part.ref === ref : true)))
  const firstLength = Math.min(partBytes, size)
  const first = await readDriveRange(app, query, drive, { path, offset: 0, length: firstLength }, blobs)
  if (!checkPart(first, 0, firstLength) || typeof first.base64 !== 'string') throw new Error(changed)
  // A file stored by reference already has its whole verified blob cached in `blobs` after `readDriveRange(0)`.
  // Return a fresh copy directly instead of issuing O(size / partBytes) redundant VFS queries + base64 round-trips.
  if (!first.pageRoot && typeof first.ref === 'string') {
    const whole = blobs.get(first.ref)
    if (whole && whole.byteLength === size) return new Uint8Array(whole)
  }
  const bytes = new Uint8Array(size)
  const firstDecoded = base64ToBytes(first.base64)
  if (firstDecoded.length !== firstLength) throw new Error(changed)
  bytes.set(firstDecoded, 0)
  if (size <= partBytes) return bytes
  const readPart = async (offset: number) => {
    const length = Math.min(partBytes, size - offset)
    const part = await readDriveRange(app, query, drive, { path, offset, length }, blobs)
    if (!checkPart(part, offset, length) || typeof part.base64 !== 'string') throw new Error(changed)
    const decoded = base64ToBytes(part.base64)
    if (decoded.length !== length) throw new Error(changed)
    bytes.set(decoded, offset)
  }
  const rest: number[] = []
  for (let offset = partBytes; offset < size; offset += partBytes) rest.push(offset)
  await Promise.all(rest.map(readPart))
  return bytes
}
