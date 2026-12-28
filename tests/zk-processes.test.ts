// SPDX-License-Identifier: MIT
// Proofs of command runs (docs/ZK_PROCESSES.md). The proofs are made here, by Chronolog's prover.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { casRef, ContentAddressedStore, MemoryBytesStore, putBlobDag } from '@chronolog/peer-session/kernel'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import {
  checkProvable, imageModuleRoots, proveProcess, verifyProcessProof, verifyProcessProofInProcess, ZK_PROOF_FORMAT, ZK_WASM_PATH, type DescribedRun,
} from '../packages/wasm-os/src/zk.ts'
import { ownedTempDir } from './temp-dir.ts'
import { ASKS_ENVIRONMENT, ASKS_TIME, flipped, replaceBlob, SHOUT } from './zk-fixture.ts'

const text = (value: string) => new TextEncoder().encode(value)
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'))
const stdoutOf = (run: DescribedRun) => (run.output as { stdout?: string }).stdout
const { hash: MODULE } = await putBlobDag(new ContentAddressedStore({ store: new MemoryBytesStore() }), SHOUT, 'public')

const dir = ownedTempDir('chronolog-zk-')
const file = (name: string) => join(dir, name)
await writeFile(file('shout.wasm'), SHOUT)
await writeFile(file('asks.wasm'), ASKS_ENVIRONMENT)
await writeFile(file('clock.wasm'), ASKS_TIME)
await writeFile(file('in'), 'alpha, Beta 7\n')
test.after(() => rm(dir, { force: true, recursive: true }))

type Proved = { out: string, ref: string, run: DescribedRun }
let proved: Promise<Proved & { bundle: Awaited<ReturnType<typeof proveProcess>>['bundle'] }> | undefined
/** One proof for all tests here, made by the command line tool. */
const sound = () => proved ??= (async () => {
  const made = await runCli(['zk', 'prove', '--stdin', file('in'), '--out', file('proof.json'), '--store', file('store.sqlite'), '--', file('shout.wasm')]) as Proved
  return { ...made, bundle: JSON.parse(readFileSync(made.out, 'utf8')) }
})()

test('a proved run is accepted: by the host, by the zk command in a process and by chronolog zk verify', async () => {
  const { bundle, run, ref } = await sound()
  assert.equal(bundle.certificate.format, ZK_PROOF_FORMAT)
  assert.match(ref, /^cas:sha256-[0-9a-f]{64}$/u)
  assert.deepEqual([run.program, run.args, run.place, stdoutOf(run)], [casRef(MODULE), ['shout'], '', 'ALPHA, BETA 7\n'])
  const { open, ...verified } = await verifyProcessProof(bundle, { expect: { program: bytes(MODULE), stdout: text('ALPHA, BETA 7\n') } })
  assert.deepEqual(verified, run)
  // The input is not in the certificate. A checker who has it can compare
  assert.equal(open.input, undefined)
  await verifyProcessProof(bundle, { expect: { input: text('alpha, Beta 7\n') } })
  const inProcess = await verifyProcessProofInProcess(bundle)
  assert.deepEqual([inProcess.run, inProcess.place, inProcess.opened.program, inProcess.opened.args, inProcess.opened.stdout], [run.run, '', run.program, run.args, 'ALPHA, BETA 7\n'])
  assert.deepEqual(await runCli(['zk', 'verify', file('proof.json')]), run)
})

test('nearest refusals: a changed run or proof, another program, input, stdout or place', async () => {
  const { bundle } = await sound(), { runRef, proof } = bundle.certificate
  // The certificate still names the old reference
  const longer = Buffer.concat([Buffer.from(bundle.blobs[runRef]!, 'base64'), Buffer.from(' ')]).toString('base64')
  await assert.rejects(verifyProcessProof({ ...bundle, blobs: { ...bundle.blobs, [runRef]: longer } }), /ZK_PROOF_BLOB_MISMATCH/u)
  const changed = await replaceBlob(bundle, proof.receiptRef, flipped(bundle.blobs[proof.receiptRef]!))
  await assert.rejects(verifyProcessProof(changed), /ZK_PROOF_INVALID/u)
  await assert.rejects(verifyProcessProofInProcess(changed), /ZK_PROOF_INVALID: zk: the proof does not hold/u)
  for (const expect of [{ program: new Uint8Array(32) }, { stdout: text('other\n') }, { input: text('another input') }]) {
    await assert.rejects(verifyProcessProof(bundle, { expect }), /ZK_PROOF_INVALID: WASI_PROCESS_RUN_MISMATCH/u)
  }
  await assert.rejects(verifyProcessProof(bundle, { place: bytes('c0de') }), /ZK_PROOF_INVALID: WASI_PROCESS_PLACE_MISMATCH/u)
  await assert.rejects(runCli(['zk', 'verify', file('proof.json'), '--place', 'c0de']), /WASI_PROCESS_PLACE_MISMATCH/u)
})

test('a proof of a hidden program is taken only from whoever the checker trusts', async () => {
  const { bundle } = await sound(), image = bundle.certificate.proof.image
  const hidden = { ...bundle, certificate: { ...bundle.certificate, proof: { ...bundle.certificate.proof, engine: 'hidden-program' as const } } }
  await assert.rejects(verifyProcessProof(hidden), /ZK_PROOF_INVALID: WASI_PROCESS_PROGRAM_UNTRUSTED/u)
  await assert.rejects(verifyProcessProofInProcess(hidden), new RegExp(`ZK_PROOF_INVALID: zk: the program is hidden: pass --trust ${image}`, 'u'))
  // Trusted or not, this proof is not one of a hidden program
  await assert.rejects(verifyProcessProof(hidden, { hiddenPrograms: new Set([image]) }), /ZK_PROOF_INVALID: WASI_PROCESS_PROOF_INVALID/u)
  await assert.rejects(verifyProcessProofInProcess(hidden, { trust: image }), /ZK_PROOF_INVALID: zk: the proof does not hold/u)
})

test('anything but a chronolog-wasi-process-proof/v3 bundle of this proof system is refused', async () => {
  const { bundle } = await sound()
  const earlier = { ...bundle, certificate: { ...bundle.certificate, format: 'chronolog-wasi-process-proof/v2' } }
  await assert.rejects(verifyProcessProof(earlier), /ZK_PROOF_FORMAT/u)
  await assert.rejects(verifyProcessProofInProcess(earlier), /ZK_PROOF_INVALID: zk: not a chronolog-wasi-process-proof\/v3 bundle/u)
  const other = { ...bundle, certificate: { ...bundle.certificate, proof: { ...bundle.certificate.proof, profile: 'risc0-wasi/v1' } } }
  await assert.rejects(verifyProcessProof(other), /ZK_PROOF_INVALID: WASI_PROCESS_PROOF_FORMAT/u)
  await assert.rejects(verifyProcessProofInProcess(other), /ZK_PROOF_INVALID: zk: the proof is of another kind than wasm-native\/v1/u)
  await assert.rejects(verifyProcessProof('{ not valid json'), /ZK_PROOF_FORMAT/u)
  await assert.rejects(verifyProcessProof({ certificate: bundle.certificate, blobs: [] }), /ZK_PROOF_FORMAT/u)
})

test('a hidden run shows only the fields that its owner opens', async () => {
  const spec = { wasmBytes: SHOUT, args: ['shout'], stdin: text('secret\n'), salt: new Uint8Array(32).fill(7) }
  // Which fields to show has to be said, and it is said before the proving
  await assert.rejects(proveProcess(spec), /WASI_PROCESS_OPEN_FIELDS_MISSING/u)
  const { bundle, run } = await proveProcess({ ...spec, open: ['program', 'stdout', 'outcome'] })
  assert.deepEqual([run.args, stdoutOf(run)], [['shout'], 'SECRET\n'], 'the owner knows the whole run')
  const { open, ...verified } = await verifyProcessProof(bundle)
  assert.equal(verified.run, run.run)
  assert.deepEqual(Object.keys(open).sort(), ['outcome', 'place', 'program', 'rules', 'stdout'])
  assert.equal(verified.args, undefined)
  assert.deepEqual(Object.keys((await verifyProcessProofInProcess(bundle)).opened).sort(), ['outcome', 'place', 'program', 'rules', 'stdout'])
  // What is closed can't be asked about
  await assert.rejects(verifyProcessProof(bundle, { expect: { input: text('secret\n') } }), /WASI_PROCESS_RUN_MISMATCH/u)
})

test('chronolog zk check says what a proof of this run would state, or why there can be none', async () => {
  const check = (...args: string[]) => runCli(['zk', 'check', ...args, '--stdin', file('in'), '--', file('shout.wasm')]) as Promise<DescribedRun>
  const plain = await check()
  assert.deepEqual(plain, (await sound()).run)
  const placed = await check('--place', 'c0de')
  assert.equal(placed.place, 'c0de')
  assert.notEqual(placed.run, plain.run)
  const salted = await check('--salt', '5a'.repeat(32))
  assert.equal(stdoutOf(salted), stdoutOf(plain))
  assert.notEqual(salted.run, plain.run)
  await assert.rejects(check('--place', 'xyz'), /ZK_CLI_INVALID_HEX/u)
  await assert.rejects(check('--fuel', 'NaN'), /ZK_CLI_INVALID_INT/u)
  await assert.rejects(check('--memory=-100'), /ZK_CLI_INVALID_INT/u)
  // What a C program asks as it begins can be proved, the time can't
  assert.equal(stdoutOf(await runCli(['zk', 'check', '--', file('asks.wasm')]) as DescribedRun), '')
  await assert.rejects(runCli(['zk', 'check', '--', file('clock.wasm')]), /WASM_NATIVE_NO_PROOF: .*clock_time_get/u)
  await assert.rejects(runCli(['zk', 'prove', '--out', file('none.json'), '--', file('clock.wasm')]), /WASM_NATIVE_NO_PROOF: .*clock_time_get/u)
})

test('with --prover a run goes to the machine\'s prover', async () => {
  await assert.rejects(runCli(['zk', 'check', '--prover', file('no-prover'), '--', file('shout.wasm')]), /WASM_NATIVE_PROVER_FAILED: .*ENOENT/u)
  await assert.rejects(runCli(['zk', 'prove', '--prover', file('no-prover'), '--out', file('none.json'), '--', file('shout.wasm')]), /WASM_NATIVE_PROVER_FAILED: .*ENOENT/u)
})

test('the image\'s list of module roots is read from its folder, where it has one', async () => {
  assert.equal(imageModuleRoots(dir), undefined)
  await writeFile(file('module-roots.txt'), `${'ab'.repeat(32)} 0 ${'cd'.repeat(35)}\n`)
  assert.deepEqual([...imageModuleRoots(dir)!.keys()], [`${'ab'.repeat(32)} 0 205`])
  await writeFile(file('module-roots.txt'), 'no line of a list\n')
  assert.throws(() => imageModuleRoots(dir), /MODULE_ROOTS_INVALID/u)
  await rm(file('module-roots.txt'))
})

test('a run that checks a proof of a public program has no proof itself', async () => {
  const { bundle } = await sound()
  await assert.rejects(checkProvable({
    wasmBytes: new Uint8Array(readFileSync(ZK_WASM_PATH)), args: ['zk', 'verify', '-'], stdin: text(JSON.stringify(bundle)),
    maxFuel: 500_000_000, maxMemoryBytes: 64 * 1024 * 1024,
  }), /WASI_PROCESS_NOT_PROVABLE:chronolog_proc\.zk_verify/u)
  await assert.rejects(checkProvable({}), /ZK_PROVE_INPUT_INVALID/u)
})
