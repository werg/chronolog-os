#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Fetch the OS's packed C/C++ toolchain into packages/nix-autoport/artifacts/clang/, checked:
//   node scripts/fetch-clang-image.mjs [--archive <path or https URL>] [--sha256 <hex>]
//                                      [--index <clang.json>] [--out <dir>]
// The archive is a tar (zstd- or gzip-compressed, or plain) of artifacts/clang/ as
// scripts/build-clang-image.mjs writes it, made reproducibly:
//   tar --format=posix --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
//     -C packages/nix-autoport/artifacts -cf - clang | zstd -19 -T0 > clang-image-<llvm>-<rev>.tar.zst
// Its sha256 must be --sha256, else the pin (CLANG_IMAGE_ARCHIVE in packages/wasm-os/src/clang-image.mjs).
// Then every file must be one clang.json lists, with its sha256, and every file clang.json lists
// must be there; anything else refuses the whole archive and leaves the output as it was.
// --archive defaults to the pin's URL; a local path is read as is.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { gunzipSync, zstdDecompressSync } from 'node:zlib'
import { CLANG_IMAGE_ARCHIVE, CLANG_IMAGE_FORMAT } from '../packages/wasm-os/src/clang-image.mjs'

const repo = resolve(import.meta.dirname, '..')
const HEX64 = /^[0-9a-f]{64}$/u
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const fail = code => { throw new Error(code) }

/** The bytes of a tar, from a zstd, gzip or plain archive. */
export function decompress(bytes) {
  if (bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd) return new Uint8Array(zstdDecompressSync(bytes))
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return new Uint8Array(gunzipSync(bytes))
  return bytes
}

const text = (block, at, length) => {
  const field = block.subarray(at, at + length)
  const end = field.indexOf(0)
  return new TextDecoder().decode(end < 0 ? field : field.subarray(0, end))
}

function octal(block, at, length) {
  if (block[at] & 0x80) { // base-256, for sizes past 8 GiB
    let n = 0n
    for (let i = at + 1; i < at + length; i++) n = (n << 8n) | BigInt(block[i])
    return Number(n)
  }
  const digits = text(block, at, length).trim()
  if (!/^[0-7]*$/u.test(digits)) fail('CLANG_IMAGE_ARCHIVE_CORRUPT')
  return digits ? parseInt(digits, 8) : 0
}

/** pax records (`<len> key=value\n`). */
function paxRecords(bytes) {
  const out = {}
  const body = new TextDecoder().decode(bytes)
  for (let at = 0; at < body.length;) {
    const space = body.indexOf(' ', at)
    const length = Number(body.slice(at, space))
    if (!(length > 0) || space < 0) fail('CLANG_IMAGE_ARCHIVE_CORRUPT')
    const record = body.slice(space + 1, at + length - 1)
    const eq = record.indexOf('=')
    out[record.slice(0, eq)] = record.slice(eq + 1)
    at += length
  }
  return out
}

/**
 * The entries of a tar (ustar, pax or GNU long names): `[{ path, type: 'file' | 'dir', data }]`.
 * Any other entry (a link, a device) or a path that leaves the archive is refused.
 */
export function readTar(tar) {
  const entries = []
  let longName = null
  for (let at = 0; ;) {
    if (at + 512 > tar.length) fail('CLANG_IMAGE_ARCHIVE_CORRUPT')
    const block = tar.subarray(at, at + 512)
    if (block.every(b => b === 0)) break
    const size = octal(block, 124, 12)
    const type = String.fromCharCode(block[156] || 0x30)
    const data = tar.subarray(at + 512, at + 512 + size)
    if (data.length !== size) fail('CLANG_IMAGE_ARCHIVE_CORRUPT')
    at += 512 + Math.ceil(size / 512) * 512
    if (type === 'x') { longName = paxRecords(data).path ?? longName; continue }
    if (type === 'L') { longName = text(data, 0, data.length); continue }
    if (type === 'g') continue
    const prefix = text(block, 257, 6) === 'ustar' ? text(block, 345, 155) : ''
    const name = longName ?? (prefix ? `${prefix}/${text(block, 0, 100)}` : text(block, 0, 100))
    longName = null
    if (type !== '0' && type !== '5') fail(`CLANG_IMAGE_ARCHIVE_ENTRY:${name}`)
    const parts = name.split('/').filter(part => part !== '' && part !== '.')
    if (name.startsWith('/') || parts.includes('..') || !parts.length) fail(`CLANG_IMAGE_ARCHIVE_ENTRY:${name}`)
    entries.push({ path: parts.join('/'), type: type === '5' ? 'dir' : 'file', data })
  }
  return entries
}

/**
 * The toolchain's files in `archive` (bytes), checked: the archive against `sha256`, then each file
 * below `index.dir` against `index.files`. Returns Map(path below the dir → bytes).
 */
export function unpackClangImage(archive, { index, sha256: expected }) {
  if (typeof expected !== 'string' || !HEX64.test(expected)) fail('CLANG_IMAGE_ARCHIVE_UNPINNED')
  if (sha256(archive) !== expected) fail('CLANG_IMAGE_ARCHIVE_DIGEST_MISMATCH')
  if (index?.format !== CLANG_IMAGE_FORMAT || typeof index.dir !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(index.dir) || !index.files || typeof index.files !== 'object') {
    fail('CLANG_IMAGE_INDEX_INVALID')
  }
  const files = new Map()
  for (const entry of readTar(decompress(archive))) {
    if (entry.path === index.dir && entry.type === 'dir') continue
    if (!entry.path.startsWith(`${index.dir}/`)) fail(`CLANG_IMAGE_EXTRA_FILE:${entry.path}`)
    if (entry.type === 'dir') continue
    const path = entry.path.slice(index.dir.length + 1)
    if (!Object.hasOwn(index.files, path) || files.has(path)) fail(`CLANG_IMAGE_EXTRA_FILE:${path}`)
    if (sha256(entry.data) !== index.files[path]) fail(`CLANG_IMAGE_FILE_DRIFT:${path}`)
    files.set(path, entry.data)
  }
  for (const path of Object.keys(index.files)) if (!files.has(path)) fail(`CLANG_IMAGE_FILE_MISSING:${path}`)
  return files
}

/** Replace `out` with `files`, written beside it first, so a failure leaves `out` as it was. */
export function installClangImage(files, out) {
  const staging = `${out}.fetch-${process.pid}`
  rmSync(staging, { recursive: true, force: true })
  try {
    for (const [path, data] of files) {
      mkdirSync(dirname(join(staging, path)), { recursive: true })
      writeFileSync(join(staging, path), data)
    }
    rmSync(out, { recursive: true, force: true })
    mkdirSync(dirname(out), { recursive: true })
    renameSync(staging, out)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

async function readArchive(source) {
  if (!/^https:\/\//u.test(source)) return new Uint8Array(readFileSync(resolve(source)))
  const response = await fetch(source)
  if (!response.ok) fail(`CLANG_IMAGE_ARCHIVE_FETCH:${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

async function main() {
  const { values } = parseArgs({ options: {
    archive: { type: 'string' }, sha256: { type: 'string' },
    index: { type: 'string', default: join(repo, 'packages/nix-autoport/clang.json') },
    out: { type: 'string' },
  } })
  const source = values.archive ?? CLANG_IMAGE_ARCHIVE.url
  const expected = values.sha256 ?? CLANG_IMAGE_ARCHIVE.sha256
  // TODO(clang-image archive): fails until the archive is published and pinned in clang-image.mjs.
  if (typeof source !== 'string' || !source || typeof expected !== 'string') {
    fail('CLANG_IMAGE_ARCHIVE_UNPINNED: no published archive is pinned yet (CLANG_IMAGE_ARCHIVE in packages/wasm-os/src/clang-image.mjs); ' +
      'pass --archive <path or URL> --sha256 <hex>, or build it: scripts/build-clang-image.mjs')
  }
  let index
  try {
    index = JSON.parse(readFileSync(values.index, 'utf8'))
  } catch {
    fail(`CLANG_IMAGE_INDEX_MISSING:${values.index}`)
  }
  const out = resolve(values.out ?? join(dirname(values.index), 'artifacts', index?.dir ?? 'clang'))
  const files = unpackClangImage(await readArchive(source), { index, sha256: expected })
  installClangImage(files, out)
  const bytes = [...files.values()].reduce((n, b) => n + b.length, 0)
  console.log(`clang ${index.llvm}: ${files.size} files, ${(bytes / 2 ** 20).toFixed(1)} MiB checked into ${out}`)
}

if (process.argv[1] === import.meta.filename) await main()
