// SPDX-License-Identifier: MIT
// scripts/fetch-clang-image.ts: the packed toolchain arrives as one archive, checked by its sha256
// and then file by file against clang.json, before it replaces artifacts/clang/. A tiny synthetic
// toolchain stands for the real one (built by scripts/build-clang-image.ts, over 150 MB).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { installClangImage, unpackClangImage } from '../scripts/fetch-clang-image.ts'
import { preinstalledPackages } from '../packages/wasm-os/src/os.ts'
import { checkClangImage } from '../scripts/check-wasm-os-package.ts'
import { CLANG_IMAGE_FORMAT, CLANG_LIMITS } from '../packages/wasm-os/src/clang-image.ts'
import { tempDir } from './temp-dir.ts'

const SCRIPT = new URL('../scripts/fetch-clang-image.ts', import.meta.url).pathname
const dir = tempDir(test, 'clang-image-fetch-')
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const utf8 = (text: string) => new TextEncoder().encode(text)

/** A tar as GNU tar --format=posix writes it: a pax `path` record for a name past 100 bytes. */
function tar(entries: { path: string, type?: string, bytes?: Uint8Array }[]) {
  const blocks: Uint8Array[] = []
  const header = (name: string, size: number, type: string) => {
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
  const data = (bytes: Uint8Array) => {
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
  const files = unpackClangImage(ARCHIVE, { index: INDEX, sha256: ARCHIVE_SHA })
  assert.deepEqual([...files.keys()].sort(), Object.keys(FILES).sort())
  const out = join(dir, 'artifacts', 'clang')
  installClangImage(new Map([['bin/old.wasm', utf8('old')]]), out)
  installClangImage(files, out)
  assert.equal(existsSync(join(out, 'bin/old.wasm')), false, 'the output is replaced, not merged')
  assert.deepEqual(new Uint8Array(readFileSync(join(out, LONG))), FILES[LONG])
})

test('the CLI installs a local archive with its sha256; a tampered or escaping archive is refused and the output left as it was', () => {
  const archive = join(dir, 'clang-image.tar.zst'), index = join(dir, 'clang.json'), out = join(dir, 'cli-out')
  writeFileSync(archive, ARCHIVE)
  writeFileSync(index, JSON.stringify(INDEX))
  const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, '--index', index, '--out', out, ...args], { encoding: 'utf8' })
  const ok = run('--archive', archive, '--sha256', ARCHIVE_SHA)
  assert.equal(ok.status, 0, ok.stderr)
  assert.deepEqual(new Uint8Array(readFileSync(join(out, 'bin/llvm.wasm'))), FILES['bin/llvm.wasm'])

  assert.throws(() => unpackClangImage(ARCHIVE, { index: INDEX, sha256: 'f'.repeat(64) }), /CLANG_IMAGE_ARCHIVE_DIGEST_MISMATCH/u)
  const escape = new Uint8Array(zstdCompressSync(tar([...entries(), { path: 'clang/../../x', bytes: utf8('x') }])))
  assert.throws(() => unpackClangImage(escape, { index: INDEX, sha256: sha256(escape) }), /CLANG_IMAGE_ARCHIVE_ENTRY/u)
  const bad = new Uint8Array(zstdCompressSync(tar(entries({ ...FILES, 'bin/cc.wasm': utf8('tampered') }))))
  writeFileSync(archive, bad)
  const refused = run('--archive', archive, '--sha256', sha256(bad))
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /CLANG_IMAGE_FILE_DRIFT:bin\/cc\.wasm/u)
  assert.deepEqual(new Uint8Array(readFileSync(join(out, 'bin/cc.wasm'))), FILES['bin/cc.wasm'], 'the installed toolchain is unchanged')
})

test('an image with clang.json but no fetched toolchain has no compilers; a fetched one has them; an incomplete one is an error', async () => {
  const imageWith = (name: string, files: Map<string, Uint8Array> | null) => {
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

test('packing refuses a toolchain that is not the one clang.json lists', () => {
  const image = join(dir, 'package'), out = join(image, 'artifacts', 'clang')
  mkdirSync(join(image, 'artifacts'), { recursive: true })
  writeFileSync(join(image, 'clang.json'), JSON.stringify(INDEX))
  assert.throws(() => checkClangImage(image), /fetch-clang-image/u)
  installClangImage(unpackClangImage(ARCHIVE, { index: INDEX, sha256: ARCHIVE_SHA }), out)
  checkClangImage(image)
  writeFileSync(join(out, 'bin', 'cc.wasm'), 'tampered')
  assert.throws(() => checkClangImage(image), /toolchain file drift/u)
})
