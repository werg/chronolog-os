// SPDX-License-Identifier: MIT
// Zero-knowledge process proofs (docs/ZK_PROCESSES.md). The fixture bundles hold receipts proved by
// Chronolog's prover: `pipeline` on the reference image (drive read, pipe, /pkg child, waitpid,
// drive write), `notes` on a jet (drive read and write), and `filter --count` on a jet by
// `chronolog zk prove --jet` here from fixtures/zk/filter-count.stdin.txt. Chronolog takes no process
// proof until a new guest is pinned, so a sound one is refused too, on the host and in a process.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { executeWasiProcV3, runWasiProcessForProof, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE } from '@chronolog/materializer'
import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { runCli } from '../packages/wasm-os/src/cli.mjs'
import { STARTER_PACKAGES, readStarterPackageBytes } from '../packages/wasm-os/src/packages.mjs'
import {
  verifyProcessProof, verifyProcessProofInProcess, ZK_PROOF_FORMAT, ZK_VERIFIER_SHA256, ZK_VERIFY_FUEL, ZK_WASM_SHA256, zkVerifierWasm,
} from '../packages/wasm-os/src/zk.mjs'
import { present } from './present.mjs'

/** A store typed `any`: each vendored package declares its own copy of the class. */
const newCas = () => /** @type {any} */ (new ContentAddressedStore({ store: new MemoryBytesStore() }))
const fixture = name => readFileSync(new URL(`fixtures/zk/${name}`, import.meta.url), 'utf8')
const reference = JSON.parse(fixture('pipeline.reference.bundle.json'))
const jet = JSON.parse(fixture('notes.jet.bundle.json'))
const filter = JSON.parse(fixture('filter-count.jet.bundle.json'))
// Blob DAG root of packages/wasm-apps/artifacts/chronolog-filter.wasm.
const FILTER_REF = 'cas:sha256-2bd6bf1b45bf5e92e79893379f9a46e6b020c1f4b38636fdee72049c4c2954f3'
const JET_IMAGE = '0e3eb838a600efced447f41119e20a00d161cdd64dc2f33d8984e8c0318fbd6a'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
/** A copy of a bundle with one blob's bytes changed (and re-keyed, so only the content is wrong). */
function withBlob(bundle, ref, edit) {
  const bytes = Buffer.from(bundle.blobs[ref], 'base64')
  return { ...bundle, blobs: { ...bundle.blobs, [ref]: Buffer.from(edit(bytes)).toString('base64') } }
}

test('the zk command and the verifier are the builds the vendored Chronolog pins', () => {
  assert.equal(sha256(readStarterPackageBytes('zk')), ZK_WASM_SHA256)
  assert.equal(sha256(zkVerifierWasm()), ZK_VERIFIER_SHA256)
})

test('zk is a starter package and refuses to prove inside the sandbox with a clear message', async () => {
  assert.equal(STARTER_PACKAGES.zk.name, 'zk')
  const cas = newCas()
  const program = casRef((await putBlobDag(cas, present(readStarterPackageBytes('zk')), 'public')).hash)
  const { output: recorded } = await executeWasiProcV3({
    cas, partition: 'public', context: {}, inputs: { args: ['zk', 'prove', '--', 'filter', '--count'] },
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxFuel: 10_000_000, maxMemoryBytes: 64 * 1024 * 1024 },
  })
  const output = /** @type {import('./helpers.mjs').WasiRunOutput} */ (recorded)
  assert.ok(output.stderr)
  assert.equal(output.exitCode, 69)
  assert.match(output.stderr, /never in a reducer, the shell or a browser/u)
  assert.match(output.stderr, /chronolog zk prove/u)
})

test('a sound proof is refused: process proofs are off', async () => {
  assert.equal(reference.certificate.format, ZK_PROOF_FORMAT)
  await assert.rejects(verifyProcessProof(reference), /ZK_PROOF_INVALID: WASI_PROCESS_PROOFS_OFF/u)
  // So is one on a jet the caller trusts, and one made here
  assert.equal(jet.certificate.proof.image, JET_IMAGE)
  await assert.rejects(verifyProcessProof(jet, { trustedJetImage: JET_IMAGE }), /ZK_PROOF_INVALID: WASI_PROCESS_PROOFS_OFF/u)
  assert.deepEqual(filter.certificate.executables.map(e => e.module), [FILTER_REF])
  await assert.rejects(verifyProcessProof(filter, { trustedJetImage: filter.certificate.proof.image }), /ZK_PROOF_INVALID: WASI_PROCESS_PROOFS_OFF/u)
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

test('the filter proof was made from the committed stdin, so it can be proved again', async () => {
  // `chronolog zk prove --jet --stdin tests/fixtures/zk/filter-count.stdin.txt -- filter --count`
  const journal = Buffer.from(filter.blobs[filter.certificate.proof.journalRef], 'base64').toString('utf8')
  const run = async stdin => {
    const cas = newCas()
    const program = casRef((await putBlobDag(cas, present(readStarterPackageBytes('filter')), 'public')).hash)
    return runWasiProcessForProof({
      cas, partition: 'public', context: {},
      descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxFuel: 1_000_000_000, maxMemoryBytes: 16 * 1024 * 1024 },
      inputs: { args: ['filter', '--count'], env: {}, cwd: '/mnt', stdinBase64: stdin.toString('base64'), timeMs: 0, intentId: '0'.repeat(64) },
    })
  }
  const stdin = readFileSync(new URL('fixtures/zk/filter-count.stdin.txt', import.meta.url))
  assert.equal((await run(stdin)).journal, journal)
  // Another stdin with the same counts is another statement.
  const other = await run(Buffer.from(stdin.toString('utf8').replace('alpha', 'omega')))
  assert.equal(/** @type {import('./helpers.mjs').WasiRunOutput} */ (other.output).stdout, '{"bytes":36,"lines":3,"words":6}\n')
  assert.notEqual(JSON.parse(other.journal).input, JSON.parse(journal).input)
})

test('the zk command says of a sound receipt that it does not verify', async () => {
  assert.equal(ZK_VERIFY_FUEL, 500_000_000)
  await assert.rejects(verifyProcessProofInProcess(reference), /ZK_PROOF_INVALID: zk: receipt does not verify/u)
  await assert.rejects(verifyProcessProofInProcess(jet, { trustedJetImage: JET_IMAGE }), /ZK_PROOF_INVALID: zk: receipt does not verify/u)
  await assert.rejects(verifyProcessProofInProcess(jet), /--jet-image/u)
  // About 70 M: it also fits a fifth of the default budget.
  await assert.rejects(verifyProcessProofInProcess(reference, { maxFuel: 100_000_000 }), /zk: receipt does not verify/u)
})

test('chronolog zk verify says that process proofs are off', async () => {
  await assert.rejects(runCli(['zk', 'verify', new URL('fixtures/zk/pipeline.reference.bundle.json', import.meta.url).pathname]), /WASI_PROCESS_PROOFS_OFF/u)
  await assert.rejects(runCli(['zk', 'verify', new URL('fixtures/zk/notes.jet.bundle.json', import.meta.url).pathname]), /JET_UNTRUSTED/u)
})

test('host proving needs the native prover and says how to get it', async () => {
  const saved = process.env.CHRONOLOG_WASI_PROVER
  delete process.env.CHRONOLOG_WASI_PROVER
  try {
    await assert.rejects(runCli(['zk', 'prove', '--work', '/nonexistent-zk', '--', 'filter', '--count']), /ZK_PROVER_MISSING/u)
  } finally {
    if (saved !== undefined) process.env.CHRONOLOG_WASI_PROVER = saved
  }
})
