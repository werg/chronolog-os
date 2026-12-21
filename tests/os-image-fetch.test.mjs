// SPDX-License-Identifier: MIT
// scripts/fetch-os-image.mjs: the preinstalled image's files arrive as one archive, checked by its
// sha256 and then file by file against image-files.json, and are kept in a local cache. A tiny
// synthetic image stands for the real one (packed by scripts/pack-os-image.mjs).
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { fetchOsImage, OS_IMAGE_FILES_FORMAT } from '../scripts/fetch-os-image.mjs'
import { requireImageFiles } from '../packages/wasm-os/src/os.mjs'
import { tempDir } from './temp-dir.mjs'

const root = tempDir(test, 'os-image-fetch-')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const utf8 = text => new TextEncoder().encode(text)

/** @typedef {[path: string, data: Uint8Array, mode: number]} ImageFile */

/**
 * A ustar archive of `[path, bytes, mode]` (short paths only).
 * @param {ImageFile[]} entries
 */
function tar(entries) {
  const blocks = []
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

/** @type {ImageFile[]} */
const FILES = [
  ['artifacts/hello/bin/hello', utf8('\0asm hello'), 0o755],
  ['artifacts/hello/share/README', utf8('hello\n'), 0o644],
  ['jobs/hello-hello.continuation.json', utf8('{"moduleHash":"00"}\n'), 0o644],
]

/** An image directory with its index, and the archive the index pins. */
function image(name, files = FILES) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  const archive = zstdCompressSync(tar(files))
  const index = {
    format: OS_IMAGE_FILES_FORMAT,
    archive: { name: 'os-image.tar.zst', url: 'https://invalid.example/os-image.tar.zst', sha256: sha256(archive), bytes: archive.length },
    files: Object.fromEntries(FILES.map(([path, data]) => [path, sha256(data)])),
  }
  writeFileSync(join(dir, 'image-files.json'), JSON.stringify(index))
  const archivePath = join(root, `${name}.tar.zst`)
  writeFileSync(archivePath, archive)
  return { dir, archivePath, cacheDir: join(root, `${name}-cache`) }
}

test('without an index the image files are committed and nothing is fetched', async () => {
  const dir = join(root, 'committed')
  mkdirSync(dir)
  assert.deepEqual(await fetchOsImage({ dir, cacheDir: join(root, 'unused') }), { fetched: false, reason: 'committed' })
  requireImageFiles(dir)
})

test('a checked archive installs every indexed file, keeps modes, and is served from the cache afterwards', async () => {
  const { dir, archivePath, cacheDir } = image('fetch')
  assert.throws(() => requireImageFiles(dir), /^Error: OS_IMAGE_NOT_FETCHED:artifacts\/hello\/bin\/hello: run node scripts\/fetch-os-image\.mjs$/u)
  const result = await fetchOsImage({ dir, archive: archivePath, cacheDir })
  assert.equal(result.fetched, true)
  assert.equal(result.files, FILES.length)
  for (const [path, data, mode] of FILES) {
    assert.deepEqual(new Uint8Array(readFileSync(join(dir, path))), data, path)
    assert.equal(statSync(join(dir, path)).mode & 0o111 ? 0o755 : 0o644, mode, `${path} mode`)
  }
  requireImageFiles(dir)
  assert.deepEqual(await fetchOsImage({ dir, cacheDir }), { fetched: false, reason: 'present' })
  // With the files gone, the cached archive restores them: the index's URL is never asked.
  rmSync(join(dir, 'artifacts'), { recursive: true })
  rmSync(join(dir, 'jobs'), { recursive: true })
  const again = await fetchOsImage({ dir, cacheDir })
  assert.equal(again.fetched, true)
  assert.equal(readFileSync(join(dir, 'artifacts/hello/share/README'), 'utf8'), 'hello\n')
})

test('a changed file or archive is refused and leaves the installed files as they were', async () => {
  const { dir, archivePath, cacheDir } = image('refuse')
  await fetchOsImage({ dir, archive: archivePath, cacheDir })
  const tampered = FILES.map(([path, data, mode]) => /** @type {ImageFile} */ ([path, path.endsWith('README') ? utf8('HELLO\n') : data, mode]))
  const forged = image('forged', tampered)
  // The forged archive is pinned by its own index, so only the per-file digests can refuse it.
  const index = JSON.parse(readFileSync(join(dir, 'image-files.json'), 'utf8'))
  writeFileSync(join(dir, 'image-files.json'), JSON.stringify({ ...index, archive: { ...index.archive, sha256: sha256(readFileSync(forged.archivePath)) } }))
  await assert.rejects(fetchOsImage({ dir, archive: forged.archivePath, cacheDir }), /^Error: OS_IMAGE_FILE_DRIFT:artifacts\/hello\/share\/README$/u)
  assert.equal(readFileSync(join(dir, 'artifacts/hello/share/README'), 'utf8'), 'hello\n')
  writeFileSync(join(dir, 'image-files.json'), JSON.stringify(index))
  await assert.rejects(fetchOsImage({ dir, archive: forged.archivePath, cacheDir }), /^Error: OS_IMAGE_ARCHIVE_DIGEST_MISMATCH$/u)
  assert.equal(readFileSync(join(dir, 'artifacts/hello/share/README'), 'utf8'), 'hello\n')
  assert.equal(existsSync(join(dir, 'artifacts/hello.fetch-' + process.pid)), false, 'no staging directory is left')
})

test('a local rebuild of the image is never replaced unless forced', async () => {
  const { dir, archivePath, cacheDir } = image('local')
  await fetchOsImage({ dir, archive: archivePath, cacheDir })
  writeFileSync(join(dir, 'artifacts/hello/share/README'), 'rebuilt\n')
  rmSync(join(dir, 'jobs'), { recursive: true })
  await assert.rejects(fetchOsImage({ dir, cacheDir }), /^Error: OS_IMAGE_LOCAL_CHANGES:artifacts\/hello\/share\/README: /u)
  assert.equal(readFileSync(join(dir, 'artifacts/hello/share/README'), 'utf8'), 'rebuilt\n')
  assert.equal(existsSync(join(dir, 'jobs')), false)
  const forced = await fetchOsImage({ dir, cacheDir, force: true })
  assert.equal(forced.fetched, true)
  assert.equal(readFileSync(join(dir, 'artifacts/hello/share/README'), 'utf8'), 'hello\n')
  assert.equal(existsSync(join(dir, 'jobs/hello-hello.continuation.json')), true)
})
