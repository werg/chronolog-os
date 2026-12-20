// SPDX-License-Identifier: MIT
// scripts/fetch-clang-image.mjs: the packed toolchain arrives as one archive, checked by its sha256
// and then file by file against clang.json, before it replaces artifacts/clang/. A tiny synthetic
// toolchain stands for the real one (built by scripts/build-clang-image.mjs, over 150 MB).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { installClangImage, readTar, unpackClangImage } from '../scripts/fetch-clang-image.mjs'
import { preinstalledPackages } from '../packages/wasm-os/src/os.mjs'
import { checkClangImage } from '../scripts/check-wasm-os-package.mjs'
import { CLANG_IMAGE_ARCHIVE, CLANG_IMAGE_FORMAT, CLANG_LIMITS } from '../packages/wasm-os/src/clang-image.mjs'

const SCRIPT = new URL('../scripts/fetch-clang-image.mjs', import.meta.url).pathname
const dir = mkdtempSync(join(tmpdir(), 'clang-image-fetch-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const utf8 = text => new TextEncoder().encode(text)

/** A tar as GNU tar --format=posix writes it: a pax `path` record for a name past 100 bytes. */
function tar(entries) {
  const blocks = []
  const header = (name, size, type) => {
    const block = new Uint8Array(512)
    block.set(utf8(name.slice(0, 100)), 0)
    block.set(utf8('0000644\0'), 100)
    block.set(utf8(size.toString(8).padStart(11, '0') + '\0'), 124)
    block.set(utf8('00000000000\0'), 136)
    block[156] = type.charCodeAt(0)
    block.set(utf8('ustar\0' + '00'), 257)
    block.fill(0x20, 148, 156)
    block.set(utf8(block.reduce((n, b) => n + b, 0).toString(8).padStart(6, '0') + '\0 '), 148)
    return block
  }
  const data = bytes => {
    const padded = new Uint8Array(Math.ceil(bytes.length / 512) * 512)
    padded.set(bytes)
    return padded
  }
  for (const { path, type = '0', bytes = new Uint8Array() } of entries) {
    if (path.length > 100) {
      const record = ` path=${path}\n`
      let length = record.length
      while (String(length).length + record.length !== length) length = String(length).length + record.length
      const pax = utf8(`${length}${record}`)
      blocks.push(header('PaxHeaders/x', pax.length, 'x'), data(pax))
    }
    blocks.push(header(path, bytes.length, type), data(bytes))
  }
  blocks.push(new Uint8Array(1024))
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0))
  let at = 0
  for (const block of blocks) { out.set(block, at); at += block.length }
  return out
}

const LONG = `lib/sysroot/include/wasm32-wasip1/c++/v1/__algorithm/${'ranges_'.repeat(12)}find.h`
const FILES = { 'bin/cc.wasm': utf8('\0asm driver'), 'bin/llvm.wasm': utf8('\0asm clang'), [LONG]: utf8('#pragma once\n') }
const INDEX = { format: CLANG_IMAGE_FORMAT, llvm: '23.1.0', rev: '895aa2c896ad', wasiSdk: '34', dir: 'clang', limits: CLANG_LIMITS,
  files: Object.fromEntries(Object.entries(FILES).map(([path, bytes]) => [path, sha256(bytes)])) }
const entries = (files = FILES) => [{ path: 'clang/', type: '5' }, ...Object.entries(files).map(([path, bytes]) => ({ path: `clang/${path}`, bytes }))]
const ARCHIVE = new Uint8Array(zstdCompressSync(tar(entries())))
const ARCHIVE_SHA = sha256(ARCHIVE)

test('a synthetic toolchain archive unpacks, checked by its sha256 and file by file, and replaces the output', () => {
  assert.deepEqual(readTar(tar(entries())).map(e => e.path), ['clang', 'clang/bin/cc.wasm', 'clang/bin/llvm.wasm', `clang/${LONG}`], 'pax long names')
  const files = unpackClangImage(ARCHIVE, { index: INDEX, sha256: ARCHIVE_SHA })
  assert.deepEqual([...files.keys()].sort(), Object.keys(FILES).sort())
  const gz = new Uint8Array(gzipSync(tar(entries())))
  assert.equal(unpackClangImage(gz, { index: INDEX, sha256: sha256(gz) }).size, 3, 'gzip too')
  const out = join(dir, 'artifacts', 'clang')
  installClangImage(new Map([['bin/old.wasm', utf8('old')]]), out)
  installClangImage(files, out)
  assert.equal(existsSync(join(out, 'bin/old.wasm')), false, 'the output is replaced, not merged')
  assert.deepEqual(new Uint8Array(readFileSync(join(out, LONG))), FILES[LONG])
})

test('the CLI takes a local archive with its sha256; an override without --sha256 must match the pinned archive', () => {
  const archive = join(dir, 'clang-image.tar.zst'), index = join(dir, 'clang.json'), out = join(dir, 'cli-out')
  writeFileSync(archive, ARCHIVE)
  writeFileSync(index, JSON.stringify(INDEX))
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, '--index', index, '--out', out, ...args], { encoding: 'utf8' })
  const ok = run('--archive', archive, '--sha256', ARCHIVE_SHA)
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /clang 23\.1\.0: 3 files/u)
  assert.deepEqual(new Uint8Array(readFileSync(join(out, 'bin/llvm.wasm'))), FILES['bin/llvm.wasm'])
  assert.match(CLANG_IMAGE_ARCHIVE.url, /^https:\/\/github\.com\/werg\/chronolog-os\/releases\/download\//u)
  assert.match(CLANG_IMAGE_ARCHIVE.sha256, /^[0-9a-f]{64}$/u)
  const mismatch = run('--archive', archive)
  assert.notEqual(mismatch.status, 0)
  assert.match(mismatch.stderr, /CLANG_IMAGE_ARCHIVE_DIGEST_MISMATCH/u)
})

test('nearest refusals: a wrong archive sha256, one file that differs, an extra or a missing file, a link; the output is left as it was', () => {
  const refuses = (archive, code, sha = sha256(archive)) => assert.throws(() => unpackClangImage(archive, { index: INDEX, sha256: sha }), { message: code },
    `refused as ${code}`)
  refuses(ARCHIVE, 'CLANG_IMAGE_ARCHIVE_DIGEST_MISMATCH', 'f'.repeat(64))
  refuses(ARCHIVE, 'CLANG_IMAGE_ARCHIVE_UNPINNED', null)
  const pack = files => new Uint8Array(zstdCompressSync(tar(entries(files))))
  refuses(pack({ ...FILES, 'bin/llvm.wasm': utf8('\0asm clang, changed') }), 'CLANG_IMAGE_FILE_DRIFT:bin/llvm.wasm')
  refuses(pack({ ...FILES, 'bin/extra.wasm': utf8('x') }), 'CLANG_IMAGE_EXTRA_FILE:bin/extra.wasm')
  const { 'bin/cc.wasm': _, ...without } = FILES
  refuses(pack(without), 'CLANG_IMAGE_FILE_MISSING:bin/cc.wasm')
  const outside = new Uint8Array(zstdCompressSync(tar([...entries(), { path: 'other/x', bytes: utf8('x') }])))
  refuses(outside, 'CLANG_IMAGE_EXTRA_FILE:other/x')
  const link = new Uint8Array(zstdCompressSync(tar([...entries(), { path: 'clang/bin/cc', type: '2' }])))
  refuses(link, 'CLANG_IMAGE_ARCHIVE_ENTRY:clang/bin/cc')
  const escape = new Uint8Array(zstdCompressSync(tar([...entries(), { path: 'clang/../../x', bytes: utf8('x') }])))
  refuses(escape, 'CLANG_IMAGE_ARCHIVE_ENTRY:clang/../../x')
  // Through the CLI: a refused archive leaves the installed output as it was.
  const archive = join(dir, 'bad.tar.zst'), index = join(dir, 'clang.json'), out = join(dir, 'kept')
  writeFileSync(index, JSON.stringify(INDEX))
  installClangImage(unpackClangImage(ARCHIVE, { index: INDEX, sha256: ARCHIVE_SHA }), out)
  const bad = pack({ ...FILES, 'bin/cc.wasm': utf8('tampered') })
  writeFileSync(archive, bad)
  const run = spawnSync(process.execPath, [SCRIPT, '--index', index, '--out', out, '--archive', archive, '--sha256', sha256(bad)], { encoding: 'utf8' })
  assert.notEqual(run.status, 0)
  assert.match(run.stderr, /CLANG_IMAGE_FILE_DRIFT:bin\/cc\.wasm/u)
  assert.deepEqual(new Uint8Array(readFileSync(join(out, 'bin/cc.wasm'))), FILES['bin/cc.wasm'], 'the installed toolchain is unchanged')
})

test('an image with clang.json but no fetched toolchain has no compilers; a fetched one has them; an incomplete one is an error', async () => {
  const imageWith = (name, files) => {
    const image = join(dir, name)
    mkdirSync(join(image, 'artifacts'), { recursive: true })
    writeFileSync(join(image, 'preinstalled.json'), JSON.stringify({ format: 'chronolog-autoport-preinstalled/v1', packages: [] }))
    writeFileSync(join(image, 'clang.json'), JSON.stringify(INDEX))
    if (files) installClangImage(files, join(image, 'artifacts', 'clang'))
    return preinstalledPackages(new ContentAddressedStore({ store: new MemoryBytesStore() }), { dir: image })
  }
  assert.deepEqual(Object.keys(await imageWith('unfetched', null)), [], 'not fetched: no compilers, rather than an OS that cannot start')
  const fetched = await imageWith('fetched', unpackClangImage(ARCHIVE, { index: INDEX, sha256: ARCHIVE_SHA }))
  assert.ok(['cc', 'clang', 'c++', 'wasm-ld', 'ar'].every(command => Object.hasOwn(fetched, command)), 'fetched: the compilers are installed')
  await assert.rejects(imageWith('incomplete', new Map([['bin/cc.wasm', FILES['bin/cc.wasm']]])), /bin\/llvm\.wasm|ranges_find\.h/u,
    'a toolchain directory missing a file clang.json lists is an error')
})

test('the package ships the toolchain whole: with clang.json, packing needs every listed file with its sha256 and nothing else', () => {
  const image = join(dir, 'package')
  mkdirSync(join(image, 'artifacts'), { recursive: true })
  checkClangImage(image) // no clang.json: nothing to ship
  writeFileSync(join(image, 'clang.json'), JSON.stringify(INDEX))
  assert.throws(() => checkClangImage(image), /run scripts\/fetch-clang-image\.mjs before packing/u)
  const out = join(image, 'artifacts', 'clang')
  installClangImage(unpackClangImage(ARCHIVE, { index: INDEX, sha256: ARCHIVE_SHA }), out)
  checkClangImage(image)
  writeFileSync(join(out, 'bin', 'cc.wasm'), 'tampered')
  assert.throws(() => checkClangImage(image), /toolchain file drift: bin\/cc\.wasm/u)
  writeFileSync(join(out, 'bin', 'cc.wasm'), FILES['bin/cc.wasm'])
  writeFileSync(join(out, 'bin', 'extra.wasm'), 'x')
  assert.throws(() => checkClangImage(image), /not the one clang\.json lists/u)
})

test('a rebuilt Clang index names its first difference from the committed one', async () => {
  const { firstIndexDifference } = await import('../scripts/build-clang-image.mjs')
  const committed = { format: CLANG_IMAGE_FORMAT, llvm: '23.1.0', files: { 'bin/cc.wasm': 'a'.repeat(64), 'bin/llvm.wasm': 'b'.repeat(64) } }
  assert.equal(firstIndexDifference(committed, structuredClone(committed)), 'formatting')
  assert.equal(firstIndexDifference(committed, { ...committed, llvm: '23.1.1' }), 'llvm committed="23.1.0" rebuilt="23.1.1"')
  assert.equal(firstIndexDifference(committed, { ...committed, files: { ...committed.files, 'bin/llvm.wasm': 'c'.repeat(64) } }),
    `files/bin/llvm.wasm committed=${'b'.repeat(64)} rebuilt=${'c'.repeat(64)}`)
  assert.equal(firstIndexDifference(committed, { ...committed, files: { 'bin/llvm.wasm': 'b'.repeat(64) } }),
    `files/bin/cc.wasm committed=${'a'.repeat(64)} rebuilt=absent`)
})
