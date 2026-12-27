// SPDX-License-Identifier: MIT
// A zip archive of a package's library tree (`<name>.lib.zip`), without times or modes: the same files give the same bytes.
import { crc32, deflateRawSync } from 'node:zlib'

export function zip(files: Readonly<Record<string, Uint8Array>>): Buffer {
  const parts: Buffer[] = [], directory: Buffer[] = []
  let at = 0
  for (const name of Object.keys(files).sort()) {
    const bytes = files[name]!, path = Buffer.from(name), data = deflateRawSync(bytes, { level: 9 })
    // What the entry and its line in the directory both say: version 2.0, UTF-8 names, deflate, 1980-01-01
    const common = Buffer.alloc(26)
    common.writeUInt16LE(20, 0)
    common.writeUInt16LE(0x800, 2)
    common.writeUInt16LE(8, 4)
    common.writeUInt16LE(0x21, 8)
    common.writeUInt32LE(crc32(bytes), 10)
    common.writeUInt32LE(data.length, 14)
    common.writeUInt32LE(bytes.length, 18)
    common.writeUInt16LE(path.length, 22)
    parts.push(Buffer.from([0x50, 0x4b, 3, 4]), common, path, data)
    const place = Buffer.alloc(14)
    place.writeUInt32LE(at, 10)
    directory.push(Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), common, place, path)
    at += 30 + path.length + data.length
  }
  const listed = Buffer.concat(directory), end = Buffer.alloc(22), count = Object.keys(files).length
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(count, 8)
  end.writeUInt16LE(count, 10)
  end.writeUInt32LE(listed.length, 12)
  end.writeUInt32LE(at, 16)
  return Buffer.concat([...parts, listed, end])
}
