// SPDX-License-Identifier: MIT
// scripts/fetch-os-image.ts: the preinstalled image's files arrive as one archive, checked by its
// sha256 and then file by file against image-files.json, and are kept in a local cache. A tiny
// synthetic image stands for the real one (packed by scripts/pack-os-image.ts).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { fetchOsImage, IMAGE_DIR, imageGap, OS_IMAGE_FILES_FORMAT, readImageIndex } from '../scripts/fetch-os-image.ts'
import { requireImageFiles } from '../packages/wasm-os/src/os.ts'
import { tempDir } from './temp-dir.ts'

const root = tempDir(test, 'os-image-fetch-')
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const utf8 = (text: string) => new TextEncoder().encode(text)

export type ImageFile = [path: string, data: Uint8Array, mode: number]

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
]

/** An image directory with its index, and the archive the index pins. */
function image(name: string, files = FILES, pinned = files) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  const archive = zstdCompressSync(tar(files))
  const index = {
    format: OS_IMAGE_FILES_FORMAT,
    archive: { name: 'os-image.tar.zst', url: 'https://invalid.example/os-image.tar.zst', sha256: sha256(archive), bytes: archive.length },
    files: Object.fromEntries(pinned.map(([path, data]) => [path, sha256(data)])),
  }
  writeFileSync(join(dir, 'image-files.json'), JSON.stringify(index))
  const archivePath = join(root, `${name}.tar.zst`)
  writeFileSync(archivePath, archive)
  return { dir, archivePath, cacheDir: join(root, `${name}-cache`) }
}

test('this checkout packs every file that the indexes of its image name', () => {
  assert.equal(imageGap(IMAGE_DIR, readImageIndex()), null)
})

test('a file that an index of the image names and image-files.json lacks is an error, with what to do', async () => {
  const { dir, archivePath, cacheDir } = image('gap')
  const names = (name: string, digest = sha256(utf8('new'))) => writeFileSync(join(dir, 'preinstalled.json'),
    JSON.stringify({ packages: [{ attr: 'hello', data: ['share/README'], commands: [{ name: 'hello', sha256: sha256(utf8('\0asm hello')) }, { name, sha256: digest }] }] }))
  names('added')
  const refused = (message: RegExp) => assert.rejects(fetchOsImage({ dir, archive: archivePath, cacheDir }), message)
  await refused(/^Error: OS_IMAGE_FILE_NOWHERE:artifacts\/hello\/autoport\.json: .*neither in image-files\.json nor here/u)
  mkdirSync(join(dir, 'artifacts/hello/bin'), { recursive: true })
  writeFileSync(join(dir, 'artifacts/hello/autoport.json'), '{}')
  await refused(/^Error: OS_IMAGE_NOT_PACKED:artifacts\/hello\/autoport\.json: .*pack-os-image\.ts$/u)
  const index = readImageIndex(dir)
  index.files['artifacts/hello/autoport.json'] = sha256(utf8('{}'))
  assert.match(imageGap(dir, index) ?? '', /^OS_IMAGE_FILE_NOWHERE:artifacts\/hello\/bin\/added:/u)
  writeFileSync(join(dir, 'artifacts/hello/bin/added'), 'old')
  assert.match(imageGap(dir, index) ?? '', /^OS_IMAGE_FILE_DRIFT:artifacts\/hello\/bin\/added:/u)
  writeFileSync(join(dir, 'artifacts/hello/bin/added'), 'new')
  assert.match(imageGap(dir, index) ?? '', /^OS_IMAGE_NOT_PACKED:artifacts\/hello\/bin\/added:/u)
  index.files['artifacts/hello/bin/added'] = sha256(utf8('new'))
  assert.equal(imageGap(dir, index), null)
  writeFileSync(join(dir, 'jobs.json'), JSON.stringify({ programs: { hello: { file: 'jobs/hello-hello.continuation.wasm' }, pip: { aliasOf: 'python3' } } }))
  assert.match(imageGap(dir, index) ?? '', /^OS_IMAGE_FILE_NOWHERE:jobs\/hello-hello\.continuation\.wasm:/u)
})

test('a new index replaces what the last one brought, and still no local rebuild', async () => {
  const { dir, archivePath, cacheDir } = image('update')
  await fetchOsImage({ dir, archive: archivePath, cacheDir })
  const next = image('next', [['artifacts/hello/bin/hello', utf8('\0asm hello 2'), 0o755]])
  writeFileSync(join(dir, 'image-files.json'), readFileSync(join(next.dir, 'image-files.json')))
  writeFileSync(join(dir, 'artifacts/hello/share/README'), 'rebuilt\n')
  await assert.rejects(fetchOsImage({ dir, archive: next.archivePath, cacheDir }), /^Error: OS_IMAGE_LOCAL_CHANGES:artifacts\/hello\/share\/README: /u)
  writeFileSync(join(dir, 'artifacts/hello/share/README'), 'hello\n')
  assert.equal((await fetchOsImage({ dir, archive: next.archivePath, cacheDir })).fetched, true)
  assert.equal(readFileSync(join(dir, 'artifacts/hello/bin/hello'), 'utf8'), '\0asm hello 2')
  assert.deepEqual([existsSync(join(dir, 'artifacts/hello/share/README')), existsSync(join(dir, 'jobs'))], [false, false], 'what the new image lacks goes')
})

test('the files of any image committed before are replaced, whoever put them here, and a local rebuild among them is not', async () => {
  const { dir, cacheDir } = image('history')
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' })
  git('init', '-q')
  git('add', 'image-files.json')
  git('commit', '-q', '-m', 'an earlier image')
  // Copied here without a download, as after packing them: nothing notes where they are from
  for (const [path, data] of FILES) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), data)
  }
  const next = image('history-next', [['artifacts/hello/bin/hello', utf8('\0asm hello 2'), 0o755]])
  writeFileSync(join(dir, 'image-files.json'), readFileSync(join(next.dir, 'image-files.json')))
  writeFileSync(join(dir, 'artifacts/hello/share/README'), 'rebuilt\n')
  await assert.rejects(fetchOsImage({ dir, archive: next.archivePath, cacheDir }), /^Error: OS_IMAGE_LOCAL_CHANGES:artifacts\/hello\/share\/README: /u)
  writeFileSync(join(dir, 'artifacts/hello/share/README'), 'hello\n')
  assert.equal((await fetchOsImage({ dir, archive: next.archivePath, cacheDir })).fetched, true)
  assert.equal(readFileSync(join(dir, 'artifacts/hello/bin/hello'), 'utf8'), '\0asm hello 2')
})

test('a checked archive installs every indexed file, keeps modes, and is served from the cache afterwards', async () => {
  const { dir, archivePath, cacheDir } = image('fetch')
  assert.throws(() => requireImageFiles(dir), /^Error: OS_IMAGE_NOT_FETCHED:artifacts\/hello\/bin\/hello: run node scripts\/fetch-os-image\.ts, or /u)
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
  const tampered = FILES.map(([path, data, mode]) => ([path, path.endsWith('README') ? utf8('HELLO\n') : data, mode] as ImageFile))
  const forged = image('forged', tampered, FILES)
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
