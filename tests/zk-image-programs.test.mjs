// SPDX-License-Identifier: MIT
// Real proofs by Chronolog's pinned SP1 reference guest: of the image's `base64`, and of `cxx` (a small C++ program,
// Chronolog's fixture `cxx-exceptions`), which throws and catches and is proved as the plain Wasm the runtime runs
// in its place. Each proof must be about the program as it is now, and say what running it says.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runWasiProcessForProof, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE, wasiProcessProofModule } from '@chronolog/materializer'
import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { PREINSTALLED_DIR, requireImageFiles } from '../packages/wasm-os/src/os.mjs'
import { verifyProcessProof } from '../packages/wasm-os/src/zk.mjs'

/**
 * The bundle of a run of the program at `file` says what the run here says; with one byte
 * of its receipt changed it is refused. Returns the bundle and the refs of the program and of the module proved.
 * @param {{ name: string, file: string, args?: string[], stdin: string, maxFuel: number, stdout: string }} options
 */
async function proved({ name, file, args = [], stdin, maxFuel, stdout }) {
  /** @type {any} each vendored package declares its own ContentAddressedStore class */
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const put = async (/** @type {Uint8Array} */ bytes) => casRef((await putBlobDag(cas, bytes, 'public')).hash)
  const bytes = new Uint8Array(readFileSync(file))
  const program = await put(bytes), module = await put(wasiProcessProofModule(bytes).bytes)
  const run = await runWasiProcessForProof({
    cas, partition: 'public', context: {},
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxFuel, maxMemoryBytes: 16 * 1024 * 1024 },
    inputs: { args: [name, ...args], stdin, cwd: '/mnt', timeMs: 0, intentId: '0'.repeat(64) },
  })
  const bundle = JSON.parse(readFileSync(new URL(`fixtures/zk/${name}.reference.bundle.json`, import.meta.url), 'utf8'))
  const { statement } = await verifyProcessProof(bundle, { expect: { module, stdout } })
  assert.deepEqual(statement, run.statement)
  assert.deepEqual(bundle.certificate.executables, run.invocation.executables)
  const { receiptRef } = bundle.certificate.proof, receipt = Buffer.from(bundle.blobs[receiptRef], 'base64')
  receipt[receipt.length - 9] ^= 1
  const ref = await put(new Uint8Array(receipt)), { [receiptRef]: _, ...blobs } = bundle.blobs
  const changed = { certificate: { ...bundle.certificate, proof: { ...bundle.certificate.proof, receiptRef: ref } }, blobs: { ...blobs, [ref]: receipt.toString('base64') } }
  await assert.rejects(verifyProcessProof(changed), /ZK_PROOF_INVALID: WASI_PROCESS_PROOF_INVALID/u)
  return { bundle, program, module }
}

test('a run of the image\'s base64 is proved, with the statement of running it', async () => {
  requireImageFiles()
  const { bundle, program, module } = await proved({ name: 'base64', file: join(PREINSTALLED_DIR, 'artifacts/basez/bin/basez'), stdin: 'proved in the full image', maxFuel: 100_000_000, stdout: 'cHJvdmVkIGluIHRoZSBmdWxsIGltYWdl\n' })
  assert.equal(module, program, 'proved as it is')
  await assert.rejects(verifyProcessProof(bundle, { expect: { module: casRef('0'.repeat(64)) } }), /ZK_PROOF_MODULE_MISMATCH/u)
})

test('a run of a program that throws and catches is proved as the module the runtime makes of it', async () => {
  const { bundle, program, module } = await proved({
    name: 'cxx', file: fileURLToPath(new URL('fixtures/zk/cxx.wasm', import.meta.url)), stdin: '', maxFuel: 100_000_000, stdout: 'start\ncleanup:.\ncaught:.\nint ok\n',
  })
  assert.notEqual(module, program)
  assert.equal(bundle.certificate.executables[0].lowering, 'chronolog-wasm-exception-lowering/v1')
  // It is no proof about the program's own bytes, which the guest cannot run
  await assert.rejects(verifyProcessProof(bundle, { expect: { module: program } }), /ZK_PROOF_MODULE_MISMATCH/u)
})
