// SPDX-License-Identifier: MIT
// Real proofs by Chronolog's pinned SP1 reference guest: of the `base64` of an earlier image, and of `cxx` (a small C++ program,
// Chronolog's fixture `cxx-exceptions`), which throws and catches and is proved as the plain Wasm the runtime runs
// in its place. Each proof must say what running the program says. The programs are kept beside the proofs, since every
// build of the image makes others; the image's own `base64` has to run for a proof with the same outcome.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { casRef, parseCasRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { PREINSTALLED_DIR, requireImageFiles } from '../packages/wasm-os/src/os.ts'
import { verifyProcessProof } from '../packages/wasm-os/src/zk.ts'
import { PROVED_RUNS, provedRun } from '../scripts/zk-fixtures.ts'

/**
 * The bundle of a run of the program at `file` says what the run here says; with one byte
 * of its receipt changed it is refused. Returns the bundle and the refs of the program and of the module proved.
 */
async function proved({ stdout, ...options }: Parameters<typeof provedRun>[0] & { stdout: string }) {
  const { cas, program, run } = await provedRun(options), { name } = options, { module } = run
  const bundle = JSON.parse(readFileSync(new URL(`fixtures/zk/${name}.reference.bundle.json`, import.meta.url), 'utf8'))
  const { open: { input: _input, ...open }, ...verdict } = await verifyProcessProof(bundle, { expect: run.fields })
  const { input: _own, ...fields } = run.fields
  assert.deepEqual(open, fields, 'the bundle shows all but the input')
  assert.deepEqual([verdict.run, verdict.program, (verdict.output as { stdout?: string }).stdout], [Buffer.from(run.stated.run).toString('hex'), module, stdout])
  const { receiptRef } = bundle.certificate.proof, receipt = Buffer.from(bundle.blobs[receiptRef], 'base64')
  receipt[receipt.length - 9] = (receipt[receipt.length - 9] ?? 0) ^ 1
  const ref = casRef((await putBlobDag(cas, new Uint8Array(receipt), 'public')).hash), { [receiptRef]: _, ...blobs } = bundle.blobs
  const changed = { certificate: { ...bundle.certificate, proof: { ...bundle.certificate.proof, receiptRef: ref } }, blobs: { ...blobs, [ref]: receipt.toString('base64') } }
  await assert.rejects(verifyProcessProof(changed), /ZK_PROOF_INVALID: WASI_PROCESS_PROOF_INVALID/u)
  return { bundle, program, module }
}

const BASE64 = { name: 'base64', stdin: PROVED_RUNS.base64 }

test.todo('a run of base64 is proved, as running it says [proof base64]', async () => {
  const { bundle, program, module } = await proved({ ...BASE64, stdout: 'cHJvdmVkIGluIHRoZSBmdWxsIGltYWdl\n' })
  assert.equal(module, program, 'proved as it is')
  await assert.rejects(verifyProcessProof(bundle, { expect: { program: new Uint8Array(32) } }), /WASI_PROCESS_RUN_MISMATCH/u)
})

test('the image\'s base64 runs for a proof as it is, with the same outcome', async () => {
  requireImageFiles()
  const { run, program } = await provedRun({ ...BASE64, file: join(PREINSTALLED_DIR, 'artifacts/basez/bin/basez') })
  assert.equal(run.module, program)
  const output = (run.output as { stdout?: string, exitCode?: number } | null)
  assert.ok(output && typeof output === 'object')
  assert.deepEqual([output.stdout, output.exitCode], ['cHJvdmVkIGluIHRoZSBmdWxsIGltYWdl\n', 0])
})

test.todo('a run of a program that throws and catches is proved as the module the runtime makes of it [proof cxx]', async () => {
  const { bundle, program, module } = await proved({
    name: 'cxx', stdin: PROVED_RUNS.cxx, stdout: 'start\ncleanup:.\ncaught:.\nint ok\n',
  })
  assert.notEqual(module, program)
  // It is no proof about the program's own bytes, which the guest cannot run
  await assert.rejects(verifyProcessProof(bundle, { expect: { program: new Uint8Array(Buffer.from(parseCasRef(program), 'hex')) } }), /WASI_PROCESS_RUN_MISMATCH/u)
})
