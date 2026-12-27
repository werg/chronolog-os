// SPDX-License-Identifier: MIT
// The coding tools' one-shot builds are made once, with the image
// (packages/image: artifacts/tool-builds/ and tool-builds.json). Preparing an image
// pins them (`tool.builds`) and neither builds nor stores one, but for the shell's, which every OS runs; a host stores them (`storeOsImageBuilds`) and a device's
// first run fetches the build it takes (python-pinned-builds.test.ts has the real image). Two
// small programs stand for the tools.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { casRef, decodePackageNode, putBlobDag } from '@chronolog/peer-session/kernel'
import { toolBuilds } from '../packages/image/commands.ts'
import { forms } from '../packages/image/prepare.ts'
import { imagePackages, imageToolBuildSources, installOsHost, PREINSTALLED_DIR, PREINSTALLED_FORMAT, storeImageBuilds } from '../packages/wasm-os/src/os.ts'
import { COMMAND_MEMORY_BYTES } from '../packages/wasm-os/src/preinstalled.ts'
import { SHELL_LIMITS } from '../packages/wasm-os/src/os-browser.ts'
import { loadImageCasPack, saveImageCasPack } from '../packages/wasm-os/src/image-cache.ts'
import { pinnedWasiToolBuilds, TOOL_BUILDS_FORMAT, toolBuildKey, toolBuildsIndex, toolLowering } from '../packages/wasm-os/src/wasi-package.ts'
import { tempDir } from './temp-dir.ts'
import { present } from './present.ts'

const base = tempDir(test, 'tool-builds-')
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const utf8 = (text: string) => new TextEncoder().encode(text)
const newCas = () => new ContentAddressedStore({ store: new MemoryBytesStore() }) as unknown as Parameters<typeof installOsHost>[0] // each vendored package declares its own copy of the class

const MEMORY = COMMAND_MEMORY_BYTES
/** A program that differs by its number. */
const program = (n: number) => new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 0x60, 0, 1, 0x7f, 3, 2, 1, 0, 10, 6, 1, 4, 0, 0x41, n, 0x0b])
const TOOL = program(1), TOOLS = { 'tool-0': TOOL, 'tool-1': program(2) }

/** The folder of an image with the builds of `tools`, as packages/image makes them, and their index. */
async function image(name: string, tools: Record<string, Uint8Array>) {
  const dir = join(base, name), made: Record<string, string> = {}
  mkdirSync(join(dir, 'programs'), { recursive: true })
  for (const [tool, bytes] of Object.entries(tools)) {
    writeFileSync(join(dir, 'programs', tool), bytes)
    await forms.tool(join(dir, 'programs', tool), 'command', made[tool] = join(dir, 'made', tool))
  }
  const index = toolBuilds(made, dir)
  writeFileSync(join(dir, 'tool-builds.json'), JSON.stringify(index))
  return { dir, index }
}

test('the image has one build of each program, its pins name those builds, and a host stores them from the files', async () => {
  const { dir, index } = await image('pinned', { ...TOOLS, 'the-first-again': TOOL })
  assert.equal(Object.keys(index.programs).length, 2)
  assert.deepEqual(readdirSync(join(dir, 'artifacts', 'tool-builds')).sort(), Object.values(index.programs).map(p => `${p.root}.wasm`).sort())
  for (const [key, built] of Object.entries(index.programs)) {
    const bytes = new Uint8Array(readFileSync(join(dir, 'artifacts', 'tool-builds', `${built.root}.wasm`)))
    assert.equal(built.root, (await putBlobDag(newCas(), bytes, 'public')).hash, `${key}: its root is its bytes' blob root`)
    assert.equal(built.bytes, bytes.byteLength)
    assert.equal(key, toolBuildKey(present(Object.values(TOOLS).find(source => sha256(source) === built.sourceHash)), MEMORY))
  }

  // The pins name the indexed builds
  const pins = await Promise.all(Object.values(TOOLS).map(bytes => pinnedWasiToolBuilds(index, bytes, { maxMemoryBytes: MEMORY })))
  assert.deepEqual(Object.assign({}, ...pins), Object.fromEntries(Object.entries(index.programs).map(([key, p]) => [key, casRef(p.root)])))
  const cas = newCas()

  // A host stores them from the image's files, once; a device reading the root gets the build's bytes.
  const roots = Object.values(index.programs).map(p => p.root)
  assert.deepEqual((await storeImageBuilds(cas, roots, { dir })).sort(), [...roots].sort())
  assert.deepEqual(await storeImageBuilds(cas, roots, { dir }), [], 'a held build is not stored again')
  for (const root of roots) assert.notEqual(await cas.get(root, 'public'), null)
})

test('nearest refusals: a build file that is not the indexed build, a missing file, and an index for other bytes pins nothing', async () => {
  const { dir, index } = await image('refused', TOOLS)
  const [key, { root }] = present(Object.entries(index.programs)[0])
  const file = join(dir, 'artifacts', 'tool-builds', `${root}.wasm`)
  writeFileSync(file, utf8('tampered build'))
  await assert.rejects(storeImageBuilds(newCas(), [root], { dir }), { message: `IMAGE_BUILD_MISMATCH:${key}` },
    'a build file that is not the indexed build is refused')
  rmSync(file)
  await assert.rejects(storeImageBuilds(newCas(), [root], { dir }), { message: `IMAGE_BUILD_FILE_MISSING:tool-builds/${root}.wasm` })

  // Other bytes or other memory: their keys are not the index's, so nothing is pinned.
  const limits = { maxMemoryBytes: MEMORY }
  assert.equal(Object.keys(present(await pinnedWasiToolBuilds(index, TOOL, limits))).length, 1)
  assert.equal(await pinnedWasiToolBuilds(index, program(3), limits), null)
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
  const pins = async (cas: Awaited<ReturnType<typeof newCas>>, ref: string) =>
    decodePackageNode(present(await cas.get(ref.slice('cas:sha256-'.length), 'public')).bytes).tool?.builds
  const { programs } = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'tool-builds.json'), 'utf8'))
  const key = toolBuildKey(shell.bytes, shell.maxMemoryBytes), cas = newCas()
  const host = await installOsHost(cas, { packages: {} })
  assert.deepEqual(await pins(cas, host.shell), { [key]: `cas:sha256-${present(programs[key]).root}` })
  assert.notEqual(await cas.get(programs[key].root, 'public'), null, 'the first command finds it')
  const others = (Object.values(programs) as { root: string }[]).filter(program => program.root !== programs[key].root)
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
  const readFile = async (p: string) => {
    assert.equal(p, 'nano/bin/nano')
    return minimalWasm
  }
  const casUnpinned = newCas()
  const unpinned = await imagePackages(casUnpinned, { index, readFile })
  const unpinnedPkg = decodePackageNode(present(await casUnpinned.get(present(unpinned.nano).slice('cas:sha256-'.length), 'public')).bytes)
  assert.equal(unpinnedPkg.tool?.builds, undefined)

  // With a toolBuilds index containing nano's key, imagePackages pins its build
  const { index: builtIndex } = await image('nix-pinned', { nano: minimalWasm })
  const casPinned = newCas()
  const pinned = await imagePackages(casPinned, { index, readFile, toolBuilds: builtIndex })
  const pinnedPkg = decodePackageNode(present(await casPinned.get(present(pinned.nano).slice('cas:sha256-'.length), 'public')).bytes)
  const key = toolBuildKey(minimalWasm, COMMAND_MEMORY_BYTES)
  assert.deepEqual(pinnedPkg.tool?.builds, { [key]: casRef(present(builtIndex.programs[key]).root) })

  // Negative case: a toolBuilds index that does not match nano's bytes produces the exact same ref as omitted toolBuilds
  const casOther = newCas()
  const { index: otherIndex } = await image('nix-other', TOOLS)
  const unpinnedWithOther = await imagePackages(casOther, { index, readFile, toolBuilds: otherIndex })
  assert.equal(unpinnedWithOther.nano, unpinned.nano)
})

test('a tool that loads libraries is built in the form its runs take, any other in the one that stops for its children', () => {
  const module = (...imports: number[]) => new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 6, 1, 0x60, 2, 0x7f, 0x7f, 0, ...imports])
  const entry = (from: string, name: string) => [from.length, ...utf8(from), name.length, ...utf8(name), 0, 0]
  const importing = (...entries: number[][]) => module(2, entries.flat().length + 1, entries.length, ...entries.flat())
  assert.equal(toolLowering(importing(entry('env', 'fork'), entry('env', 'dlopen'))), 'main')
  assert.equal(toolLowering(importing(entry('env', 'fork'), entry('ENV', 'dlopen'))), 'stopping')
  assert.equal(toolLowering(module()), 'stopping')
  const js = new Uint8Array(readFileSync(new URL('../packages/wasm-os-tools/artifacts/js.wasm', import.meta.url)))
  assert.equal(toolLowering(js), 'main', '`node` loads what it compiled')
})
