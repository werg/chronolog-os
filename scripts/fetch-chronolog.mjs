#!/usr/bin/env node
// Fetch the pinned `@chronolog/*` tarballs named in `vendor/chronolog/PIN.json` into
// `vendor/chronolog/external/`, where package.json's `file:` dependencies find them. Run it before
// `npm ci` (CI does, right before every `npm ci`).
//
// Each entry in `PIN.json` has `{ file, version, sha256, url }`. A download lands in a cache
// directory first (CHRONOLOG_OS_ARTIFACT_CACHE, else $XDG_CACHE_HOME/chronolog-os-artifacts, else
// ~/.cache/chronolog-os-artifacts) as `<sha256>.tgz`, and is used only when its SHA-256 matches
// PIN.json. A mismatch, a missing url, a failed download or no network fails the run.
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PIN_PATH = join(ROOT, 'vendor/chronolog/PIN.json')
const TARGET = join(ROOT, 'vendor/chronolog/external')
const SHA256 = /^[0-9a-f]{64}$/u
const FILE = /^[A-Za-z0-9._-]+\.tgz$/u

export function cacheDir(env = process.env) {
  if (env.CHRONOLOG_OS_ARTIFACT_CACHE) return resolve(env.CHRONOLOG_OS_ARTIFACT_CACHE)
  return join(env.XDG_CACHE_HOME ? resolve(env.XDG_CACHE_HOME) : join(homedir(), '.cache'), 'chronolog-os-artifacts')
}

async function sha256Of(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/** @param {string} message @returns {never} */
function fail(message) {
  throw Object.assign(new Error(message), { code: 'CHRONOLOG_FETCH_FAILED' })
}

export async function readPin(path = PIN_PATH) {
  const pin = JSON.parse(await readFile(path, 'utf8'))
  if (!pin || typeof pin.packages !== 'object' || pin.packages === null) {
    fail(`${path}: expected { packages: { [name]: { file, sha256, url } } }`)
  }
  const entries = []
  for (const [name, e] of Object.entries(pin.packages)) {
    if (!FILE.test(e?.file ?? '') || !SHA256.test(e?.sha256 ?? '') || !/^https:\/\//u.test(e?.url ?? '')) {
      fail(`${path}: malformed or local-only entry for ${name}: ${JSON.stringify(e)}`)
    }
    entries.push({ name, file: e.file, sha256: e.sha256, url: e.url })
  }
  return entries
}

async function cachedArtifact(entry, cache = cacheDir(), fetchImpl = fetch) {
  const path = join(cache, `${entry.sha256}.tgz`)
  if (existsSync(path)) {
    if (await sha256Of(path) === entry.sha256) return path
    await rm(path, { force: true })
  }
  await mkdir(cache, { recursive: true })
  let response
  try {
    response = await fetchImpl(entry.url, { redirect: 'follow' })
  } catch (error) {
    const err = /** @type {{ cause?: { code?: string }, message?: string } | null | undefined} */ (error)
    fail(`${entry.name}: cannot download ${entry.url} (${err?.cause?.code ?? err?.message ?? String(error)}). Connect to the network, or put the file at ${path}.`)
  }
  if (!response.ok) fail(`${entry.name}: ${entry.url} answered ${response.status}`)
  const partial = `${path}.${process.pid}.partial`
  try {
    await writeFile(partial, new Uint8Array(await response.arrayBuffer()))
    const got = await sha256Of(partial)
    if (got !== entry.sha256) fail(`${entry.name}: ${entry.url} has SHA-256 ${got}, PIN.json pins ${entry.sha256}. Refusing it.`)
    await rename(partial, path)
  } finally {
    await rm(partial, { force: true })
  }
  return path
}

export async function fetchChronolog({ pinPath = PIN_PATH, target = TARGET, cache = cacheDir(), fetchImpl = fetch, log = console.log } = {}) {
  const entries = await readPin(pinPath)
  const expectedFiles = new Set(entries.map(e => e.file))
  if (existsSync(target)) {
    for (const file of await readdir(target)) {
      if (file.endsWith('.tgz') && !expectedFiles.has(file)) await rm(join(target, file), { force: true })
    }
  }
  const placed = []
  for (const entry of entries) {
    const dest = join(target, entry.file)
    if (existsSync(dest) && await sha256Of(dest) === entry.sha256) {
      placed.push(dest)
      continue
    }
    const source = await cachedArtifact(entry, cache, fetchImpl)
    await mkdir(target, { recursive: true })
    await copyFile(source, `${dest}.partial`)
    await rename(`${dest}.partial`, dest)
    if (await sha256Of(dest) !== entry.sha256) fail(`${entry.name}: ${dest} does not match its SHA-256 after copying`)
    log(`${entry.name}: ${dest} (sha256 ${entry.sha256.slice(0, 12)}...)`)
    placed.push(dest)
  }
  return placed
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  fetchChronolog().catch(error => {
    console.error(`fetch-chronolog: ${error.message}`)
    process.exit(1)
  })
}
