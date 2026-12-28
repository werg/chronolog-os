// SPDX-License-Identifier: MIT
// scripts/image.ts: the image arrives as one archive, checked by its sha256 and kept in a local cache. A tiny image stands for the real one.
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { zstdCompressSync } from 'node:zlib'
import { fetchImage, IMAGE_FORMAT, imageFiles, packImage, readImagePin } from '../scripts/image.ts'
import { requireImageFiles } from '../packages/wasm-os/src/os.ts'
import { tempDir } from './temp-dir.ts'

const root = tempDir(test, 'os-image-fetch-')
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const utf8 = (text: string) => new TextEncoder().encode(text)

type ImageFile = [path: string, data: Uint8Array, mode: number]

/** A ustar archive of `[path, bytes, mode]` (short paths only). */
function tar(entries: ImageFile[]) {
  const blocks: Uint8Array[] = []
  for (const [path, data, mode] of entries) {
    const block = new Uint8Array(512)
    block.set(utf8(path), 0)
    block.set(utf8(mode.toString(8).padStart(7, '0') + '\0'), 100)
    block.set(utf8(data.length.toString(8).padStart(11, '0') + '\0'), 124)
    block[156] = 0x30
    block.set(utf8('ustar\0' + '00'), 257)
    blocks.push(block, data, new Uint8Array((512 - data.length % 512) % 512))
  }
  blocks.push(new Uint8Array(1024))
  return Buffer.concat(blocks)
}

const FILES: ImageFile[] = [
  ['artifacts/hello/bin/hello', utf8('\0asm hello'), 0o755],
  ['artifacts/hello/share/README', utf8('hello\n'), 0o644],
  ['jobs/hello-hello.continuation.json', utf8('{"moduleHash":"00"}\n'), 0o644],
  ['preinstalled.json', utf8('{"packages":[]}\n'), 0o644],
]

/** An archive of `files`, what Git says of it, and an empty folder to fetch it into. */
function image(name: string, files = FILES) {
  const dir = join(root, name), archive = join(root, `${name}.tar.zst`), bytes = zstdCompressSync(tar(files))
  mkdirSync(dir)
  writeFileSync(archive, bytes)
  const pin = { format: IMAGE_FORMAT, name: 'os-image.tar.zst', url: 'https://invalid.example/os-image.tar.zst', sha256: sha256(bytes), bytes: bytes.length }
  return { dir, archive, pin, cacheDir: join(root, `${name}-cache`) }
}
const readme = 'artifacts/hello/share/README'
const text = (dir: string, path = readme) => readFileSync(join(dir, path), 'utf8')

test('an archive with the digest is installed whole, keeps modes, and is served from the cache afterwards', async () => {
  const { dir, archive, pin, cacheDir } = image('fetch')
  assert.throws(() => requireImageFiles(dir), /^Error: PREINSTALLED_IMAGE_MISSING: .*node scripts\/image\.ts$/u)
  assert.equal((await fetchImage({ dir, pin, archive, cacheDir })).files, FILES.length)
  for (const [path, data, mode] of FILES) {
    assert.deepEqual(new Uint8Array(readFileSync(join(dir, path))), data, path)
    assert.equal(statSync(join(dir, path)).mode & 0o111 ? 0o755 : 0o644, mode, `${path} mode`)
  }
  requireImageFiles(dir)
  assert.deepEqual(await fetchImage({ dir, pin, cacheDir }), { fetched: false })
  // With files gone the cached archive restores them: its address is never asked
  rmSync(join(dir, 'jobs'), { recursive: true })
  assert.equal((await fetchImage({ dir, pin, cacheDir })).fetched, true)
  assert.deepEqual(imageFiles(dir), FILES.map(([path]) => path).sort())
})

test('an archive with another digest, or with a file that is not of an image, is refused and leaves what is here', async () => {
  const { dir, archive, pin, cacheDir } = image('refuse')
  await fetchImage({ dir, pin, archive, cacheDir })
  const forged = image('forged', FILES.map(([path, data, mode]) => [path, path === readme ? utf8('HELLO\n') : data, mode]))
  const strange = image('strange', [...FILES, ['package.json', utf8('{}'), 0o644]])
  await assert.rejects(fetchImage({ dir, pin: { ...pin, sha256: '0'.repeat(64) }, archive: forged.archive, cacheDir }), /^Error: OS_IMAGE_ARCHIVE_DIGEST_MISMATCH$/u)
  await assert.rejects(fetchImage({ dir, pin: strange.pin, archive: strange.archive, cacheDir }), /^Error: OS_IMAGE_EXTRA_FILE:package\.json$/u)
  assert.equal(text(dir), 'hello\n')
  assert.deepEqual(readdirSync(dir).sort(), ['.image-fetched', 'artifacts', 'jobs', 'preinstalled.json'], 'nothing half-made is left')
  // A cached archive that is damaged goes
  writeFileSync(join(cacheDir, `${pin.sha256}.tar.zst`), 'damaged')
  await assert.rejects(fetchImage({ dir, pin, cacheDir, force: true }), /^Error: OS_IMAGE_ARCHIVE_DIGEST_MISMATCH$/u)
  assert.deepEqual(readdirSync(cacheDir), [])
})

test('another image replaces the whole one before, but not what somebody changed here, unless forced', async () => {
  const { dir, archive, pin, cacheDir } = image('update')
  await fetchImage({ dir, pin, archive, cacheDir })
  const next = image('next', [['artifacts/hello/bin/hello', utf8('\0asm hello 2'), 0o755], ['preinstalled.json', utf8('{}'), 0o644]])
  const take = { dir, pin: next.pin, archive: next.archive, cacheDir }
  writeFileSync(join(dir, readme), 'rebuilt\n')
  await assert.rejects(fetchImage(take), /^Error: OS_IMAGE_LOCAL_CHANGES:artifacts\/hello\/share\/README: /u)
  await assert.rejects(fetchImage({ dir, pin, cacheDir, verify: true }), /^Error: OS_IMAGE_LOCAL_CHANGES:artifacts\/hello\/share\/README: /u)
  assert.equal(text(dir), 'rebuilt\n')
  await fetchImage({ dir, pin, cacheDir, force: true })
  assert.equal(text(dir), 'hello\n')
  assert.equal((await fetchImage(take)).fetched, true)
  assert.equal(text(dir, 'artifacts/hello/bin/hello'), '\0asm hello 2')
  assert.deepEqual(imageFiles(dir), ['artifacts/hello/bin/hello', 'preinstalled.json'], 'what the new image lacks goes')
})

test('files without the indexes are no image: an interrupted fetch is made good', async () => {
  const { dir, archive, pin, cacheDir } = image('interrupted')
  mkdirSync(join(dir, 'artifacts/hello/share'), { recursive: true })
  writeFileSync(join(dir, readme), 'half\n')
  assert.equal((await fetchImage({ dir, pin, archive, cacheDir })).fetched, true)
  assert.equal(text(dir), 'hello\n')
})

test('processes that start together in a new checkout fetch the image once, also after one that was killed', async () => {
  const { dir, archive, pin, cacheDir } = image('together')
  const ended = spawnSync(process.execPath, ['--version']).pid
  writeFileSync(join(dir, '.image.lock'), String(ended))
  // All ask at one moment, so that several find the lock abandoned together
  const code = `const { fetchImage } = await import(process.env.IMAGE_SCRIPT); await new Promise(go => setTimeout(go, Number(process.env.AT) - Date.now())); console.log((await fetchImage(JSON.parse(process.env.OPTIONS))).fetched)`
  const env = { ...process.env, IMAGE_SCRIPT: join(import.meta.dirname, '../scripts/image.ts'), AT: String(Date.now() + 800), OPTIONS: JSON.stringify({ dir, pin, archive, cacheDir }) }
  const answers = await Promise.all(Array.from({ length: 8 }, () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], { env })))
  assert.deepEqual(answers.map(({ stdout }) => stdout.trim()).sort(), [...Array<string>(7).fill('false'), 'true'])
  assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('.image.')), [])
  assert.deepEqual(imageFiles(dir), FILES.map(([path]) => path).sort())
})

test('what is packed is what is fetched, and the same files make the same archive', async () => {
  const { dir, archive, pin, cacheDir } = image('pack')
  await fetchImage({ dir, pin, archive, cacheDir })
  const out = join(root, 'packed'), packed = await packImage(dir, out), other = image('unpacked')
  assert.deepEqual(await packImage(dir, join(root, 'packed-again')), packed)
  assert.deepEqual(readdirSync(out), [packed.name])
  await fetchImage({ dir: other.dir, pin: packed, archive: join(out, packed.name), cacheDir })
  for (const [path, data] of FILES) assert.deepEqual(new Uint8Array(readFileSync(join(other.dir, path))), data, path)
  // The build step that packs refuses an index it doesn't know of, which the archive would drop
  writeFileSync(join(dir, 'other.json'), '{}')
  const archived = spawnSync(process.execPath, [join(import.meta.dirname, '../packages/image/archive.ts'), dir, join(root, 'refused')], { encoding: 'utf8' })
  assert.match(archived.stderr, /OS_IMAGE_EXTRA_FILE:other\.json/u)
  writeFileSync(join(root, 'image.json'), JSON.stringify({ ...packed, format: 'other' }))
  assert.throws(() => readImagePin(join(root, 'image.json')), /^Error: OS_IMAGE_PIN_INVALID:/u)
})
