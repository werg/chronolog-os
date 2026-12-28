#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// The OS image of this checkout: the folders artifacts/ and jobs/ and the indexes beside them in packages/nix-autoport.
//   node scripts/image.ts [--archive <path or https URL>] [--verify] [--force]   fetches the image that packages/image/image.json names
//   node scripts/image.ts build                                                  makes it with Nix (`nix build .#image`), installs it and writes image.json
//   node scripts/image.ts use <os-image-…>                                       takes the image of that release: the workflow "OS image" makes one from each change
//   node scripts/image.ts use <folder>                                           takes what `nix build .#image` made in another place
// Git has the archive's name, address and SHA-256 and nothing else of the image. An archive with another digest is refused, and
// then the files stay as they were. A checked one is kept in $CHRONOLOG_OS_IMAGE_CACHE, else $XDG_CACHE_HOME/chronolog-os/os-image,
// else ~/.cache/chronolog-os/os-image, so another checkout reads no network.
// Files that were changed here since they were fetched are not replaced without --force. --verify reads every file again.
// It imports nothing from npm, so it runs before `npm ci`.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { createZstdDecompress } from 'node:zlib'
import { readTar } from './tar.ts'

const repo = resolve(import.meta.dirname, '..')
export const IMAGE_DIR = join(repo, 'packages/nix-autoport')
export const IMAGE_PIN = join(repo, 'packages/image/image.json')
export const IMAGE_FORMAT = 'chronolog-os-image/v2'
/** What the image has at its top besides artifacts/ and jobs/. */
export const IMAGE_INDEXES = ['preinstalled.json', 'jobs.json', 'python.json', 'clang.json', 'rust.json', 'node.json', 'bun.json', 'tool-builds.json', 'module-roots.txt']
/** Which image is in a folder, and the digest of each of its files. */
export const IMAGE_STAMP = '.image-fetched'
/** The packages that `nix shell` finds, which are those of the image and a few more: scripts/build-nix-catalogue.ts makes it. */
const CATALOGUE = 'nix-catalogue.json'
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const fail = (code: string, cause?: unknown): never => { throw new Error(code, cause === undefined ? undefined : { cause }) }

export interface ImagePin { format: string, name: string, url: string, sha256: string, bytes: number }
type Stamp = { sha256: string, files: Record<string, string> }

export function readImagePin(path = IMAGE_PIN): ImagePin {
  let pin
  try { pin = JSON.parse(readFileSync(path, 'utf8')) as ImagePin } catch (error) { return fail(`OS_IMAGE_PIN_INVALID:${path}`, error) }
  return checkedPin(pin, path)
}

function checkedPin(pin: ImagePin, from: string) {
  if (pin.format !== IMAGE_FORMAT || typeof pin.name !== 'string' || typeof pin.url !== 'string' || !/^[0-9a-f]{64}$/u.test(pin.sha256)) fail(`OS_IMAGE_PIN_INVALID:${from}`)
  return pin
}

/** Whether `path`, below packages/nix-autoport, belongs to the image. */
const isImageFile = (path: string) => IMAGE_INDEXES.includes(path) || /^(?:artifacts|jobs)\/(?!.*\.fetch-)/u.test(path)

/** The image's files in `dir`, sorted. */
export function imageFiles(dir = IMAGE_DIR) {
  const out = IMAGE_INDEXES.filter(name => existsSync(join(dir, name)))
  for (const top of ['artifacts', 'jobs']) {
    if (!existsSync(join(dir, top))) continue
    for (const entry of readdirSync(join(dir, top), { recursive: true, withFileTypes: true })) {
      const path = relative(dir, join(entry.parentPath, entry.name)).split('\\').join('/')
      if (entry.isSymbolicLink()) fail(`OS_IMAGE_SYMLINK:${path}`)
      if (entry.isFile() && isImageFile(path)) out.push(path)
    }
  }
  return out.sort()
}

/** The archive at `path`, unpacked into `staging` a file at a time. Gives the digest of each file and the bytes of all. */
async function unpack(path: string, staging: string) {
  const files: Record<string, string> = {}
  let bytes = 0
  const tar = createReadStream(path).pipe(createZstdDecompress())
  for await (const { type, path: name, data, mode } of readTar(tar as AsyncIterable<Uint8Array>, 'OS_IMAGE')) {
    if (type === 'dir') continue
    if (!isImageFile(name) || Object.hasOwn(files, name)) fail(`OS_IMAGE_EXTRA_FILE:${name}`)
    const target = join(staging, name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, data)
    if (mode & 0o111) chmodSync(target, 0o755)
    files[name] = sha256(data)
    bytes += data.length
  }
  return { files, bytes }
}

/** Puts what is in `staging` in place of the image in `dir`. The indexes go first and come last: an OS finds the whole image or none. */
function install(staging: string, dir: string) {
  for (const name of IMAGE_INDEXES) rmSync(join(dir, name), { force: true })
  for (const top of ['artifacts', 'jobs', ...IMAGE_INDEXES]) {
    rmSync(join(dir, top), { recursive: true, force: true })
    if (existsSync(join(staging, top))) renameSync(join(staging, top), join(dir, top))
  }
}

const readStamp = (dir: string): Stamp | null => {
  try {
    const stamp = JSON.parse(readFileSync(join(dir, IMAGE_STAMP), 'utf8')) as Stamp
    return typeof stamp.sha256 === 'string' && typeof stamp.files === 'object' ? stamp : null
  } catch { return null }
}

/** The digest of the archive that the image in `dir` is from, or null. */
export const fetchedImage = (dir: string) => readStamp(dir)?.sha256 ?? null

/** The first file of `dir` that is not as it was fetched, or null. */
export function changedHere(dir: string, stamp = readStamp(dir)) {
  return imageFiles(dir).find(path => stamp?.files[path] !== sha256(readFileSync(join(dir, path)))) ?? null
}

export function imageCacheDir(env = process.env) {
  if (env.CHRONOLOG_OS_IMAGE_CACHE) return resolve(env.CHRONOLOG_OS_IMAGE_CACHE)
  return join(env.XDG_CACHE_HOME ? resolve(env.XDG_CACHE_HOME) : join(homedir(), '.cache'), 'chronolog-os', 'os-image')
}

const isUrl = (source: string) => /^https:\/\//u.test(source)

async function open(url: string) {
  const response = await fetch(url)
  if (!response.ok || response.body === null) return fail(`OS_IMAGE_ARCHIVE_FETCH:${response.status}:${url}`)
  return response.body
}

async function fileDigest(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Uint8Array)
  return hash.digest('hex')
}

/** Runs `work` while no other process changes the image in `dir`; test files that start together in a new checkout all fetch it. */
async function alone<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const lock = join(dir, '.image.lock')
  mkdirSync(dir, { recursive: true })
  for (;;) {
    try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); break } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    if (!(abandoned(lock) && takeAway(lock))) await delay(200)
  }
  try { return await work() } finally { rmSync(lock, { force: true }) }
}

/**
 * Removes an abandoned lock: one process at a time, which looks again once it may. Else one that saw the lock
 * abandoned could remove the lock that another has taken since.
 */
function takeAway(lock: string) {
  const turn = `${lock}.break`
  try { writeFileSync(turn, String(process.pid), { flag: 'wx' }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    // Left by a process that ended within these few lines
    if (abandoned(turn)) rmSync(turn, { force: true })
    return false
  }
  try {
    if (abandoned(lock)) rmSync(lock, { force: true })
    return true
  } finally { rmSync(turn, { force: true }) }
}

/** Whether the process that holds `lock` has ended. */
function abandoned(lock: string) {
  try {
    const holder = Number(readFileSync(lock, 'utf8'))
    if (Date.now() - statSync(lock).mtimeMs > 1_800_000) return true
    if (holder > 0) process.kill(holder, 0)
    return false
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
}

/** Makes the image in `dir` the one that `pin` names: nothing to do, from the cache, or from its address. */
export const fetchImage = (options: FetchImageOptions = {}) => alone(options.dir ?? IMAGE_DIR, () => fetchAlone(options))
export interface FetchImageOptions { dir?: string, pin?: Pick<ImagePin, 'sha256' | 'url'>, archive?: string, verify?: boolean, force?: boolean, cacheDir?: string }
async function fetchAlone({ dir = IMAGE_DIR, pin = readImagePin(), archive, verify = false, force = false, cacheDir = imageCacheDir() }: FetchImageOptions) {
  const stamp = readStamp(dir)
  if (stamp?.sha256 === pin.sha256 && !force) {
    const missing = Object.keys(stamp.files).some(path => !existsSync(join(dir, path)))
    if (!missing && !verify) return { fetched: false }
  }
  // Without its indexes it is no image but the rest of one: of an interrupted fetch, or of a time when Git had the indexes
  const changed = force || !existsSync(join(dir, 'preinstalled.json')) ? null : changedHere(dir, stamp)
  if (changed !== null) {
    fail(`OS_IMAGE_LOCAL_CHANGES:${changed}: not as it was fetched. \`node scripts/image.ts --force\` replaces the image here with the one of packages/image/image.json`)
  }
  if (stamp?.sha256 === pin.sha256 && imageFiles(dir).length === Object.keys(stamp.files).length && !force) return { fetched: false }
  const cached = join(cacheDir, `${pin.sha256}.tar.zst`), arriving = `${cached}.${process.pid}`, staging = join(dir, `.image.fetch-${process.pid}`)
  const path = archive !== undefined && !isUrl(archive) ? resolve(archive) : archive === undefined && existsSync(cached) ? cached : arriving
  mkdirSync(cacheDir, { recursive: true })
  try {
    if (path === arriving) await pipeline(await open(archive ?? pin.url), createWriteStream(arriving))
    if (await fileDigest(path) !== pin.sha256) {
      if (path === cached) rmSync(cached)
      fail('OS_IMAGE_ARCHIVE_DIGEST_MISMATCH')
    }
    // Unpacked beside the image: an error on the way leaves the old one
    const { files, bytes } = await unpack(path, staging)
    if (!existsSync(cached)) {
      if (path !== arriving) copyFileSync(path, arriving)
      renameSync(arriving, cached)
    }
    rmSync(join(dir, IMAGE_STAMP), { force: true })
    install(staging, dir)
    writeFileSync(join(dir, IMAGE_STAMP), JSON.stringify({ sha256: pin.sha256, files } satisfies Stamp))
    return { fetched: true, files: Object.keys(files).length, bytes }
  } finally {
    rmSync(arriving, { force: true })
    rmSync(staging, { recursive: true, force: true })
  }
}

/** The image this checkout names; what somebody changed here stays, and is said. */
export async function haveImage() {
  try { await fetchImage() } catch (error) {
    if (!(error instanceof Error && error.message.startsWith('OS_IMAGE_LOCAL_CHANGES'))) throw error
    console.error(error.message)
  }
}

/** Packs the image in `dir` into the folder `out` and gives what Git says of the archive. The same files give the same bytes. */
export async function packImage(dir: string, out: string, repository = 'werg/chronolog-os'): Promise<ImagePin> {
  mkdirSync(out, { recursive: true })
  const packing = join(out, 'packing.tar.zst')
  execFileSync('bash', ['-o', 'pipefail', '-c', `tar --format=posix --pax-option=delete=atime,delete=ctime --mtime=@0 --owner=0 --group=0 \
    --numeric-owner --mode=a+r,go-w --no-recursion --null -C "$1" -T - -cf - | zstd -12 -T1 -c > "$2"`, 'pack', dir, packing],
  { input: imageFiles(dir).join('\0') + '\0' })
  const digest = await fileDigest(packing), tag = `os-image-${digest.slice(0, 12)}`, name = `${tag}.tar.zst`
  renameSync(packing, join(out, name))
  return { format: IMAGE_FORMAT, name, url: `https://github.com/${repository}/releases/download/${tag}/${name}`, sha256: digest, bytes: statSync(join(out, name)).size }
}

/** Takes another image: a release of this repository, with its package catalogue, or the folder that `nix build .#image` made. */
async function use(from: string) {
  const release = /^os-image-[0-9a-f]{12}$/u.test(from) ? `https://github.com/werg/chronolog-os/releases/download/${from}` : null
  const read = async (name: string) => release === null ? readFileSync(join(from, name), 'utf8') : await new Response(await open(`${release}/${name}`)).text()
  const text = await read('image.json'), pin = checkedPin(JSON.parse(text) as ImagePin, from)
  const catalogue = release !== null || existsSync(join(from, CATALOGUE)) ? await read(CATALOGUE) : null
  await fetchImage({ pin, ...release === null && { archive: join(from, pin.name) }, force: true })
  writeFileSync(IMAGE_PIN, text)
  if (catalogue !== null) writeFileSync(join(repo, 'packages/wasm-os/src', CATALOGUE), catalogue)
  console.log(`os image ${pin.sha256.slice(0, 12)} is here. ` + (release !== null ? `Commit packages/image/image.json and packages/wasm-os/src/${CATALOGUE}`
    : 'Before you commit packages/image/image.json, publish the archive: the workflow "OS image" does, with the package catalogue that belongs to it'))
}

if (process.argv[1] === import.meta.filename) {
  const { values, positionals: [command, result] } = parseArgs({ allowPositionals: true, options: {
    archive: { type: 'string' }, verify: { type: 'boolean', default: false }, force: { type: 'boolean', default: false } } })
  if (command === 'build') await use(execFileSync('nix', ['build', '--no-link', '--print-out-paths', '.#image'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim())
  else if (command === 'use' && result !== undefined) await use(result)
  else if (command !== undefined) throw new Error('usage: image.ts [build | use <release or folder>]')
  else {
    const made = await fetchImage({ ...values, archive: values.archive })
    console.log(made.fetched ? `os image: ${made.files} files, ${((made.bytes ?? 0) / 2 ** 20).toFixed(1)} MiB checked into ${IMAGE_DIR}` : 'os image: present')
  }
}
