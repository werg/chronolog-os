#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Fetch the preinstalled image's files (packages/nix-autoport/artifacts/ without clang/, and jobs/)
// as one checked archive, as scripts/fetch-clang-image.mjs does for the C/C++ toolchain:
//   node scripts/fetch-os-image.mjs [--archive <path or https URL>] [--verify] [--force]
// packages/nix-autoport/image-files.json (written by scripts/pack-os-image.mjs) is the index: every
// file's sha256, below packages/nix-autoport/, and the published archive's name, URL and sha256.
// The archive is checked against its sha256, then every file against the index, and every indexed
// file must be there; anything else refuses the whole archive and leaves the files as they were.
// A checked archive is kept in the cache ($CHRONOLOG_OS_IMAGE_CACHE, else
// $XDG_CACHE_HOME/chronolog-os/os-image, else ~/.cache/chronolog-os/os-image), so a second checkout
// or CI run (actions/cache) reads no network.
// Without an index (the files are committed) there is nothing to fetch. When every indexed file is
// present and matches (checked once, then recorded in .image-fetched beside the index), nothing is
// fetched either; --verify checks every file's digest again. Files that differ from the index (a
// local rebuild) are never replaced unless --force: index them with scripts/pack-os-image.mjs.
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { decompress, readTar } from './tar.mjs'

const repo = resolve(import.meta.dirname, '..')
export const IMAGE_DIR = join(repo, 'packages/nix-autoport')
export const OS_IMAGE_FILES_FORMAT = 'chronolog-os-image-files/v1'
export const OS_IMAGE_INDEX = 'image-files.json'
const STAMP = '.image-fetched'
const HEX64 = /^[0-9a-f]{64}$/u
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const fail = (code, cause) => { throw new Error(code, cause === undefined ? undefined : { cause }) }

/**
 * Whether `path` (below packages/nix-autoport/) is one of the image's fetched files: everything in
 * artifacts/ except the Clang toolchain (fetched by fetch-clang-image.mjs) and the jobs.
 */
export function isImageFile(path) {
  if (path.startsWith('jobs/')) return true
  if (!path.startsWith('artifacts/')) return false
  const top = path.split('/')[1]
  return top !== 'clang' && !top.includes('.fetch-')
}

/** The index in `dir`, checked, or null when there is none (the files are committed). */
export function readImageIndex(dir = IMAGE_DIR) {
  const path = join(dir, OS_IMAGE_INDEX)
  if (!existsSync(path)) return null
  let index
  try { index = JSON.parse(readFileSync(path, 'utf8')) } catch (error) { fail(`OS_IMAGE_INDEX_INVALID:${path}`, error) }
  const archive = index?.archive
  if (index?.format !== OS_IMAGE_FILES_FORMAT || !index.files || typeof index.files !== 'object' ||
      typeof archive?.url !== 'string' || typeof archive.sha256 !== 'string' || !HEX64.test(archive.sha256)) {
    fail(`OS_IMAGE_INDEX_INVALID:${path}`)
  }
  for (const [file, digest] of Object.entries(index.files)) {
    if (!isImageFile(file) || file.split('/').includes('..') || typeof digest !== 'string' || !HEX64.test(digest)) {
      fail(`OS_IMAGE_INDEX_INVALID:${file}`)
    }
  }
  return index
}

/** The first indexed file missing from `dir` (or, with `verify`, differing from the index), else null. */
export function firstImageDrift(dir, index, { verify = false } = {}) {
  for (const [file, digest] of Object.entries(index.files)) {
    const path = join(dir, file)
    if (!existsSync(path)) return `${file} missing`
    if (verify && sha256(readFileSync(path)) !== digest) return `${file} differs`
  }
  return null
}

/**
 * The first image file in `dir` that the index does not have as it is (a file it lacks, or one whose
 * bytes differ): a local rebuild that a fetch would replace. Null when there is none.
 */
export function firstLocalChange(dir, index) {
  for (const top of ['artifacts', 'jobs']) {
    if (!existsSync(join(dir, top))) continue
    for (const entry of readdirSync(join(dir, top), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const path = relative(dir, join(entry.parentPath, entry.name)).split('\\').join('/')
      if (!isImageFile(path)) continue
      if (!Object.hasOwn(index.files, path) || sha256(readFileSync(join(dir, path))) !== index.files[path]) return path
    }
  }
  return null
}

/**
 * The image's files in `archive` (bytes), checked: the archive against `index.archive.sha256`, then
 * each file against `index.files`. Returns Map(path below packages/nix-autoport → { data, mode }).
 */
export function unpackOsImage(archive, index) {
  if (sha256(archive) !== index.archive.sha256) fail('OS_IMAGE_ARCHIVE_DIGEST_MISMATCH')
  const files = new Map()
  for (const entry of readTar(decompress(archive), 'OS_IMAGE')) {
    if (entry.type === 'dir') continue
    if (!Object.hasOwn(index.files, entry.path) || files.has(entry.path)) fail(`OS_IMAGE_EXTRA_FILE:${entry.path}`)
    if (sha256(entry.data) !== index.files[entry.path]) fail(`OS_IMAGE_FILE_DRIFT:${entry.path}`)
    files.set(entry.path, { data: entry.data, mode: entry.mode })
  }
  for (const path of Object.keys(index.files)) if (!files.has(path)) fail(`OS_IMAGE_FILE_MISSING:${path}`)
  return files
}

/**
 * Replace each top directory the files fill (artifacts/<attr>, jobs) in `dir` with them, written
 * beside it first, so a refused archive changes nothing, and remove the image directories they do
 * not fill. Executable modes in the archive are kept.
 */
export function installOsImage(files, dir) {
  const tops = new Map()
  for (const [path, file] of files) {
    const parts = path.split('/')
    const top = parts[0] === 'jobs' ? 'jobs' : parts.slice(0, 2).join('/')
    if (!tops.has(top)) tops.set(top, [])
    tops.get(top).push([path.slice(top.length + 1), file])
  }
  const staged = []
  try {
    for (const [top, list] of tops) {
      const staging = join(dir, `${top}.fetch-${process.pid}`)
      rmSync(staging, { recursive: true, force: true })
      staged.push([top, staging])
      for (const [path, { data, mode }] of list) {
        const target = join(staging, path)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, data)
        if (mode & 0o111) chmodSync(target, 0o755)
      }
    }
    for (const [top, staging] of staged) {
      rmSync(join(dir, top), { recursive: true, force: true })
      renameSync(staging, join(dir, top))
    }
    // An image directory the index no longer has (a package dropped from the image) goes too.
    const current = existsSync(join(dir, 'artifacts')) ? readdirSync(join(dir, 'artifacts')).map(name => `artifacts/${name}`) : []
    for (const top of [...current, 'jobs']) {
      if (!tops.has(top) && isImageFile(`${top}/x`) && existsSync(join(dir, top))) rmSync(join(dir, top), { recursive: true, force: true })
    }
  } finally {
    for (const [, staging] of staged) rmSync(staging, { recursive: true, force: true })
  }
}

/** Where a checked archive is kept between checkouts and runs. */
export function imageCacheDir(env = process.env) {
  if (env.CHRONOLOG_OS_IMAGE_CACHE) return resolve(env.CHRONOLOG_OS_IMAGE_CACHE)
  return join(env.XDG_CACHE_HOME ? resolve(env.XDG_CACHE_HOME) : join(homedir(), '.cache'), 'chronolog-os', 'os-image')
}

async function readArchive(source) {
  if (!/^https:\/\//u.test(source)) return new Uint8Array(readFileSync(resolve(source)))
  const response = await fetch(source)
  if (!response.ok) fail(`OS_IMAGE_ARCHIVE_FETCH:${response.status}:${source}`)
  return new Uint8Array(await response.arrayBuffer())
}

/**
 * Make the image's files in `dir` match its index: nothing to do without an index or when they
 * already match; else read the archive (`archive`, else the cache, else the index's URL), check it,
 * keep it in the cache and install it. Returns what it did.
 */
/** @param {{ dir?: string, archive?: string | null, verify?: boolean, force?: boolean, cacheDir?: string }} [options] */
export async function fetchOsImage({ dir = IMAGE_DIR, archive = null, verify = false, force = false, cacheDir = imageCacheDir() } = {}) {
  const index = readImageIndex(dir)
  if (index === null) return { fetched: false, reason: 'committed' }
  const stamp = join(dir, STAMP)
  const stamped = existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === index.archive.sha256
  if (archive === null && firstImageDrift(dir, index, { verify: verify || !stamped }) === null) {
    if (!stamped) writeFileSync(stamp, index.archive.sha256 + '\n')
    return { fetched: false, reason: 'present' }
  }
  // Never replace files someone built here (scripts/nix-autoport.mjs, build-python-image.mjs, ...).
  const changed = force ? null : firstLocalChange(dir, index)
  if (changed !== null) {
    fail(`OS_IMAGE_LOCAL_CHANGES:${changed}: the image files differ from image-files.json; ` +
      'index them with scripts/pack-os-image.mjs, or replace them with scripts/fetch-os-image.mjs --force')
  }
  rmSync(stamp, { force: true })
  const cached = join(cacheDir, `${index.archive.sha256}.tar.zst`)
  let bytes
  if (archive !== null) bytes = await readArchive(archive)
  else if (existsSync(cached)) bytes = new Uint8Array(readFileSync(cached))
  else bytes = await readArchive(index.archive.url)
  let files
  try {
    files = unpackOsImage(bytes, index)
  } catch (error) {
    // A damaged cache entry is dropped, so the next run downloads it again.
    if (archive === null && existsSync(cached)) rmSync(cached, { force: true })
    throw error
  }
  if (!existsSync(cached)) {
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(`${cached}.${process.pid}`, bytes)
    renameSync(`${cached}.${process.pid}`, cached)
  }
  installOsImage(files, dir)
  writeFileSync(stamp, index.archive.sha256 + '\n')
  return { fetched: true, files: files.size, bytes: [...files.values()].reduce((n, f) => n + f.data.length, 0) }
}

async function main() {
  const { values } = parseArgs({ options: {
    archive: { type: 'string' }, verify: { type: 'boolean', default: false }, force: { type: 'boolean', default: false },
  } })
  const result = await fetchOsImage({ archive: values.archive ?? null, verify: values.verify, force: values.force })
  if (result.reason === 'committed') console.log('os image: no image-files.json; the image files are committed')
  else if (result.reason === 'present') console.log('os image: every indexed file is present')
  else console.log(`os image: ${result.files} files, ${(result.bytes / 2 ** 20).toFixed(1)} MiB checked into ${IMAGE_DIR}`)
}

if (process.argv[1] === import.meta.filename) await main()
