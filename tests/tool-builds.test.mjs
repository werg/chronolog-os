// SPDX-License-Identifier: MIT
// The coding tools' one-shot builds are made once, when the image is packed
// (scripts/build-tool-builds.mjs: artifacts/tool-builds/ and tool-builds.json). Preparing an image
// pins them (`tool.builds`) and neither builds nor stores one, so preparation writes what it wrote
// before the builds existed (bench-os); a host stores them (`storeOsImageBuilds`) and a device's
// first run fetches the build it takes (python-pinned-builds.test.mjs has the real image). Two
// synthetic programs and a stand-in build function stand for the tools and Chronolog's `wasiProcV3Build`.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { casRef, decodePackageNode, putBlobDag } from '@chronolog/peer-session/kernel'
import { buildToolBuilds } from '../scripts/build-tool-builds.mjs'
import { checkToolBuilds } from '../scripts/check-wasm-os-package.mjs'
import { imageToolBuildSources, installOsHost, storeImageBuilds } from '../packages/wasm-os/src/os.mjs'
import { putShellPackage, SHELL_LIMITS } from '../packages/wasm-os/src/os-browser.mjs'
import { loadImageCasPack, saveImageCasPack } from '../packages/wasm-os/src/image-cache.mjs'
import { pinnedWasiToolBuilds, TOOL_BUILDS_FORMAT, toolBuildKey, toolBuildsIndex } from '../packages/wasm-os/src/wasi-package.mjs'
import { tempDir } from './temp-dir.mjs'
import { present } from './present.mjs'

const base = tempDir(test, 'tool-builds-')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const utf8 = text => new TextEncoder().encode(text)
const newCas = () => /** @type {any} */ (new ContentAddressedStore({ store: new MemoryBytesStore() })) // each vendored package declares its own copy of the class

const MEMORY = 256 * 1024 * 1024
const TOOL = utf8('\0asm tool')
/** @type {ReturnType<typeof import('../packages/wasm-os/src/os.mjs').imageToolBuildSources>} */
const SOURCES = [TOOL, utf8('\0asm other')].map((bytes, i) => ({ name: `tool-${i}`, bytes, maxMemoryBytes: MEMORY }))
const image = (/** @type {string} */ name) => {
  mkdirSync(join(base, name, 'artifacts', 'tool-builds'), { recursive: true })
  return join(base, name)
}

/** A stand-in for `wasiProcV3Build`: distinct bytes per program, and the programs it was called for. */
function stand() {
  const calls = []
  const build = (bytes, /** @type {{ maxMemoryBytes?: any }} */ { maxMemoryBytes }) => {
    calls.push(sha256(bytes))
    return utf8(`built:${maxMemoryBytes}:${sha256(bytes)}`.repeat(64))
  }
  return { build, calls }
}

test('packing builds each program once, its pins name those builds, and a host stores them from the files', async () => {
  const dir = image('pinned')
  writeFileSync(join(dir, 'artifacts', 'tool-builds', 'stale.wasm'), utf8('an earlier build'))
  const { build, calls } = stand()
  const index = await buildToolBuilds({ dir, sources: [...SOURCES, SOURCES[0]], build })
  assert.deepEqual(calls, SOURCES.map(s => sha256(s.bytes)))
  assert.deepEqual(readdirSync(join(dir, 'artifacts', 'tool-builds')).sort(), Object.values(index.programs).map(p => `${p.root}.wasm`).sort(),
    'the builds written are the ones indexed, and an earlier one is gone')
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'tool-builds.json'), 'utf8')), index)
  for (const [key, program] of Object.entries(index.programs)) {
    const bytes = new Uint8Array(readFileSync(join(dir, 'artifacts', 'tool-builds', `${program.root}.wasm`)))
    assert.equal(program.root, (await putBlobDag(newCas(), bytes, 'public')).hash, `${key}: its root is its bytes' blob root`)
    assert.equal(program.bytes, bytes.byteLength)
    const source = present(SOURCES.find(s => sha256(s.bytes) === program.sourceHash)).bytes
    assert.equal(key, toolBuildKey(source, MEMORY))
  }

  // The pins name the indexed builds
  const pins = await Promise.all(SOURCES.map(({ bytes }) => pinnedWasiToolBuilds(index, bytes, { maxMemoryBytes: MEMORY })))
  assert.deepEqual(Object.assign({}, ...pins), Object.fromEntries(Object.entries(index.programs).map(([key, p]) => [key, casRef(p.root)])))
  const cas = newCas()

  // A host stores them from the image's files, once; a device reading the root gets the build's bytes.
  const roots = Object.values(index.programs).map(p => p.root)
  assert.deepEqual((await storeImageBuilds(cas, roots, { dir })).sort(), [...roots].sort())
  assert.deepEqual(await storeImageBuilds(cas, roots, { dir }), [], 'a held build is not stored again')
  for (const program of Object.values(index.programs)) assert.notEqual(await cas.get(program.root, 'public'), null)
})

test('nearest refusals: a build file that is not the indexed build, a missing or extra file, and an index for other bytes pins nothing', async () => {
  const dir = image('refused')
  const index = await buildToolBuilds({ dir, sources: SOURCES, build: stand().build })
  const [key, program] = Object.entries(index.programs)[0]
  const file = join(dir, 'artifacts', 'tool-builds', `${program.root}.wasm`)
  const original = readFileSync(file)
  writeFileSync(file, utf8('tampered build'))
  await assert.rejects(storeImageBuilds(newCas(), [program.root], { dir }), { message: `IMAGE_BUILD_MISMATCH:${key}` },
    'a build file that is not the indexed build is refused')
  assert.throws(() => checkToolBuilds(dir), /tool build drift/u)
  rmSync(file)
  await assert.rejects(storeImageBuilds(newCas(), [program.root], { dir }), { message: `IMAGE_BUILD_FILE_MISSING:tool-builds/${program.root}.wasm` })
  assert.throws(() => checkToolBuilds(dir), /run scripts\/build-tool-builds\.mjs/u)
  writeFileSync(file, original)

  // Other bytes or other memory: their keys are not the index's, so nothing is pinned.
  const limits = { maxMemoryBytes: MEMORY }
  assert.equal(Object.keys(present(await pinnedWasiToolBuilds(index, TOOL, limits))).length, 1)
  assert.equal(await pinnedWasiToolBuilds(index, utf8('\0asm another tool'), limits), null)
  assert.equal(await pinnedWasiToolBuilds(index, TOOL, { maxMemoryBytes: 64 * 1024 * 1024 }), null)
  assert.equal(await pinnedWasiToolBuilds(null, TOOL, limits), null, 'no index: no pins')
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
  const root = { ref: `cas:sha256-${rootHash}`, image: `cas:sha256-${leaf}`, jobs: {}, builds: [held, pinned].sort() }
  assert.equal(await saveImageCasPack(cas, '2'.repeat(64), root, { cacheDir }), true,
    'a pinned build the store lacks keeps the pack')
  assert.equal(existsSync(join(cacheDir, `${'2'.repeat(64)}.cimg`)), true)
})

test('chronolog-shell is included in imageToolBuildSources and installOsHost pins its prebuilt build', async () => {
  const sources = imageToolBuildSources()
  const shSource = sources.find(s => s.name === 'sh')
  assert.ok(shSource, 'imageToolBuildSources must include chronolog-shell as sh')
  assert.equal(shSource.maxMemoryBytes, SHELL_LIMITS.maxMemoryBytes)

  // putShellPackage attaches pinned tool.builds when provided, and omits them when null
  const cas = newCas()
  const blobRef = casRef((await putBlobDag(cas, utf8('\0asm shell'), 'public')).hash)
  const buildRef = casRef((await putBlobDag(cas, utf8('prebuilt-shell'), 'public')).hash)
  const buildKey = 'a'.repeat(64)
  const withBuildsRef = await putShellPackage(cas, blobRef, { builds: { [buildKey]: buildRef } })
  const withBuildsNode = await cas.get(withBuildsRef.slice('cas:sha256-'.length), 'public')
  assert.deepEqual(decodePackageNode(present(withBuildsNode).bytes).tool?.builds, { [buildKey]: buildRef })

  // installOsHost prebuilds a large WASI shell binary and stores its build in CAS (using a
  // >TOOL_BUILD_MIN_BYTES WASI binary accepted by the installed Chronolog runtime)
  const { STARTER_PACKAGES } = await import('../packages/wasm-os/src/starter-packages.mjs')
  const sampleWasmPath = STARTER_PACKAGES.fd?.wasmPath ?? STARTER_PACKAGES.rg?.wasmPath
  assert.ok(sampleWasmPath && existsSync(sampleWasmPath), 'expected a bundled >512 KiB starter WASI binary')
  const hostCas = newCas()
  const host = await installOsHost(hostCas, { packages: {}, shellWasmBytes: new Uint8Array(readFileSync(sampleWasmPath)) })
  const shellNode = await hostCas.get(host.shell.slice('cas:sha256-'.length), 'public')
  const shellBuilds = decodePackageNode(present(shellNode).bytes).tool?.builds
  assert.ok(shellBuilds && Object.keys(shellBuilds).length === 1, 'installOsHost must pin a prebuilt shell build')
  const [pinnedRef] = Object.values(shellBuilds)
  assert.ok(await hostCas.get(pinnedRef.slice('cas:sha256-'.length), 'public'), 'prebuilt shell build must be stored in CAS')
})
