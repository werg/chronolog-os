// SPDX-License-Identifier: MIT
// The coding tools' one-shot builds are made once, when the image is packed
// (scripts/build-tool-builds.mjs: artifacts/tool-builds/ and tool-builds.json). Preparing an image
// pins them (`tool.builds`) and neither builds nor stores one, but for the shell's, which every OS runs; a host stores them (`storeOsImageBuilds`) and a device's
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
import { imagePackages, imageToolBuildSources, installOsHost, PREINSTALLED_DIR, PREINSTALLED_FORMAT, storeImageBuilds } from '../packages/wasm-os/src/os.mjs'
import { COMMAND_MEMORY_BYTES } from '../packages/wasm-os/src/preinstalled.mjs'
import { SHELL_LIMITS } from '../packages/wasm-os/src/os-browser.mjs'
import { loadImageCasPack, saveImageCasPack } from '../packages/wasm-os/src/image-cache.mjs'
import { pinnedWasiToolBuilds, TOOL_BUILDS_FORMAT, toolBuildKey, toolBuildsIndex, toolLowering } from '../packages/wasm-os/src/wasi-package.mjs'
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

test("the shell's build is made with the image, pinned and stored with the OS; another shell's is made by the device that runs it", async () => {
  const shell = present(imageToolBuildSources().find(s => s.name === 'sh'))
  assert.equal(shell.maxMemoryBytes, SHELL_LIMITS.maxMemoryBytes)
  /** What the shell of an OS pins */
  const pins = async (/** @type {Awaited<ReturnType<typeof newCas>>} */ cas, /** @type {string} */ ref) =>
    decodePackageNode(present(await cas.get(ref.slice('cas:sha256-'.length), 'public')).bytes).tool?.builds
  const { programs } = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'tool-builds.json'), 'utf8'))
  const key = toolBuildKey(shell.bytes, shell.maxMemoryBytes), cas = newCas()
  const host = await installOsHost(cas, { packages: {} })
  assert.deepEqual(await pins(cas, host.shell), { [key]: `cas:sha256-${present(programs[key]).root}` })
  assert.notEqual(await cas.get(programs[key].root, 'public'), null, 'the first command finds it')
  const others = Object.values(programs).filter(program => program.root !== programs[key].root)
  for (const { root } of others) assert.equal(await cas.get(root, 'public'), null, 'pinned, and stored by the host alone')

  const elsewhere = newCas(), other = await installOsHost(elsewhere, { packages: {}, shellWasmBytes: utf8('\0asm another shell') })
  assert.equal(await pins(elsewhere, other.shell), undefined)
  assert.equal(await elsewhere.get(programs[key].root, 'public'), null, "another shell's OS holds none")
})

test('imagePackages pins prebuilt tool builds on converted nixpkgs commands when indexed, and preserves refs when omitted', async () => {
  // Minimal valid wasm module (empty magic + version) so wasmImportNames parses it cleanly
  const minimalWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
  const index = {
    format: PREINSTALLED_FORMAT,
    packages: [{
      attr: 'nano',
      pname: 'nano',
      version: '8.0',
      data: [],
      commands: [{ name: 'nano' }],
    }],
  }
  const readFile = async (/** @type {string} */ p) => {
    assert.equal(p, 'nano/bin/nano')
    return minimalWasm
  }
  const casUnpinned = newCas()
  const unpinned = await imagePackages(casUnpinned, { index, readFile })
  const unpinnedPkg = decodePackageNode(present(await casUnpinned.get(unpinned.nano.slice('cas:sha256-'.length), 'public')).bytes)
  assert.equal(unpinnedPkg.tool?.builds, undefined)

  // With a toolBuilds index containing nano's key, imagePackages pins its build
  const dir = image('nix-pinned')
  const builtIndex = await buildToolBuilds({
    dir,
    sources: [{ name: 'nano', bytes: minimalWasm, maxMemoryBytes: COMMAND_MEMORY_BYTES }],
    build: stand().build,
  })
  const casPinned = newCas()
  const pinned = await imagePackages(casPinned, { index, readFile, toolBuilds: builtIndex })
  const pinnedPkg = decodePackageNode(present(await casPinned.get(pinned.nano.slice('cas:sha256-'.length), 'public')).bytes)
  const key = toolBuildKey(minimalWasm, COMMAND_MEMORY_BYTES)
  assert.deepEqual(pinnedPkg.tool?.builds, { [key]: casRef(present(builtIndex.programs[key]).root) })

  // Negative case: a toolBuilds index that does not match nano's bytes produces the exact same ref as omitted toolBuilds
  const casOther = newCas()
  const otherIndex = await buildToolBuilds({ dir: image('nix-other'), sources: SOURCES, build: stand().build })
  const unpinnedWithOther = await imagePackages(casOther, { index, readFile, toolBuilds: otherIndex })
  assert.equal(unpinnedWithOther.nano, unpinned.nano)
})

test('a tool that loads libraries is built in the form its runs take, any other in the one that stops for its children', () => {
  const module = (/** @type {number[]} */ ...imports) => new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 6, 1, 0x60, 2, 0x7f, 0x7f, 0, ...imports])
  const entry = (/** @type {string} */ from, /** @type {string} */ name) => [from.length, ...utf8(from), name.length, ...utf8(name), 0, 0]
  const importing = (/** @type {number[][]} */ ...entries) => module(2, entries.flat().length + 1, entries.length, ...entries.flat())
  assert.equal(toolLowering(importing(entry('env', 'fork'), entry('env', 'dlopen'))), 'main')
  assert.equal(toolLowering(importing(entry('env', 'fork'), entry('ENV', 'dlopen'))), 'stopping')
  assert.equal(toolLowering(module()), 'stopping')
  const js = new Uint8Array(readFileSync(new URL('../packages/wasm-os-tools/artifacts/js.wasm', import.meta.url)))
  assert.equal(toolLowering(js), 'main', '`node` loads what it compiled')
})
