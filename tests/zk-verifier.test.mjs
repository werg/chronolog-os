// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { zkVerifierLoader } from '../packages/wasm-os/src/zk-verifier.mjs'
import { present } from './present.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')

test('a page loads the process-proof verifier only when a derivation first asks, once, and only the pinned bytes', async () => {
  const pinned = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
  const fetched = []
  let body = pinned
  const fetch = async url => {
    fetched.push(String(url))
    return { ok: true, status: 200, arrayBuffer: async () => body.slice().buffer }
  }
  const load = zkVerifierLoader({ url: '/zk/sequence-verifier.wasm', sha256: sha(pinned), fetch: /** @type {any} a partial fetch */ (fetch) })
  assert.deepEqual(fetched, [], 'nothing is downloaded when the session opens')
  assert.deepEqual([...await load()], [...pinned])
  assert.deepEqual([...await load()], [...pinned])
  assert.deepEqual(fetched, ['/zk/sequence-verifier.wasm'], 'the verifier is downloaded once')

  body = new Uint8Array([1, 2, 3])
  const other = zkVerifierLoader({ url: '/zk/sequence-verifier.wasm', sha256: sha(pinned), fetch: /** @type {any} a partial fetch */ (fetch) })
  await assert.rejects(other(), /ZK_VERIFIER_MISMATCH/, 'other bytes are refused')
  body = pinned
  assert.deepEqual([...await other()], [...pinned], 'a failed load is not kept')

})
