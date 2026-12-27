// SPDX-License-Identifier: MIT
// Zero-knowledge process proofs (docs/ZK_PROCESSES.md). The fixture bundles hold receipts proved by
// Chronolog's provers: `base64` (from the preinstalled image) on the pinned SP1 reference guest,
// which is accepted, `notes.jet` on a jet of a Chronolog test program (not of this image), accepted
// when its image is trusted, and `pipeline`, a certificate of an earlier format, which is refused.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chmod, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import {
  verifyProcessProof, verifyProcessProofInProcess, ZK_PROOF_FORMAT,
} from '../packages/wasm-os/src/zk.ts'
import { ownedTempDir } from './temp-dir.ts'

const fixture = (name: string) => readFileSync(new URL(`fixtures/zk/${name}`, import.meta.url), 'utf8')
const path = (name: string) => new URL(`fixtures/zk/${name}`, import.meta.url).pathname
const proof = JSON.parse(fixture('notes.reference.bundle.json'))
const earlier = JSON.parse(fixture('pipeline.reference.bundle.json'))
const jet = JSON.parse(fixture('notes.jet.bundle.json'))
/** The build whoever trusts the jet has checked. */
const JET_IMAGE = jet.certificate.proof.image as string
/** The program the bundle is about, and what it printed: it reads a file of the drive and writes it in capitals to another. */
const { hash: MODULE } = await putBlobDag(new ContentAddressedStore({ store: new MemoryBytesStore() }), new Uint8Array(readFileSync(path('notes.wasm'))), 'public')
const STDOUT = 'ALPHA\nBETA GAMMA\nnotes: 017 bytes\n'
const text = (value: string) => new TextEncoder().encode(value)
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'))
/** A copy of a bundle with one blob's bytes changed (and re-keyed, so only the content is wrong). */
function withBlob(bundle: typeof proof, ref: string, edit: (bytes: Buffer) => Uint8Array) {
  const bytes = Buffer.from(bundle.blobs[ref], 'base64')
  return { ...bundle, blobs: { ...bundle.blobs, [ref]: Buffer.from(edit(bytes)).toString('base64') } }
}

test('a sound proof is accepted: by the host, by the zk command in a process and by chronolog zk verify', async () => {
  assert.equal(proof.certificate.format, ZK_PROOF_FORMAT)
  const { open, hiding, ...run } = await verifyProcessProof(proof, { expect: { program: bytes(MODULE), stdout: text(STDOUT) } })
  assert.deepEqual([run.program, run.args, run.place, (run.output as { stdout?: unknown }).stdout], [casRef(MODULE), ['notes', '/mnt/notes/a.txt', '/mnt/notes/upper.txt'], '', STDOUT])
  assert.equal(hiding, 'none', 'what the certificate keeps closed is no secret of an SP1 proof')
  // The input is not in the certificate. A checker who has it can compare
  assert.equal(open.input, undefined)
  await verifyProcessProof(proof, { expect: { input: new Uint8Array() } })
  const { usage: _, ...inProcess } = await verifyProcessProofInProcess(proof)
  assert.deepEqual([inProcess.run, inProcess.place, inProcess.opened.program, inProcess.opened.args, inProcess.opened.stdout], [run.run, run.place, run.program, run.args, STDOUT])
  assert.deepEqual(await runCli(['zk', 'verify', path('notes.reference.bundle.json')]), run)
})

test('nearest refusals: a changed run, another program, input, stdout or place, a jet nobody trusts', async () => {
  // Re-keyed blobs: the certificate still names the old reference
  await assert.rejects(verifyProcessProof(withBlob(proof, proof.certificate.runRef, b => Buffer.concat([b, Buffer.from(' ')]))), /ZK_PROOF_BLOB_MISMATCH/u)
  for (const expect of [{ program: new Uint8Array(32) }, { stdout: text('other\n') }, { input: text('another input') }]) {
    await assert.rejects(verifyProcessProof(proof, { expect }), /ZK_PROOF_INVALID: WASI_PROCESS_RUN_MISMATCH/u)
  }
  await assert.rejects(verifyProcessProof(proof, { place: bytes('c0de') }), /ZK_PROOF_INVALID: WASI_PROCESS_PLACE_MISMATCH/u)
  await assert.rejects(runCli(['zk', 'verify', path('notes.reference.bundle.json'), '--place', 'c0de']), /WASI_PROCESS_PLACE_MISMATCH/u)
  const jet = { ...proof, certificate: { ...proof.certificate, proof: { ...proof.certificate.proof, engine: 'aot' } } }
  await assert.rejects(verifyProcessProof(jet), /WASI_PROCESS_JET_UNTRUSTED/u)
})

test('a jet proof is accepted when its image is trusted and refused when it is not', async () => {
  assert.equal(jet.certificate.proof.engine, 'jet')
  const { open: _open, hiding: _hiding, ...run } = await verifyProcessProof(jet, { trustedJetImage: JET_IMAGE })
  assert.equal(run.program, jet.certificate.proof.jet.modules[0])
  assert.equal((await verifyProcessProofInProcess(jet, { trustedJetImage: JET_IMAGE })).run, run.run)
  assert.deepEqual(await runCli(['zk', 'verify', path('notes.jet.bundle.json'), '--jet-image', JET_IMAGE]), run)
  await assert.rejects(verifyProcessProof(jet), /WASI_PROCESS_JET_UNTRUSTED/u)
  await assert.rejects(verifyProcessProof(jet, { trustedJetImage: '00'.repeat(32) }), /WASI_PROCESS_JET_UNTRUSTED/u)
  await assert.rejects(verifyProcessProofInProcess(jet), /ZK_PROOF_INVALID/u)
})

test('a proof of an earlier format is refused', async () => {
  await assert.rejects(verifyProcessProof(earlier), /ZK_PROOF_FORMAT/u)
  await assert.rejects(verifyProcessProofInProcess(earlier), /ZK_PROOF_INVALID: zk: not a chronolog-wasi-process-proof\/v3 bundle/u)
  await assert.rejects(runCli(['zk', 'verify', path('pipeline.reference.bundle.json')]), /ZK_PROOF_FORMAT_UNKNOWN:chronolog-wasi-process-proof\/v2/u)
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
