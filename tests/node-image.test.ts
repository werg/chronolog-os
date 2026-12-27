// The image's Node.js: one package under three names, packed whole or not at all.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { ENV_PRESETS, lockEnv } from '../packages/wasm-os/src/env.ts'
import { NODE_IMAGE_REQUIRED, nodeImageIndex, nodeImagePackages } from '../packages/wasm-os/src/node-image.ts'
import { preinstalledNode } from '../packages/wasm-os/src/os.ts'
import { buildNodeImage, firstNodeDifference } from '../scripts/build-node-image.ts'
import { nodeJobs, shellJobs } from '../scripts/build-job-programs.ts'
import { ownedTempDir } from '../scripts/owned-temp-dir.ts'

/** A build folder as packages/nodejs/build.sh leaves it, with small files. */
function built() {
  const from = ownedTempDir('node-image-')
  const put = (path: string, text: string) => { mkdirSync(dirname(join(from, path)), { recursive: true }); writeFileSync(join(from, path), text) }
  put('build/edge', 'the program')
  for (const path of NODE_IMAGE_REQUIRED) if (path.startsWith('lib/')) put(`data/${path.slice(4)}`, path)
  put('data/include/node/node_version.h', '#define NODE_MAJOR_VERSION 24\n#define NODE_MINOR_VERSION 13\n#define NODE_PATCH_VERSION 2\n')
  put('data/npm/package.json', '{"version":"11.21.3"}')
  put('data/icu/icudt78l/root.res', 'root')
  put('data/library.js', 'left over: not a part of the package')
  return { from, put }
}

test('the package is what the build made, as node, npm and npx', async () => {
  const { from } = built(), { index, files } = buildNodeImage(from)
  assert.equal(index.node, '24.13.2')
  assert.equal(index.npm, '11.21.3')
  assert.equal(Object.hasOwn(index.files, 'lib/library.js'), false)
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const packages = await nodeImagePackages(cas, { index, readFile: path => files.get(path.slice('node/'.length)) as Uint8Array })
  assert.deepEqual(Object.keys(packages), ['node', 'npm', 'npx'])
  assert.equal(new Set(Object.values(packages)).size, 1)
  const again = await nodeImagePackages(cas, { index, readFile: path => files.get(path.slice('node/'.length)) as Uint8Array })
  assert.deepEqual(again, packages)
  await assert.rejects(nodeImagePackages(cas, { index, readFile: () => undefined as unknown as Uint8Array }), /NODE_IMAGE_FILE_MISSING:lib\//u)
})

test('a build that lacks a part, or names the machine that made it, is not packed', () => {
  const { from, put } = built(), { index } = buildNodeImage(from)
  const { 'lib/npm/npmrc': _, ...files } = index.files
  assert.throws(() => nodeImageIndex({ ...index, files }), /NODE_IMAGE_FILE_MISSING:lib\/npm\/npmrc/u)
  assert.throws(() => nodeImageIndex({ ...index, format: 'other' }), /NODE_IMAGE_INDEX_INVALID/u)
  assert.equal(firstNodeDifference({ ...index, files }, index), `lib/npm/npmrc committed=absent rebuilt=${index.files['lib/npm/npmrc']}`)
  put('build/edge', `assertion failed at ${from}/edgejs/src/edge_main.cc`)
  assert.throws(() => buildNodeImage(from), /NODE_IMAGE_BUILD_PATH/u)
})

test('npm and npx are jobs of Node.js under their own names, as bash is of the shell', () => {
  const jobs = nodeJobs('jobs/node.continuation.wasm', 'ab')
  assert.deepEqual([jobs.node.argv, jobs.npm.argv, jobs.npx.argv], [['node'], ['npm'], ['npx']])
  assert.deepEqual([jobs.npm.aliasOf, jobs.npx.aliasOf], ['node', 'node'])
  const shell = shellJobs('jobs/sh.continuation.wasm', 'cd')
  assert.deepEqual([shell.sh.argv, shell.bash.argv, shell.bash.aliasOf], [['sh'], ['bash'], 'sh'])
})

test("an environment's node, npm and npx are the image's, and no other name is", { timeout: 120_000 }, async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const { index, packages } = await preinstalledNode(cas)
  const lock = await lockEnv({ format: 'chronolog-env/v1', packages: { node: 'image:node', npx: 'image:node' } }, { cas })
  assert.deepEqual(lock.packages, {
    node: { ref: packages.node, source: 'image:node', version: index.node }, npx: { ref: packages.npx, source: 'image:node', version: index.npm },
  })
  assert.equal(ENV_PRESETS.coding.packages.npm, 'image:node')
  await assert.rejects(lockEnv({ format: 'chronolog-env/v1', packages: { js: 'image:node' } }, { cas }), /ENV_IMAGE_SPEC_INVALID:image:node/u)
})
