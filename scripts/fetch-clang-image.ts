#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Fetch the OS's packed C/C++ toolchain into packages/nix-autoport/artifacts/clang/, checked:
//   node scripts/fetch-clang-image.ts [--archive <path or https URL>] [--sha256 <hex>]
//                                      [--index <clang.json>] [--out <dir>]
// The archive is a tar (zstd- or gzip-compressed, or plain) of artifacts/clang/ as
// scripts/build-clang-image.ts writes it, made reproducibly:
//   tar --format=posix --pax-option=delete=atime,delete=ctime --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
//     -C packages/nix-autoport/artifacts -cf - clang | zstd -12 -T1 > clang-image-<llvm>-<rev>.tar.zst
// Its sha256 must be --sha256, else the pin (CLANG_IMAGE_ARCHIVE in packages/wasm-os/src/clang-image.ts).
// Then every file must be one clang.json lists, with its sha256, and every file clang.json lists
// must be there; anything else refuses the whole archive and leaves the output as it was.
// --archive defaults to the pin's URL; a local path is read as is.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { decompress, readTar as readTarEntries } from './tar.ts'
import { CLANG_IMAGE_ARCHIVE, CLANG_IMAGE_FORMAT } from '../packages/wasm-os/src/clang-image.ts'

const repo = resolve(import.meta.dirname, '..')
const HEX64 = /^[0-9a-f]{64}$/u
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const fail = (code: string): never => { throw new Error(code) }

export { decompress } from './tar.ts'

/** The entries of a tar (`readTar` in tar.ts), refusals coded CLANG_IMAGE_ARCHIVE_*. */
export const readTar = (tar: Uint8Array) => readTarEntries(tar, 'CLANG_IMAGE')

export interface ClangImageIndex {
  format?: string
  llvm?: string
  dir?: string
  files?: Record<string, string>
}

/**
 * The toolchain's files in `archive` (bytes), checked: the archive against `sha256`, then each file
 * below `index.dir` against `index.files`. Returns Map(path below the dir → bytes).
 */
export function unpackClangImage(archive: Uint8Array, { index, sha256: expected }: { index?: ClangImageIndex, sha256?: string | null }) {
  if (typeof expected !== 'string' || !HEX64.test(expected)) fail('CLANG_IMAGE_ARCHIVE_UNPINNED')
  if (sha256(archive) !== expected) fail('CLANG_IMAGE_ARCHIVE_DIGEST_MISMATCH')
  if (!index || index.format !== CLANG_IMAGE_FORMAT || typeof index.dir !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(index.dir) || !index.files || typeof index.files !== 'object') {
    fail('CLANG_IMAGE_INDEX_INVALID')
  }
  const checkedIndex = index!
  const indexDir = checkedIndex.dir!
  const indexFiles = checkedIndex.files!
  const files = new Map<string, Uint8Array>()
  for (const entry of readTar(decompress(archive))) {
    if (entry.path === indexDir && entry.type === 'dir') continue
    if (!entry.path.startsWith(`${indexDir}/`)) fail(`CLANG_IMAGE_EXTRA_FILE:${entry.path}`)
    if (entry.type === 'dir') continue
    const path = entry.path.slice(indexDir.length + 1)
    if (!Object.hasOwn(indexFiles, path) || files.has(path)) fail(`CLANG_IMAGE_EXTRA_FILE:${path}`)
    if (sha256(entry.data) !== indexFiles[path]) fail(`CLANG_IMAGE_FILE_DRIFT:${path}`)
    files.set(path, entry.data)
  }
  for (const path of Object.keys(indexFiles)) if (!files.has(path)) fail(`CLANG_IMAGE_FILE_MISSING:${path}`)
  return files
}

/** Replace `out` with `files`, written beside it first, so a failure leaves `out` as it was. */
export function installClangImage(files: Map<string, Uint8Array>, out: string) {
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

async function readArchive(source: string): Promise<Uint8Array> {
  if (!/^https:\/\//u.test(source)) return new Uint8Array(readFileSync(resolve(source)))
  const response = await fetch(source)
  if (!response.ok) fail(`CLANG_IMAGE_ARCHIVE_FETCH:${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

/** Whether each file `index` names is in `out`, as it names it. */
function isPresent(index: ClangImageIndex, out: string) {
  return Object.entries(index.files ?? {}).every(([path, digest]) => { try { return sha256(readFileSync(join(out, path))) === digest } catch { return false } })
}

/** Fetch the archive into `out` unless its files are there; one that is named is always read. Answers what it did. */
export async function fetchClangImage({ indexPath = join(repo, 'packages/nix-autoport/clang.json'), out, archive, sha256: expected = CLANG_IMAGE_ARCHIVE.sha256 }: {
  indexPath?: string, out?: string | undefined, archive?: string | undefined, sha256?: string | undefined
} = {}) {
  let index: ClangImageIndex
  try { index = JSON.parse(readFileSync(indexPath, 'utf8')) as ClangImageIndex } catch { return fail(`CLANG_IMAGE_INDEX_MISSING:${indexPath}`) }
  const to = resolve(out ?? join(dirname(indexPath), 'artifacts', index.dir ?? 'clang'))
  if (archive === undefined && isPresent(index, to)) return 'clang: every indexed file is present'
  const files = unpackClangImage(await readArchive(archive ?? CLANG_IMAGE_ARCHIVE.url), { index, sha256: expected })
  installClangImage(files, to)
  const bytes = [...files.values()].reduce((n, b) => n + b.length, 0)
  return `clang ${index.llvm}: ${files.size} files, ${(bytes / 2 ** 20).toFixed(1)} MiB checked into ${to}`
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { archive: { type: 'string' }, sha256: { type: 'string' }, index: { type: 'string' }, out: { type: 'string' } } })
  console.log(await fetchClangImage({ ...values.index !== undefined && { indexPath: values.index }, archive: values.archive, sha256: values.sha256, out: values.out }))
}
