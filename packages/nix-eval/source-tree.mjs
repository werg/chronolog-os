// SPDX-License-Identifier: MIT
// Packs a source tree (nixpkgs at one revision) for the `nix` command: an index of every name, and
// the contents in data files of about 512 KiB. A run mounts the package at /pkg/<name> and loads its
// `lib` (the index and the files most evaluations read) at once and the other data files it touches
// one by one, so a device fetches a few MB of a 200 MB tree. src/source.rs describes the format.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'

export const SOURCE_FORMAT = 'chronolog-nix-source/v1'
const DATA_BYTES = 512 * 1024
const FILE = 0, EXECUTABLE = 1, SYMLINK = 2, DIR = 3

/** @typedef {{ name: Buffer, kind: number, path: string, dir: number, target: Buffer | null }} Entry */
/** @typedef {{ entries: Entry[], first: number }} Dir */
/** @typedef {{ name?: string, rev?: string, lastModified?: number, hot?: readonly string[] }} SourceInfo */

/** A string in a Nix archive: its length, its bytes, and zeros up to a multiple of eight. */
function narString(/** @type {Uint8Array | string} */ value) {
  const bytes = typeof value === 'string' ? Buffer.from(value) : value
  const out = Buffer.alloc(8 + Math.ceil(bytes.length / 8) * 8)
  out.writeBigUInt64LE(BigInt(bytes.length))
  out.set(bytes, 8)
  return out
}
const nar = (/** @type {(Uint8Array | string)[]} */ ...values) => Buffer.concat(values.map(narString))

/**
 * The files of the package that serves the tree at `root`: path below the package -> bytes.
 * `hot` lists the files (paths below `root`) most evaluations read, in the order they read them.
 * @param {string} root
 * @param {SourceInfo} [info]
 * @returns {{ files: Record<string, Uint8Array>, narHash: string }}
 */
export function packSourceTree(root, { name = 'source', rev, lastModified, hot = [] } = {}) {
  /** @type {Dir[]} */
  const dirs = []
  /** @type {{ hash: Buffer, size: number }[]} */
  const narHashes = []
  /** Nix archives being hashed: the directory at hand's and its ancestors'. @type {{ hash: import('node:crypto').Hash, size: number }[]} */
  const open = []
  const write = (/** @type {Uint8Array} */ bytes) => {
    for (const at of open) { at.hash.update(bytes); at.size += bytes.length }
  }
  /** @type {Map<string, number>} */
  const fileNumbers = new Map()
  /** @type {{ path: string, sha256: string }[]} */
  const files = []
  const fileOf = (/** @type {string} */ path, /** @type {Buffer} */ bytes) => {
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const known = fileNumbers.get(sha256)
    if (known !== undefined) return known
    fileNumbers.set(sha256, files.length)
    files.push({ path, sha256 })
    return files.length - 1
  }

  const walk = (/** @type {string} */ path) => {
    const number = dirs.length
    /** @type {Dir} */
    const dir = { entries: [], first: 0 }
    dirs.push(dir)
    open.push({ hash: createHash('sha256').update(nar('nix-archive-1')), size: narString('nix-archive-1').length })
    write(nar('(', 'type', 'directory'))
    const names = readdirSync(join(root, path), { encoding: 'buffer' }).sort(Buffer.compare)
    for (const bytes of names) {
      const below = path === '' ? bytes.toString() : `${path}/${bytes}`
      if (!Buffer.from(below).subarray(-bytes.length).equals(bytes)) throw new Error(`NIX_SOURCE_NAME_NOT_UTF8:${below}`)
      const stat = lstatSync(join(root, below))
      /** @type {Entry} */
      const entry = { name: bytes, kind: FILE, path: below, dir: 0, target: null }
      write(nar('entry', '(', 'name', bytes, 'node'))
      if (stat.isDirectory()) {
        entry.kind = DIR
        entry.dir = walk(below)
      } else if (stat.isSymbolicLink()) {
        entry.kind = SYMLINK
        entry.target = readlinkSync(join(root, below), { encoding: 'buffer' })
        write(nar('(', 'type', 'symlink', 'target', entry.target, ')'))
      } else if (stat.isFile()) {
        const contents = readFileSync(join(root, below))
        if (stat.mode & 0o100) entry.kind = EXECUTABLE
        write(entry.kind === EXECUTABLE ? nar('(', 'type', 'regular', 'executable', '', 'contents', contents, ')')
          : nar('(', 'type', 'regular', 'contents', contents, ')'))
        entry.dir = fileOf(below, contents)
      } else {
        throw new Error(`NIX_SOURCE_FILE_TYPE:${below}`)
      }
      write(nar(')'))
      dir.entries.push(entry)
    }
    const end = nar(')')
    write(end)
    const { hash, size } = /** @type {(typeof open)[number]} */ (open.pop())
    narHashes[number] = { hash: hash.digest(), size }
    return number
  }
  // A nested directory's archive is its parent's node without the archive's own header.
  walk('')

  const order = new Map(hot.map((path, i) => [path, i]))
  /** @type {Map<number, number>} the place of a hot file's contents */
  const early = new Map()
  for (const { entries } of dirs) for (const e of entries) {
    const at = order.get(e.path)
    if ((e.kind === FILE || e.kind === EXECUTABLE) && at !== undefined) early.set(e.dir, Math.min(at, early.get(e.dir) ?? at))
  }
  const sequence = files.map((_, i) => i).sort((a, b) => (early.get(a) ?? Infinity) - (early.get(b) ?? Infinity) || a - b)

  /** @type {Record<string, Uint8Array>} */
  const out = {}
  const fileTable = Buffer.alloc(files.length * 16)
  /** @type {Uint8Array[]} */
  let parts = []
  let held = 0, data = 0
  /** The data files below this number are hot. */
  let hotData = Infinity
  const flush = () => {
    if (parts.length === 0) return
    out[`${data < hotData ? 'lib/' : ''}data/${data}`] = Buffer.concat(parts)
    data++
    parts = []
    held = 0
  }
  for (const [k, i] of sequence.entries()) {
    // The last hot file ends its data file, so `lib` holds no others.
    if (k === early.size) { flush(); hotData = data }
    const contents = readFileSync(join(root, files[i].path))
    const deflated = deflateRawSync(contents, { level: 9 })
    const stored = deflated.length < contents.length ? deflated : contents
    if (held > 0 && held + stored.length > DATA_BYTES) flush()
    for (const [k, value] of [data, held, stored.length, contents.length].entries()) fileTable.writeUInt32LE(value, i * 16 + k * 4)
    parts.push(stored)
    held += stored.length
  }
  flush()
  hotData = Math.min(hotData, data)

  /** @type {Map<string, number>} */
  const known = new Map()
  /** @type {Buffer[]} */
  const names = []
  let namesLength = 0
  const nameAt = (/** @type {Buffer} */ bytes) => {
    const key = bytes.toString('latin1')
    let at = known.get(key)
    if (at === undefined) {
      at = namesLength
      known.set(key, at)
      names.push(bytes)
      namesLength += bytes.length
    }
    return at
  }
  let first = 0
  for (const dir of dirs) { dir.first = first; first += dir.entries.length }
  const dirTable = Buffer.alloc(dirs.length * 8), entryTable = Buffer.alloc(first * 16)
  for (const [i, dir] of dirs.entries()) {
    dirTable.writeUInt32LE(dir.first, i * 8)
    dirTable.writeUInt32LE(dir.entries.length, i * 8 + 4)
    for (const [k, e] of dir.entries.entries()) {
      const at = (dir.first + k) * 16
      entryTable.writeUInt32LE(nameAt(e.name), at)
      entryTable.writeUInt32LE(e.name.length, at + 4)
      entryTable.writeUInt32LE(e.kind + (e.target?.length ?? 0) * 256, at + 8)
      entryTable.writeUInt32LE(e.target === null ? e.dir : nameAt(e.target), at + 12)
    }
  }
  const header = Buffer.alloc(28)
  header.write('CNIXSRC1', 'latin1')
  for (const [k, value] of [dirs.length, first, files.length, namesLength, hotData].entries()) header.writeUInt32LE(value, 8 + k * 4)
  out['lib/index'] = Buffer.concat([header, dirTable, entryTable, fileTable, ...names])
  out['lib/narhashes'] = Buffer.concat(narHashes.map(({ hash, size }) => {
    const length = Buffer.alloc(8)
    length.writeBigUInt64LE(BigInt(size))
    return Buffer.concat([hash, length])
  }))
  const narHash = `sha256-${narHashes[0].hash.toString('base64')}`
  out['source.json'] = Buffer.from(JSON.stringify({ format: SOURCE_FORMAT, name, narHash,
    ...(rev !== undefined ? { rev } : {}), ...(lastModified !== undefined ? { lastModified } : {}) }) + '\n')
  return { files: out, narHash }
}
