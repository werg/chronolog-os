// SPDX-License-Identifier: MIT
// Zero-knowledge process proofs (docs/ZK_PROCESSES.md). The fixture bundles hold receipts proved by
// Chronolog's prover: `pipeline` on the reference image (drive read, pipe, /pkg child, waitpid,
// drive write), `notes` on a jet (drive read and write), and `filter --count` on a jet by
// `chronolog zk prove --jet` here from fixtures/zk/filter-count.stdin.txt; these tests only verify.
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

test('a reference proof of a drive and pipeline run verifies and stands in for re-running it', async () => {
  assert.equal(reference.certificate.format, ZK_PROOF_FORMAT)
  const { statement, output, reads } = await verifyProcessProof(reference, { expect: { stdout: 'ALPHA\nBETA GAMMA\nchild status 0\n' } })
  assert.equal(statement.io, 'posix/v1')
  assert.equal(statement.outcome, 'exit')
  assert.deepEqual(/** @type {{ commands: { arguments: { path: string } }[] }} */ (output).commands.map(c => c.arguments.path), ['/notes/log.txt'])
  assert.ok(Object.keys(present(reads).entries).includes('/notes/a.txt'))
  await assert.rejects(verifyProcessProof(reference, { expect: { stdout: 'other' } }), /ZK_PROOF_OUTPUT_MISMATCH/u)
})

test('a changed output, journal or receipt is refused', async () => {
  const { outputRef, readsRef, proof: { journalRef, receiptRef } } = reference.certificate
  // Re-keyed blobs: the certificate still names the old references.
  await assert.rejects(verifyProcessProof(withBlob(reference, outputRef, b => Buffer.from(b.toString().replace('ALPHA', 'OMEGA')))), /ZK_PROOF_BLOB_MISMATCH/u)
  await assert.rejects(verifyProcessProof(withBlob(reference, readsRef, b => Buffer.from(b.toString().replace('a.txt', 'b.txt')))), /ZK_PROOF_BLOB_MISMATCH/u)
  await assert.rejects(verifyProcessProof(withBlob(reference, journalRef, b => Buffer.from(b.toString().replace('"exitCode":0', '"exitCode":1')))), /ZK_PROOF_BLOB_MISMATCH/u)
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

test('a proof made by chronolog zk prove binds the starter package and its output', async () => {
  const { statement, output } = await verifyProcessProof(filter, {
    trustedJetImage: filter.certificate.proof.image, expect: { module: FILTER_REF, stdout: '{"bytes":36,"lines":3,"words":6}\n' },
  })
  assert.equal(statement.fuel.used, 6756)
  assert.equal(/** @type {{ exitCode: number }} */ (output).exitCode, 0)
  assert.deepEqual(filter.certificate.executables.map(e => e.module), [FILTER_REF])
  await assert.rejects(verifyProcessProof(filter, { trustedJetImage: filter.certificate.proof.image, expect: { module: jet.certificate.executables[0].module } }), /ZK_PROOF_MODULE_MISMATCH/u)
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

test('the zk command verifies inside a process within the default fuel through chronolog_proc.zk_verify', async () => {
  assert.equal(ZK_VERIFY_FUEL, 500_000_000)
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

test('host proving needs the native prover and says how to get it', async () => {
  const saved = process.env.CHRONOLOG_WASI_PROVER
  delete process.env.CHRONOLOG_WASI_PROVER
  try {
    await assert.rejects(runCli(['zk', 'prove', '--work', '/nonexistent-zk', '--', 'filter', '--count']), /ZK_PROVER_MISSING/u)
  } finally {
    if (saved !== undefined) process.env.CHRONOLOG_WASI_PROVER = saved
  }
})
