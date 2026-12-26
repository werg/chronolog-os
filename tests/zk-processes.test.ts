// SPDX-License-Identifier: MIT
// Zero-knowledge process proofs (docs/ZK_PROCESSES.md). The fixture bundles hold receipts proved by
// Chronolog's provers: `base64` (from the preinstalled image) on the pinned SP1 reference guest,
// which is accepted, `notes.jet` on a jet of a Chronolog test program (not of this image), accepted
// when its image is trusted, and `pipeline` on an earlier guest, which is refused.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chmod, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import {
  verifyProcessProof, verifyProcessProofInProcess, ZK_PROOF_FORMAT,
} from '../packages/wasm-os/src/zk.ts'
import { ownedTempDir } from './temp-dir.ts'

const fixture = (name: string) => readFileSync(new URL(`fixtures/zk/${name}`, import.meta.url), 'utf8')
const path = (name: string) => new URL(`fixtures/zk/${name}`, import.meta.url).pathname
const proof = JSON.parse(fixture('base64.reference.bundle.json'))
const earlier = JSON.parse(fixture('pipeline.reference.bundle.json'))
const jet = JSON.parse(fixture('notes.jet.bundle.json'))
const JET_IMAGE = '12bf71e8eee40e847b9ee8a2c1b04670b6eb3e3d0c771e05bbea87fe2981f6da'
/** The program the bundle is about, and what it printed for "proved in the full image". */
const MODULE = proof.certificate.executables[0].module
const STDOUT = 'cHJvdmVkIGluIHRoZSBmdWxsIGltYWdl\n'
/** A copy of a bundle with one blob's bytes changed (and re-keyed, so only the content is wrong). */
function withBlob(bundle: typeof proof, ref: string, edit: (bytes: Buffer) => Uint8Array) {
  const bytes = Buffer.from(bundle.blobs[ref], 'base64')
  return { ...bundle, blobs: { ...bundle.blobs, [ref]: Buffer.from(edit(bytes)).toString('base64') } }
}

test('a sound proof is accepted: by the host, by the zk command in a process and by chronolog zk verify', async () => {
  assert.equal(proof.certificate.format, ZK_PROOF_FORMAT)
  const verdict = await verifyProcessProof(proof, { expect: { module: MODULE, stdout: STDOUT } })
  assert.equal(verdict.statement.module, MODULE)
  assert.equal((verdict.output as { stdout?: unknown }).stdout, STDOUT)
  assert.deepEqual((await verifyProcessProofInProcess(proof)).statement, verdict.statement)
  assert.deepEqual(await runCli(['zk', 'verify', path('base64.reference.bundle.json')]), verdict.statement)
})

test('nearest refusals: a changed output, read set or journal, another module or stdout, a jet nobody trusts', async () => {
  const { outputRef, readsRef, proof: { journalRef } } = proof.certificate
  // Re-keyed blobs: the certificate still names the old references.
  for (const ref of [outputRef, readsRef, journalRef]) {
    await assert.rejects(verifyProcessProof(withBlob(proof, ref, b => Buffer.concat([b, Buffer.from(' ')]))), /ZK_PROOF_BLOB_MISMATCH/u)
  }
  await assert.rejects(verifyProcessProof(proof, { expect: { module: 'cas:sha256-' + '0'.repeat(64) } }), /ZK_PROOF_MODULE_MISMATCH/u)
  await assert.rejects(verifyProcessProof(proof, { expect: { stdout: 'other\n' } }), /ZK_PROOF_OUTPUT_MISMATCH/u)
  const jet = { ...proof, certificate: { ...proof.certificate, proof: { ...proof.certificate.proof, engine: 'aot' } } }
  await assert.rejects(verifyProcessProof(jet), /WASI_PROCESS_JET_UNTRUSTED/u)
})

test('a jet proof is accepted when its image is trusted and refused when it is not', async () => {
  assert.equal(jet.certificate.proof.engine, 'jet')
  assert.equal(jet.certificate.proof.image, JET_IMAGE)
  const { statement } = await verifyProcessProof(jet, { trustedJetImage: JET_IMAGE })
  assert.equal(statement.module, jet.certificate.proof.jet.modules[0])
  assert.deepEqual((await verifyProcessProofInProcess(jet, { trustedJetImage: JET_IMAGE })).statement, statement)
  assert.deepEqual(await runCli(['zk', 'verify', path('notes.jet.bundle.json'), '--jet-image', JET_IMAGE]), statement)
  await assert.rejects(verifyProcessProof(jet), /WASI_PROCESS_JET_UNTRUSTED/u)
  await assert.rejects(verifyProcessProof(jet, { trustedJetImage: '00'.repeat(32) }), /WASI_PROCESS_JET_UNTRUSTED/u)
  await assert.rejects(verifyProcessProofInProcess(jet), /ZK_PROOF_INVALID/u)
})

test('a proof by an earlier guest is refused', async () => {
  await assert.rejects(verifyProcessProof(earlier), /ZK_PROOF_INVALID: WASI_PROCESS_PROOF_FORMAT/u)
  await assert.rejects(verifyProcessProofInProcess(earlier), /ZK_PROOF_INVALID: zk: receipt does not verify/u)
  await assert.rejects(runCli(['zk', 'verify', path('pipeline.reference.bundle.json')]), /WASI_PROCESS_PROOF_FORMAT/u)
})

test('chronolog zk prove forwards --po2 to the prover when set and omits it otherwise', async t => {
  const dir = ownedTempDir('chronolog-zk-cli-')
  t.after(() => rm(dir, { force: true, recursive: true }))
  const argvLog = join(dir, 'argv.json')
  const fakeProver = join(dir, 'fake-prover.mjs')
  await writeFile(fakeProver, [
    '#!/usr/bin/env node',
    'import { writeFileSync } from "node:fs"',
    `writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)))`,
    'process.exit(42)',
    '',
  ].join('\n'))
  await chmod(fakeProver, 0o755)
  const wasm = path('base64.wasm')
  const work = join(dir, 'work')
  await assert.rejects(runCli(['zk', 'prove', '--prover', fakeProver, '--work', work, '--po2', '18', '--', wasm]))
  const withPo2 = JSON.parse(await readFile(argvLog, 'utf8'))
  const idx = withPo2.indexOf('--po2')
  assert.notEqual(idx, -1, `expected --po2 in prover argv: ${JSON.stringify(withPo2)}`)
  assert.equal(withPo2[idx + 1], '18')

  await assert.rejects(runCli(['zk', 'prove', '--prover', fakeProver, '--work', work, '--', wasm]))
  const withoutPo2 = JSON.parse(await readFile(argvLog, 'utf8'))
  assert.equal(withoutPo2.includes('--po2'), false, `unexpected --po2 in prover argv: ${JSON.stringify(withoutPo2)}`)
})
