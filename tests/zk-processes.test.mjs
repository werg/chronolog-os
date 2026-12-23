// SPDX-License-Identifier: MIT
// Zero-knowledge process proofs (docs/ZK_PROCESSES.md). The fixture bundles hold receipts proved by
// Chronolog's prover: `pipeline` on the reference image (drive read, pipe, /pkg child, waitpid,
// drive write) and `notes` on a jet (drive read and write). Chronolog takes no process
// proof until a new guest is pinned, so a sound one is refused too, on the host and in a process.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runCli } from '../packages/wasm-os/src/cli.mjs'
import {
  verifyProcessProof, verifyProcessProofInProcess, ZK_PROOF_FORMAT,
} from '../packages/wasm-os/src/zk.mjs'

const fixture = name => readFileSync(new URL(`fixtures/zk/${name}`, import.meta.url), 'utf8')
const reference = JSON.parse(fixture('pipeline.reference.bundle.json'))
const jet = JSON.parse(fixture('notes.jet.bundle.json'))
const JET_IMAGE = '0e3eb838a600efced447f41119e20a00d161cdd64dc2f33d8984e8c0318fbd6a'
/** A copy of a bundle with one blob's bytes changed (and re-keyed, so only the content is wrong). */
function withBlob(bundle, ref, edit) {
  const bytes = Buffer.from(bundle.blobs[ref], 'base64')
  return { ...bundle, blobs: { ...bundle.blobs, [ref]: Buffer.from(edit(bytes)).toString('base64') } }
}

test('a sound proof is refused: process proofs are off', async () => {
  assert.equal(reference.certificate.format, ZK_PROOF_FORMAT)
  await assert.rejects(verifyProcessProof(reference), /ZK_PROOF_INVALID: WASI_PROCESS_PROOFS_OFF/u)
  // So is one on a jet the caller trusts
  assert.equal(jet.certificate.proof.image, JET_IMAGE)
  await assert.rejects(verifyProcessProof(jet, { trustedJetImage: JET_IMAGE }), /ZK_PROOF_INVALID: WASI_PROCESS_PROOFS_OFF/u)
})

test('a bundle with a changed output, read set or journal is refused for that', async () => {
  const { outputRef, readsRef, proof: { journalRef } } = reference.certificate
  // Re-keyed blobs: the certificate still names the old references.
  await assert.rejects(verifyProcessProof(withBlob(reference, outputRef, b => Buffer.from(b.toString().replace('ALPHA', 'OMEGA')))), /ZK_PROOF_BLOB_MISMATCH/u)
  await assert.rejects(verifyProcessProof(withBlob(reference, readsRef, b => Buffer.from(b.toString().replace('a.txt', 'b.txt')))), /ZK_PROOF_BLOB_MISMATCH/u)
  await assert.rejects(verifyProcessProof(withBlob(reference, journalRef, b => Buffer.from(b.toString().replace('"exitCode":0', '"exitCode":1')))), /ZK_PROOF_BLOB_MISMATCH/u)
})

test('a jet proof without its image trusted is refused for that', async () => {
  assert.equal(jet.certificate.proof.engine, 'jet')
  await assert.rejects(verifyProcessProof(jet), /WASI_PROCESS_JET_UNTRUSTED/u)
  await assert.rejects(verifyProcessProof(jet, { trustedJetImage: '00'.repeat(32) }), /WASI_PROCESS_JET_UNTRUSTED/u)
})

test('the zk command says of a sound receipt that it does not verify', async () => {
  await assert.rejects(verifyProcessProofInProcess(reference), /ZK_PROOF_INVALID: zk: receipt does not verify/u)
  await assert.rejects(verifyProcessProofInProcess(jet, { trustedJetImage: JET_IMAGE }), /ZK_PROOF_INVALID: zk: receipt does not verify/u)
})

test('chronolog zk verify says that process proofs are off', async () => {
  await assert.rejects(runCli(['zk', 'verify', new URL('fixtures/zk/pipeline.reference.bundle.json', import.meta.url).pathname]), /WASI_PROCESS_PROOFS_OFF/u)
  await assert.rejects(runCli(['zk', 'verify', new URL('fixtures/zk/notes.jet.bundle.json', import.meta.url).pathname]), /JET_UNTRUSTED/u)
})
