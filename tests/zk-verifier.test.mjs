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

  const down = zkVerifierLoader({ url: '/zk/v.wasm', sha256: sha(pinned), fetch: /** @type {any} a partial fetch */ (async () => ({ ok: false, status: 404 })) })
  await assert.rejects(down(), /ZK_VERIFIER_UNAVAILABLE:404/)
  assert.throws(() => zkVerifierLoader(/** @type {any} missing on purpose */ ({ url: '/zk/v.wasm' })), /ZK_VERIFIER_SHA256_REQUIRED/)
})

test('the Node session options give a loader, not the verifier read at open', async () => {
  const { zkDeriveOptions, loadZkVerifier, ZK_VERIFIER_SHA256 } = await import('../packages/wasm-os/src/zk.mjs')
  const { processProofs } = zkDeriveOptions({ trustedJetImages: ['a'] })
  assert.ok(/** @type {any} */ (processProofs).verifierWasm === undefined, 'no bytes at open') // the option the loader replaced
  assert.equal(processProofs.loadVerifier, loadZkVerifier)
  assert.deepEqual([...present(processProofs.trustedJetImages)], ['a'])
  const bytes = await processProofs.loadVerifier()
  assert.equal(sha(bytes), ZK_VERIFIER_SHA256, 'the loader answers the pinned verifier')
  assert.equal(await processProofs.loadVerifier(), bytes, 'read once')
})
