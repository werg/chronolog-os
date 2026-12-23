// SPDX-License-Identifier: MIT
// The coding tools' and Clang's one-shot builds are made once, when the image is packed
// (scripts/build-tool-builds.mjs: artifacts/tool-builds/ and tool-builds.json). Preparing an image
// pins them (`tool.builds`) and neither builds nor stores one, so preparation writes what it wrote
// before the builds existed (bench-os); a host stores them (`storeOsImageBuilds`) and a device's
// first run fetches the build it takes. A synthetic toolchain and a stand-in build function stand
// for Clang and Chronolog's `wasiProcV3Build`.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { casRef, decodePackageNode, putBlobDag, wasiProcV3BuildKey } from '@chronolog/peer-session/kernel'
import { buildToolBuilds } from '../scripts/build-tool-builds.mjs'
import { checkToolBuilds } from '../scripts/check-wasm-os-package.mjs'
import { imageToolBuildSources, preinstalledPackages, storeImageToolBuilds } from '../packages/wasm-os/src/os.mjs'
import { loadImageCasPack, saveImageCasPack } from '../packages/wasm-os/src/image-cache.mjs'
import { CLANG_IMAGE_FORMAT, CLANG_LIMITS } from '../packages/wasm-os/src/clang-image.mjs'
import { pinnedWasiToolBuilds, TOOL_BUILDS_FORMAT, toolBuildsIndex } from '../packages/wasm-os/src/wasi-package.mjs'
import { tempDir } from './temp-dir.mjs'
import { present } from './present.mjs'

const base = tempDir(test, 'tool-builds-')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const utf8 = text => new TextEncoder().encode(text)
const newCas = () => /** @type {any} */ (new ContentAddressedStore({ store: new MemoryBytesStore() })) // each vendored package declares its own copy of the class

const FILES = { 'bin/cc.wasm': utf8('\0asm driver'), 'bin/llvm.wasm': utf8('\0asm clang'), 'lib/x.h': utf8('#pragma once\n') }
const CLANG = { format: CLANG_IMAGE_FORMAT, llvm: '23.1.0', rev: '895aa2c896ad', wasiSdk: '34', dir: 'clang', limits: CLANG_LIMITS,
  files: Object.fromEntries(Object.entries(FILES).map(([path, bytes]) => [path, sha256(bytes)])) }

/** An image directory with no commands but a fetched synthetic toolchain. */
function image(name) {
  const dir = join(base, name)
  for (const [path, bytes] of Object.entries(FILES)) {
    mkdirSync(join(dir, 'artifacts', 'clang', path, '..'), { recursive: true })
    writeFileSync(join(dir, 'artifacts', 'clang', path), bytes)
  }
  writeFileSync(join(dir, 'preinstalled.json'), JSON.stringify({ format: 'chronolog-autoport-preinstalled/v1', packages: [] }))
  writeFileSync(join(dir, 'clang.json'), JSON.stringify(CLANG))
  return dir
}

/** A stand-in for `wasiProcV3Build`: distinct bytes per program and lowering, and a count of calls. */
function stand() {
  const calls = []
  const build = (bytes, /** @type {{ maxMemoryBytes?: any, lowering?: any }} */ { maxMemoryBytes, lowering }) => {
    calls.push(lowering)
    return utf8(`built:${lowering}:${maxMemoryBytes}:${sha256(bytes)}`.repeat(64))
  }
  return { build, calls }
}

const toolOf = async (cas, ref) => decodePackageNode((await cas.get(ref.slice('cas:sha256-'.length), 'public')).bytes).tool

test('packing builds each program once per lowering; preparing pins those builds and neither builds nor stores one', async () => {
  const dir = image('pinned')
  mkdirSync(join(dir, 'artifacts', 'tool-builds'), { recursive: true })
  writeFileSync(join(dir, 'artifacts', 'tool-builds', 'stale.wasm'), utf8('an earlier build'))
  const { build, calls } = stand()
  const sources = await imageToolBuildSources({ dir })
  assert.deepEqual(sources.map(s => s.name), ['clang/bin/cc.wasm', 'clang/bin/llvm.wasm'], 'no coding tools outside the preinstalled image')
  const index = await buildToolBuilds({ dir, sources, build })
  assert.deepEqual(calls, ['none', 'static', 'none', 'static'])
  assert.deepEqual(readdirSync(join(dir, 'artifacts', 'tool-builds')).sort(), Object.values(index.programs).map(p => `${p.root}.wasm`).sort(),
    'the builds written are the ones indexed, and an earlier one is gone')
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'tool-builds.json'), 'utf8')), index)
  for (const [key, program] of Object.entries(index.programs)) {
    const bytes = new Uint8Array(readFileSync(join(dir, 'artifacts', 'tool-builds', `${program.root}.wasm`)))
    assert.equal(program.root, (await putBlobDag(newCas(), bytes, 'public')).hash, `${key}: its root is its bytes' blob root`)
    assert.equal(program.bytes, bytes.byteLength)
    assert.equal(key, wasiProcV3BuildKey(present(program.sourceHash), { maxMemoryBytes: CLANG_LIMITS.maxMemoryBytes, lowering: present(program.lowering) }))
  }
  checkToolBuilds(dir)

  // Preparation: the compilers pin exactly their indexed builds; the store holds none of them.
  const cas = newCas()
  const packages = await preinstalledPackages(cas, { dir })
  const pins = {}
  for (const command of ['cc', 'wasm-ld']) Object.assign(pins, present((await toolOf(cas, packages[command]))).builds)
  assert.deepEqual(pins, Object.fromEntries(Object.entries(index.programs).map(([key, p]) => [key, casRef(p.root)])),
    'the image pins every prebuilt build')
  for (const program of Object.values(index.programs)) {
    assert.equal(await cas.get(program.root, 'public'), null, 'preparation stores no prebuilt build')
  }
  assert.equal(calls.length, 4, 'preparation builds nothing')

  // A host stores them from the image's files, once; a device reading the root gets the build's bytes.
  const roots = Object.values(index.programs).map(p => p.root)
  assert.deepEqual((await storeImageToolBuilds(cas, roots, { dir })).sort(), [...roots].sort())
  assert.deepEqual(await storeImageToolBuilds(cas, roots, { dir }), [], 'a held build is not stored again')
  for (const program of Object.values(index.programs)) assert.notEqual(await cas.get(program.root, 'public'), null)
})

test('a program whose lowerings give the same bytes is one file, which both keys pin', async () => {
  const dir = image('same')
  const index = await buildToolBuilds({ dir, sources: await imageToolBuildSources({ dir }), build: bytes => utf8(`built:${sha256(bytes)}`) })
  const files = readdirSync(join(dir, 'artifacts', 'tool-builds'))
  assert.deepEqual([Object.keys(index.programs).length, files.length], [4, 2], 'two programs, each for two lowerings')
  checkToolBuilds(dir)
  const roots = files.map(file => file.replace('.wasm', ''))
  assert.deepEqual((await storeImageToolBuilds(newCas(), roots, { dir })).sort(), roots.sort(), 'a host finds each by its root')
})

test('nearest refusals: a build file that is not the indexed build, a missing or extra file, and an index for other bytes pins nothing', async () => {
  const dir = image('refused')
  const index = await buildToolBuilds({ dir, sources: await imageToolBuildSources({ dir }), build: stand().build })
  const [key, program] = Object.entries(index.programs)[0]
  const file = join(dir, 'artifacts', 'tool-builds', `${program.root}.wasm`)
  const original = readFileSync(file)
  writeFileSync(file, utf8('tampered build'))
  await assert.rejects(storeImageToolBuilds(newCas(), [program.root], { dir }), { message: `TOOL_BUILD_MISMATCH:${key}` },
    'a build file that is not the indexed build is refused')
  assert.throws(() => checkToolBuilds(dir), /tool build drift/u)
  rmSync(file)
  await assert.rejects(storeImageToolBuilds(newCas(), [program.root], { dir }), { message: `TOOL_BUILD_FILE_MISSING:tool-builds/${program.root}.wasm` })
  assert.throws(() => checkToolBuilds(dir), /run scripts\/build-tool-builds\.mjs/u)
  writeFileSync(file, original)
  writeFileSync(join(dir, 'artifacts', 'tool-builds', 'extra.wasm'), utf8('x'))
  assert.throws(() => checkToolBuilds(dir), /run scripts\/build-tool-builds\.mjs/u)

  // Other bytes or other memory: their keys are not the index's, so nothing is pinned.
  const limits = /** @type {Parameters<typeof pinnedWasiToolBuilds>[2]} */ ({ maxMemoryBytes: CLANG_LIMITS.maxMemoryBytes, lowerings: ['none', 'static'] })
  assert.equal(Object.keys(present(await pinnedWasiToolBuilds(index, FILES['bin/cc.wasm'], limits))).length, 2)
  assert.equal(await pinnedWasiToolBuilds(index, utf8('\0asm another driver'), limits), null)
  assert.equal(await pinnedWasiToolBuilds(index, FILES['bin/cc.wasm'], { ...limits, maxMemoryBytes: 64 * 1024 * 1024 }), null)
  assert.equal(await pinnedWasiToolBuilds(null, FILES['bin/cc.wasm'], limits), null, 'no index: no pins')
  for (const bad of [{ ...index, format: 'other' }, { ...index, dir: '../x' }, { ...index, programs: { [key]: { root: 'x' } } }]) {
    assert.throws(() => toolBuildsIndex(bad), { message: 'TOOL_BUILDS_INDEX_INVALID' })
  }
  assert.equal(TOOL_BUILDS_FORMAT, index.format)
})

test('an image cache pack is kept when the root pins a build the store does not hold', async t => {
  const cacheDir = join(base, 'private-cache')
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
  const cas = newCas()
  const leaf = await cas.put(utf8('image leaf'), [], 'public')
  const rootHash = await cas.put(utf8('image root'), [leaf], 'public')
  const held = await cas.put(utf8('a held python build'), [], 'public')
  const pinned = sha256(utf8('a prebuilt tool build this store never held'))
  const root = { ref: `cas:sha256-${rootHash}`, image: `cas:sha256-${leaf}`, jobs: {}, exceptions: null, builds: [held, pinned].sort() }
  assert.equal(await saveImageCasPack(cas, '2'.repeat(64), root, { cacheDir }), true,
    'a pinned build the store lacks keeps the pack')
  assert.equal(existsSync(join(cacheDir, `${'2'.repeat(64)}.cimg`)), true)
})

test('a pack save takes the store\'s own bodies, reads nothing else, and the load still verifies each', async t => {
  const cacheDir = join(base, 'own-cache')
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
  const cas = newCas()
  const leaf = await cas.put(utf8('image leaf'), [], 'public')
  const rootHash = await cas.put(utf8('image root'), [leaf], 'public')
  // What Chronolog's exportOwnBodies gives: each node as the store holds it (here its canonical bytes)
  const own = await Promise.all([rootHash, leaf].map(async hash => ({ hash, body: await cas.getRaw(hash, 'public') })))
  const calls = { export: 0, other: 0 }
  const exporting = (bodies) => new Proxy(cas, {
    get(target, prop) {
      if (prop === 'exportOwnBodies') return async roots => { calls.export++; assert.deepEqual([...roots], [rootHash]); return bodies }
      if (prop === 'getTransferBodies' || prop === 'reachable' || prop === 'getRaw') return (...args) => { calls.other++; return target[prop](...args) }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const root = { ref: `cas:sha256-${rootHash}`, image: `cas:sha256-${leaf}`, jobs: {}, exceptions: null, builds: [] }
  assert.equal(await saveImageCasPack(exporting(own), '4'.repeat(64), root, { cacheDir }), true)
  assert.deepEqual(calls, { export: 1, other: 0 }, 'the save reads the store only through its own-bodies export')
  const fresh = newCas()
  assert.deepEqual(await loadImageCasPack(fresh, '4'.repeat(64), { cacheDir }), root)
  assert.notEqual(await fresh.get(leaf, 'public'), null)

  // An exported body that is not its node (a store altered at rest) is packed as a claim the load refuses
  const altered = own.map(({ hash, body }) => ({ hash, body: hash === leaf ? utf8('altered at rest') : body }))
  assert.equal(await saveImageCasPack(exporting(altered), '5'.repeat(64), root, { cacheDir }), true)
  assert.equal(await loadImageCasPack(newCas(), '5'.repeat(64), { cacheDir }), null, 'the load verifies every exported body')
  // A node the store does not hold: no pack
  assert.equal(await saveImageCasPack(exporting(null), '6'.repeat(64), root, { cacheDir }), false)
})
