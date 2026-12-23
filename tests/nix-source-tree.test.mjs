// SPDX-License-Identifier: MIT
// A source tree packed for the sandbox's nix (packages/nix-eval/source-tree.mjs): its hash is the
// one Nix gives the tree, whichever files are stored together, and what Nix cannot hold is refused.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { packSourceTree } from '../packages/nix-eval/source-tree.mjs'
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
  assert.deepEqual(Object.keys(cold.files).sort(), ['data/0', 'lib/index', 'lib/narhashes', 'source.json'])
  const hot = packSourceTree(root, { hot: ['default.nix'] })
  assert.equal(hot.narHash, narHash)
  assert.deepEqual(Object.keys(hot.files).sort(), ['data/1', 'lib/data/0', 'lib/index', 'lib/narhashes', 'source.json'],
    'the hot file is in the part a run loads at once, and only it')
})

test('a tree with a socket is refused, as Nix refuses it', async t => {
  const root = fixture(tempDir(t, 'nix-source-tree-'))
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(join(root, 's'), () => resolve(null)) })
  t.after(() => server.close())
  assert.throws(() => packSourceTree(root), /NIX_SOURCE_FILE_TYPE:s/u)
})
