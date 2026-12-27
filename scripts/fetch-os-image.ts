#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Fetch the preinstalled image's files (packages/nix-autoport/artifacts/ without clang/, and jobs/)
// as one checked archive, as scripts/fetch-clang-image.ts does for the C/C++ toolchain:
//   node scripts/fetch-os-image.ts [--archive <path or https URL>] [--verify] [--force]
// packages/nix-autoport/image-files.json (written by scripts/pack-os-image.ts) is the index: every
// file's sha256, below packages/nix-autoport/, and the published archive's name, URL and sha256.
// The archive is checked against its sha256, then every file against the index, and every indexed
// file must be there; anything else refuses the whole archive and leaves the files as they were.
// A checked archive is kept in the cache ($CHRONOLOG_OS_IMAGE_CACHE, else
// $XDG_CACHE_HOME/chronolog-os/os-image, else ~/.cache/chronolog-os/os-image), so a second checkout
// or CI run (actions/cache) reads no network.
// When every indexed file is present and matches (checked once; .image-fetched beside the index keeps
// what was found there), nothing is fetched; --verify checks every file's digest again. A new index
// replaces the files of any earlier one, however they came here. Files that no committed index names
// (a local rebuild) are never replaced unless --force: index them with scripts/pack-os-image.ts.
// The image's other indexes (preinstalled.json, jobs.json, python.json, tool-builds.json) name files
// too: one that image-files.json does not have, or has otherwise, is an error (`imageGap`).
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { decompress, readTar } from './tar.ts'

const repo = resolve(import.meta.dirname, '..')
export const IMAGE_DIR = join(repo, 'packages/nix-autoport')
export const OS_IMAGE_FILES_FORMAT = 'chronolog-os-image-files/v1'
export const OS_IMAGE_INDEX = 'image-files.json'
const STAMP = '.image-fetched'
const HEX64 = /^[0-9a-f]{64}$/u
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const fail = (code: string, cause?: unknown): never => { throw new Error(code, cause === undefined ? undefined : { cause }) }

/**
 * Whether `path` (below packages/nix-autoport/) is one of the image's fetched files: everything in
 * artifacts/ except the Clang toolchain (fetched by fetch-clang-image.ts) and the jobs.
 */
export function isImageFile(path: string) {
  if (path.startsWith('jobs/')) return true
  if (!path.startsWith('artifacts/')) return false
  const top = path.split('/')[1]
  return top !== undefined && top !== 'clang' && !top.includes('.fetch-')
}

export type ImageFilesIndex = { format: string, archive: { name: string, url: string, sha256: string, bytes: number }, files: Record<string, string> }

/** The index in `dir`, checked. */
export function readImageIndex(dir: string = IMAGE_DIR): ImageFilesIndex {
  const path = join(dir, OS_IMAGE_INDEX)
  if (!existsSync(path)) fail(`OS_IMAGE_INDEX_MISSING:${path}: make it with scripts/pack-os-image.ts`)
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

/**
 * The files the image's other indexes in `dir` name, by path, each with the sha256 an index gives
 * for it, or null.
 */
export function namedImageFiles(dir: string = IMAGE_DIR): Map<string, string | null> {
  const read = (name: string) => existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), 'utf8')) : null
  const files: Map<string, string | null> = new Map()
  for (const { attr, commands, data } of read('preinstalled.json')?.packages ?? []) {
    for (const path of ['autoport.json', ...data]) files.set(`artifacts/${attr}/${path}`, null)
    for (const { name, aliasOf, sha256 } of commands) files.set(`artifacts/${attr}/bin/${aliasOf ?? name}`, sha256)
  }
  for (const { file } of Object.values((read('jobs.json')?.programs ?? {}) as Record<string, { file?: string }>)) {
    if (file) for (const path of [file, file.replace(/\.wasm$/u, '.json')]) files.set(path, null)
  }
  const python = read('python.json')
  for (const part of python ? [python.python, ...python.libraries, python.wheelhouse, python.builds, python.jobBuilds] : []) {
    for (const [path, digest] of Object.entries((part?.files ?? {}) as Record<string, string>)) files.set(`artifacts/${part.dir}/${path}`, digest)
  }
  const tools = read('tool-builds.json')
  for (const { root } of Object.values((tools?.programs ?? {}) as Record<string, { root: string }>)) files.set(`artifacts/${tools.dir}/${root}.wasm`, null)
  for (const part of [read('rust.json'), read('node.json')]) {
    for (const [path, digest] of Object.entries((part?.files ?? {}) as Record<string, string>)) files.set(`artifacts/${part.dir}/${path}`, digest)
  }
  return files
}

/**
 * What is wrong with the first file `namedImageFiles` has and `index` does not have as it is, or
 * null: the image was built again and not packed, the file is another one, or it is nowhere.
 */
export function imageGap(dir: string, index: ImageFilesIndex) {
  for (const [path, digest] of namedImageFiles(dir)) {
    const packed = Object.hasOwn(index.files, path) ? index.files[path] : null
    if (packed !== null && (digest === null || digest === packed)) continue
    const here = existsSync(join(dir, path)) ? sha256(readFileSync(join(dir, path))) : null
    if (here === null) return `OS_IMAGE_FILE_NOWHERE:${path}: named by an index of the image, but neither in image-files.json nor here; build the image again, then run node scripts/pack-os-image.ts`
    if (digest !== null && here !== digest) return `OS_IMAGE_FILE_DRIFT:${path}: not the file that the image's index names; build the image again, then run node scripts/pack-os-image.ts`
    return `OS_IMAGE_NOT_PACKED:${path}: image-files.json does not have this file as it is; run node scripts/pack-os-image.ts`
  }
  return null
}

/** The first indexed file missing from `dir` (or, with `verify`, differing from the index), else null. */
export function firstImageDrift(dir: string, index: Pick<ImageFilesIndex, 'files'>, { verify = false } = {}) {
  for (const [file, digest] of Object.entries(index.files)) {
    const path = join(dir, file)
    if (!existsSync(path)) return `${file} missing`
    if (verify && sha256(readFileSync(path)) !== digest) return `${file} differs`
  }
  return null
}

/**
 * The first image file in `dir` that none of `indexes` has as it is (a file they lack, or one whose
 * bytes differ): a local rebuild that a fetch would replace. Null when there is none.
 */
export function firstLocalChange(dir: string, indexes: readonly Pick<ImageFilesIndex, 'files'>[]) {
  for (const top of ['artifacts', 'jobs']) {
    if (!existsSync(join(dir, top))) continue
    for (const entry of readdirSync(join(dir, top), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const path = relative(dir, join(entry.parentPath, entry.name)).split('\\').join('/')
      if (!isImageFile(path)) continue
      const digest = sha256(readFileSync(join(dir, path)))
      if (!indexes.some(index => index.files[path] === digest)) return path
    }
  }
  return null
}

/**
 * The image's files in `archive` (bytes), checked: the archive against `index.archive.sha256`, then
 * each file against `index.files`. Returns Map(path below packages/nix-autoport → { data, mode }).
 */
export function unpackOsImage(archive: Uint8Array, index: Pick<ImageFilesIndex, 'archive' | 'files'>) {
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
export function installOsImage(files: Map<string, { data: Uint8Array; mode: number }>, dir: string) {
  const tops = new Map()
  for (const [path, file] of files) {
    const parts = path.split('/')
    const top = parts[0] === 'jobs' ? 'jobs' : parts.slice(0, 2).join('/')
    if (!tops.has(top)) tops.set(top, [])
    tops.get(top).push([path.slice(top.length + 1), file])
  }
  const staged: [string, string][] = []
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

async function readArchive(source: string): Promise<Uint8Array> {
  if (!/^https:\/\//u.test(source)) return new Uint8Array(readFileSync(resolve(source)))
  const response = await fetch(source)
  if (!response.ok) fail(`OS_IMAGE_ARCHIVE_FETCH:${response.status}:${source}`)
  return new Uint8Array(await response.arrayBuffer())
}

/** The index whose files were last found or installed in `dir`, or null. */
function installedIndex(dir: string): Pick<ImageFilesIndex, 'archive' | 'files'> | null {
  const path = join(dir, STAMP)
  if (!existsSync(path)) return null
  try {
    const index = JSON.parse(readFileSync(path, 'utf8'))
    return typeof index.archive.sha256 === 'string' && index.files && typeof index.files === 'object' ? index : null
  } catch { return null }
}

/** The latest indexes committed before in `dir`: what they name is published, so a file of theirs is no local rebuild. */
function committedIndexes(dir: string): Pick<ImageFilesIndex, 'files'>[] {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', maxBuffer: 2 ** 26, stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    return git('log', '--format=%H', '-30', '--', OS_IMAGE_INDEX).split('\n').filter(Boolean)
      .map(commit => JSON.parse(git('show', `${commit}:./${OS_IMAGE_INDEX}`)) as Pick<ImageFilesIndex, 'files'>)
  } catch { return [] } // no checkout, or a shallow one
}

/** Keep a checked archive where `fetchOsImage` looks before the network. */
export function cacheOsImage(bytes: Uint8Array, digest: string, cacheDir = imageCacheDir()) {
  const path = join(cacheDir, `${digest}.tar.zst`)
  if (existsSync(path)) return
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(`${path}.${process.pid}`, bytes)
  renameSync(`${path}.${process.pid}`, path)
}

/**
 * Make the image's files in `dir` match its index: nothing to do when they already match; else read the archive (`archive`, else the cache, else the index's URL), check it,
 * keep it in the cache and install it. Returns what it did.
 */
export async function fetchOsImage({ dir = IMAGE_DIR, archive = null, verify = false, force = false, cacheDir = imageCacheDir() }: { dir?: string, archive?: string | null, verify?: boolean, force?: boolean, cacheDir?: string } = {}) {
  const index = readImageIndex(dir)
  const gap = imageGap(dir, index)
  if (gap !== null) fail(gap)
  const stamp = join(dir, STAMP)
  const installed = installedIndex(dir)
  const stamped = installed?.archive.sha256 === index.archive.sha256
  if (archive === null && firstImageDrift(dir, index, { verify: verify || !stamped }) === null) {
    if (!stamped) writeFileSync(stamp, JSON.stringify(index))
    return { fetched: false, reason: 'present' }
  }
  // Never replace files someone built here (scripts/nix-autoport.ts, build-python-image.ts, ...).
  const known = installed ? [index, installed] : [index]
  let changed = force ? null : firstLocalChange(dir, known)
  if (changed !== null) changed = firstLocalChange(dir, [...known, ...committedIndexes(dir)])
  if (changed !== null) {
    fail(`OS_IMAGE_LOCAL_CHANGES:${changed}: the image files differ from image-files.json; ` +
      'index them with scripts/pack-os-image.ts, or replace them with scripts/fetch-os-image.ts --force')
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
  cacheOsImage(bytes, index.archive.sha256, cacheDir)
  installOsImage(files, dir)
  writeFileSync(stamp, JSON.stringify(index))
  return { fetched: true, files: files.size, bytes: [...files.values()].reduce((n, f) => n + f.data.length, 0) }
}

async function main() {
  const { values } = parseArgs({ options: {
    archive: { type: 'string' }, verify: { type: 'boolean', default: false }, force: { type: 'boolean', default: false },
  } })
  const result = await fetchOsImage({ archive: values.archive ?? null, verify: values.verify, force: values.force })
  if (result.reason === 'present') console.log('os image: every indexed file is present')
  else console.log(`os image: ${result.files} files, ${(result.bytes / 2 ** 20).toFixed(1)} MiB checked into ${IMAGE_DIR}`)
}

if (process.argv[1] === import.meta.filename) await main()
