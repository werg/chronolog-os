// SPDX-License-Identifier: MIT
// Zero-knowledge process proofs (docs/ZK_PROCESSES.md). The fixture bundles hold receipts proved by
// Chronolog's prover: `pipeline` on the reference image (drive read, pipe, /pkg child, waitpid,
// drive write) and `notes` on a jet (drive read and write); these tests only verify.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { runCli } from '../packages/wasm-os/src/cli.mjs'
import {
  verifyProcessProof, verifyProcessProofInProcess, ZK_PROOF_FORMAT,
} from '../packages/wasm-os/src/zk.mjs'
import { present } from './present.mjs'

/** A store typed `any`: each vendored package declares its own copy of the class. */
const newCas = () => /** @type {any} */ (new ContentAddressedStore({ store: new MemoryBytesStore() }))
const fixture = name => readFileSync(new URL(`fixtures/zk/${name}`, import.meta.url), 'utf8')
const reference = JSON.parse(fixture('pipeline.reference.bundle.json'))
const jet = JSON.parse(fixture('notes.jet.bundle.json'))
const JET_IMAGE = '0e3eb838a600efced447f41119e20a00d161cdd64dc2f33d8984e8c0318fbd6a'
/** A copy of a bundle with one blob's bytes changed (and re-keyed, so only the content is wrong). */
function withBlob(bundle, ref, edit) {
  const bytes = Buffer.from(bundle.blobs[ref], 'base64')
  return { ...bundle, blobs: { ...bundle.blobs, [ref]: Buffer.from(edit(bytes)).toString('base64') } }
}

test('a reference proof of a drive and pipeline run verifies and stands in for re-running it', async () => {
  assert.equal(reference.certificate.format, ZK_PROOF_FORMAT)
  const { statement, output, reads } = await verifyProcessProof(reference, { expect: { stdout: 'ALPHA\nBETA GAMMA\nchild status 0\n' } })
  assert.equal(statement.io, 'posix/v1')
  assert.equal(statement.outcome, 'exit')
  assert.deepEqual(/** @type {{ commands: { arguments: { path: string } }[] }} */ (output).commands.map(c => c.arguments.path), ['/notes/log.txt'])
  assert.ok(Object.keys(present(reads).entries).includes('/notes/a.txt'))
  await assert.rejects(verifyProcessProof(reference, { expect: { stdout: 'other' } }), /ZK_PROOF_OUTPUT_MISMATCH/u)
  await assert.rejects(verifyProcessProof(reference, { expect: { module: 'cas:sha256-' + '0'.repeat(64) } }), /ZK_PROOF_MODULE_MISMATCH/u,
    'a proof of another program does not stand in')
})

test('a changed output, journal or receipt is refused', async () => {
  const { outputRef, proof: { receiptRef } } = reference.certificate
  // Re-keyed blobs: the certificate still names the old references.
  await assert.rejects(verifyProcessProof(withBlob(reference, outputRef, b => Buffer.from(b.toString().replace('ALPHA', 'OMEGA')))), /ZK_PROOF_BLOB_MISMATCH/u)
  // A consistent bundle around a changed receipt: the verifier itself refuses it.
  const receipt = Buffer.from(reference.blobs[receiptRef], 'base64')
  receipt[receipt.length - 9] ^= 1
  const ref = casRef((await putBlobDag(newCas(), new Uint8Array(receipt), 'public')).hash)
  const blobs = { ...reference.blobs, [ref]: receipt.toString('base64') }
  delete blobs[receiptRef]
  const flipped = { certificate: { ...reference.certificate, proof: { ...reference.certificate.proof, receiptRef: ref } }, blobs }
  await assert.rejects(verifyProcessProof(flipped), /ZK_PROOF_INVALID: WASI_PROCESS_PROOF_INVALID/u)
})

test('a jet proof verifies only for a trusted jet image', async () => {
  assert.equal(jet.certificate.proof.engine, 'jet')
  assert.equal(jet.certificate.proof.image, JET_IMAGE)
  await assert.rejects(verifyProcessProof(jet), /WASI_PROCESS_JET_UNTRUSTED/u)
  await assert.rejects(verifyProcessProof(jet, { trustedJetImage: '00'.repeat(32) }), /WASI_PROCESS_JET_UNTRUSTED/u)
  const { statement, output } = await verifyProcessProof(jet, { trustedJetImage: JET_IMAGE })
  assert.equal(statement.outcome, 'exit')
  assert.equal(/** @type {{ stdout: string }} */ (output).stdout, 'ALPHA\nBETA GAMMA\nnotes: 017 bytes\n')
})

test('the zk command verifies inside a process within the default fuel through chronolog_proc.zk_verify', async () => {
  const { statement } = await verifyProcessProofInProcess(reference)
  assert.equal(statement.format, 'chronolog-wasi-process-run/v2')
  const jetRun = await verifyProcessProofInProcess(jet, { trustedJetImage: JET_IMAGE })
  assert.equal(jetRun.statement.module, jet.certificate.executables[0].module)
  await assert.rejects(verifyProcessProofInProcess(jet), /--jet-image/u)
  // About 70 M: it also fits a fifth of the default budget.
  await verifyProcessProofInProcess(reference, { maxFuel: 100_000_000 })
})

test('chronolog zk verify checks a bundle file', async () => {
  const statement = await runCli(['zk', 'verify', new URL('fixtures/zk/pipeline.reference.bundle.json', import.meta.url).pathname])
  assert.equal(/** @type {{ outcome: string }} */ (statement).outcome, 'exit')
  await assert.rejects(runCli(['zk', 'verify', new URL('fixtures/zk/notes.jet.bundle.json', import.meta.url).pathname]), /JET_UNTRUSTED/u)
})
