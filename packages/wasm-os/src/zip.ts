// SPDX-License-Identifier: MIT
// Reads zip archives without dependencies: Python wheels, and the library trees of the starter tools.
import { inflateRawSync } from 'node:zlib'

function validZipMember(name: string) {
  return name.length <= 512 && !/[\\\0]/u.test(name) &&
    name.split('/').every(part => part && part !== '.' && part !== '..' && part !== '__proto__')
}

/** `extractZipEntries`' default ceiling on what it inflates. */
export const ZIP_MAX_BYTES = 256 * 1024 * 1024

/**
 * The files of a zip archive, such as a Python wheel, by path. `select(path)`: inflate only the entries it accepts.
 * `maxBytes`: the most the selected entries may hold uncompressed, together (default 256 MiB: a
 * scientific wheel such as SciPy's holds over 80 MiB); more is `ZIP_TOO_LARGE`. An entry whose
 * local header disagrees with the central directory is `ZIP_INVALID_ENTRY`.
 */
export function extractZipEntries(zipBytes: Uint8Array | ArrayBuffer, { select = () => true, maxBytes = ZIP_MAX_BYTES }: { select?: (path: string) => boolean, maxBytes?: number } = {}): Record<string, Buffer> {
  const buf = zipBytes instanceof Uint8Array ? Buffer.from(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength) : Buffer.from(zipBytes)
  // Locate End of Central Directory (EOCD, signature 0x06054b50)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('ZIP_EOCD_NOT_FOUND')
  const cdCount = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const files: Record<string, Buffer> = Object.create(null)
  let budget = maxBytes
  let pos = cdOffset
  for (let i = 0; i < cdCount; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('ZIP_CD_SIGNATURE_INVALID')
    const method = buf.readUInt16LE(pos + 10)
    const originalSize = buf.readUInt32LE(pos + 24)
    const encrypted = buf.readUInt16LE(pos + 8) & 1
    const compSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOff = buf.readUInt32LE(pos + 42)
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen
    if (name.endsWith('/')) continue
    if (!validZipMember(name) || Object.hasOwn(files, name) || encrypted) {
      throw new Error(`ZIP_UNSAFE_PATH:${name}`)
    }
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('ZIP_LOCAL_SIGNATURE_INVALID')
    const lNameLen = buf.readUInt16LE(localOff + 26)
    const lExtraLen = buf.readUInt16LE(localOff + 28)
    const dataStart = localOff + 30 + lNameLen + lExtraLen
    if (dataStart + compSize > cdOffset || buf.subarray(localOff + 30, localOff + 30 + lNameLen).toString('utf8') !== name) throw new Error('ZIP_INVALID_ENTRY')
    if (!select(name)) continue
    if (originalSize > budget) throw new Error(`ZIP_TOO_LARGE:${name}`)
    budget -= originalSize
    const raw = buf.subarray(dataStart, dataStart + compSize)
    if (method === 0) files[name] = raw
    else if (method === 8) files[name] = inflateRawSync(raw, { maxOutputLength: Math.max(1, originalSize) })
    else throw new Error(`ZIP_UNSUPPORTED_METHOD:${method}`)
    if (files[name].length !== originalSize) throw new Error('ZIP_SIZE_MISMATCH')
  }
  return files
}
