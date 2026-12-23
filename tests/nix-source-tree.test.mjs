// SPDX-License-Identifier: MIT
// A source tree packed for the sandbox's nix (packages/nix-eval/source-tree.mjs): its hash is the
// one Nix gives the tree, whichever files are stored together, and what Nix cannot hold is refused.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { casRef, computeBlobDagHash, ContentAddressedStore, decodePackageNode, MemoryBytesStore, parseCasRef, readBlobDag } from '@chronolog/peer-session/kernel'
import { putSourceTree } from '../packages/nix-eval/index.mjs'
import { PART_BYTES, packSourceTree, SOURCE_FORMAT } from '../packages/nix-eval/source-tree.mjs'
import { present } from './present.mjs'
import { tempDir } from './temp-dir.mjs'

/** @param {string} dir */
function fixture(dir) {
  const root = join(dir, 'tree')
  mkdirSync(join(root, 'lib/empty'), { recursive: true })
  writeFileSync(join(root, 'default.nix'), '{ answer = 42; }\n')
  writeFileSync(join(root, 'lib/run.sh'), '#!/bin/sh\necho hi\n')
  chmodSync(join(root, 'lib/run.sh'), 0o755)
  symlinkSync('../default.nix', join(root, 'lib/link'))
  return root
}

test('a packed tree has the hash Nix gives the tree', t => {
  const root = fixture(tempDir(t, 'nix-source-tree-'))
  // `nix hash path` (2.22) of the same tree
  const narHash = 'sha256-Pj2ayprpfrMNaaG8bOHO6UVBGO29dc2gmNrHXvcZK4k='
  const cold = packSourceTree(root)
  assert.equal(cold.narHash, narHash)
  assert.deepEqual(Object.keys(cold.files).sort(), ['data/0/p0', 'data/1/p0', 'lib/index', 'lib/narhashes', 'source.json'])
  const hot = packSourceTree(root, { hot: ['default.nix'] })
  assert.equal(hot.narHash, narHash)
  assert.deepEqual(Object.keys(hot.files).sort(), ['data/1/p0', 'lib/data', 'lib/index', 'lib/narhashes', 'source.json'],
    'the hot file is in the part a run loads at once, and only it')
})

test('a tree with a socket is refused, as Nix refuses it', async t => {
  const root = fixture(tempDir(t, 'nix-source-tree-'))
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(join(root, 's'), () => resolve(null)) })
  t.after(() => server.close())
  assert.throws(() => packSourceTree(root), /NIX_SOURCE_FILE_TYPE:s/u)
})

test('a stored tree has its parts joined to larger files, which are the parts one after another', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const part = (/** @type {number} */ i) => new Uint8Array(PART_BYTES).fill(i + 1)
  const files = { 'source.json': new TextEncoder().encode(JSON.stringify({ format: SOURCE_FORMAT })), 'lib/index': part(9),
    'data/0/p0': part(0), 'data/0/p1': part(1), 'data/0/p2': part(2), 'data/1/p0': part(3) }
  const read = async (/** @type {string} */ ref) => present(await readBlobDag(cas, parseCasRef(ref), 'public'))
  const pkg = decodePackageNode(present(await cas.get(parseCasRef(await putSourceTree(cas, 'tree', files)), 'public')).bytes)
  assert.deepEqual(Object.keys(pkg.files).sort(), ['data/0/1.0', 'data/0/1.1', 'data/0/2.0', 'data/0/p0', 'data/0/p1', 'data/0/p2', 'data/1/p0', 'source.json'])
  const joined = Buffer.concat([part(0), part(1), part(2)])
  assert.ok(joined.equals(await read(pkg.files['data/0/2.0'])))
  assert.equal(pkg.files['data/0/2.0'], casRef(computeBlobDagHash(joined)), 'and as they would be stored whole')
  assert.ok(pkg.tool?.libRoot, 'a run loads the library at once')
  await assert.rejects(putSourceTree(cas, 'tree', { ...files, 'data/0/p1': part(1).subarray(1) }), /NIX_SOURCE_PART_INVALID/u)
})
