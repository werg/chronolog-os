// SPDX-License-Identifier: MIT
// Packs a source tree (nixpkgs at one revision) for the `nix` command: an index of every name, and
// the contents in data files. A run mounts the package at /pkg/<name> and loads its `lib` (the index
// and the files most evaluations read) at once and parts of the rest as it touches them, so a device
// fetches a few MB of a 200 MB tree. src/source.rs describes the format; index.mjs stores it.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'

export const SOURCE_FORMAT = 'chronolog-nix-source/v1'
/** Files are deflated together, in blocks of this much or of one larger file. */
const BLOCK_BYTES = 64 * 1024
/** A data file outside `lib`: whole CAS chunks, so that `putSourceTree` joins them without a copy. */
export const PART_BYTES = 512 * 1024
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
  const hotFiles = [...early].sort(([a, i], [b, j]) => i - j || a - b).map(([file]) => file)
  const rest = files.map((_, i) => i).filter(i => !early.has(i))
  // Expressions apart from what they build from: an evaluation that needs one needs more of them.
  const isNix = (/** @type {number} */ i) => files[i].path.endsWith('.nix')
  const areas = [rest.filter(isNix), rest.filter(i => !isNix(i))]

  /** @type {Record<string, Uint8Array>} */
  const out = {}
  const fileTable = Buffer.alloc(files.length * 12)
  /** @type {{ at: number, stored: number, size: number }[]} */
  const blocks = []
  /** The contents of `list` in blocks one after another; none lies in two parts that fits in one. */
  const pack = (/** @type {readonly number[]} */ list, /** @type {number} */ start, /** @type {number} */ part) => {
    /** @type {Uint8Array[]} */
    const packed = []
    /** @type {Uint8Array[]} */
    let held = []
    let at = start, size = 0
    const close = () => {
      if (held.length === 0) return
      const stored = deflateRawSync(Buffer.concat(held), { level: 9 })
      const left = part - at % part
      if (stored.length > left && stored.length <= part) {
        packed.push(Buffer.alloc(left))
        at += left
      }
      blocks.push({ at, stored: stored.length, size })
      packed.push(stored)
      at += stored.length
      held = []
      size = 0
    }
    for (const i of list) {
      const contents = readFileSync(join(root, files[i].path))
      if (size + contents.length > BLOCK_BYTES) close()
      for (const [k, value] of [blocks.length, size, contents.length].entries()) fileTable.writeUInt32LE(value, i * 12 + k * 4)
      held.push(contents)
      size += contents.length
    }
    close()
    return Buffer.concat(packed)
  }
  if (hotFiles.length > 0) out['lib/data'] = pack(hotFiles, 0, Infinity)
  const hotBlocks = blocks.length
  let end = 0
  const partCounts = areas.map((area, k) => {
    const data = pack(area, end, PART_BYTES)
    const count = Math.ceil(data.length / PART_BYTES)
    for (let i = 0; i < count; i++) {
      const part = Buffer.alloc(PART_BYTES)
      data.copy(part, 0, i * PART_BYTES)
      out[`data/${k}/p${i}`] = part
    }
    end += count * PART_BYTES
    return count
  })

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
  const header = Buffer.alloc(40)
  header.write('CNIXSRC2', 'latin1')
  for (const [k, value] of [dirs.length, first, files.length, blocks.length, namesLength, hotBlocks, ...partCounts].entries()) header.writeUInt32LE(value, 8 + k * 4)
  const blockTable = Buffer.alloc(blocks.length * 12)
  for (const [i, { at, stored, size }] of blocks.entries()) for (const [k, value] of [at, stored, size].entries()) blockTable.writeUInt32LE(value, i * 12 + k * 4)
  out['lib/index'] = Buffer.concat([header, dirTable, entryTable, fileTable, blockTable, ...names])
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
