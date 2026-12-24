// SPDX-License-Identifier: MIT
// A real proof of a program of the OS image, by Chronolog's pinned reference guest. It must be about the
// image's program as it is now, and say what running it says.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { runWasiProcessForProof, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE } from '@chronolog/materializer'
import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { PREINSTALLED_DIR, requireImageFiles } from '../packages/wasm-os/src/os.mjs'
import { verifyProcessProof } from '../packages/wasm-os/src/zk.mjs'

test('a run of the image\'s base64 is proved, with the statement of running it', async () => {
  /** @type {any} each vendored package declares its own ContentAddressedStore class */
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  requireImageFiles()
  const bytes = new Uint8Array(readFileSync(join(PREINSTALLED_DIR, 'artifacts/basez/bin/basez'))) // the program of `base64`
  const program = casRef((await putBlobDag(cas, bytes, 'public')).hash)
  const run = await runWasiProcessForProof({
    cas, partition: 'public', context: {},
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxFuel: 100_000_000, maxMemoryBytes: 16 * 1024 * 1024 },
    inputs: { args: ['base64'], stdin: 'proved in the full image', cwd: '/mnt', timeMs: 0, intentId: '0'.repeat(64) },
  })
  const bundle = JSON.parse(readFileSync(new URL('fixtures/zk/base64.reference.bundle.json', import.meta.url), 'utf8'))
  const { statement } = await verifyProcessProof(bundle, { expect: { module: program, stdout: 'cHJvdmVkIGluIHRoZSBmdWxsIGltYWdl\n' } })
  assert.deepEqual(statement, run.statement)
  await assert.rejects(verifyProcessProof(bundle, { expect: { module: casRef('0'.repeat(64)) } }), /ZK_PROOF_MODULE_MISMATCH/u)
  // With one byte of the receipt changed it is no proof
  const { receiptRef } = bundle.certificate.proof, receipt = Buffer.from(bundle.blobs[receiptRef], 'base64')
  receipt[receipt.length - 9] ^= 1
  const { hash } = await putBlobDag(cas, new Uint8Array(receipt), 'public'), { [receiptRef]: _, ...blobs } = bundle.blobs
  const changed = { certificate: { ...bundle.certificate, proof: { ...bundle.certificate.proof, receiptRef: casRef(hash) } }, blobs: { ...blobs, [casRef(hash)]: receipt.toString('base64') } }
  await assert.rejects(verifyProcessProof(changed), /ZK_PROOF_INVALID: WASI_PROCESS_PROOF_INVALID/u)
})
