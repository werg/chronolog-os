// SPDX-License-Identifier: MIT
// Zero-knowledge process proofs (docs/ZK_PROCESSES.md). The fixture proof was produced by
// `chronolog zk prove` (reference and jet engines) on chronolog-filter; these tests only verify.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runWasiProcess } from '@chronolog/materializer'
import { runCli } from '../packages/wasm-os/src/cli.mjs'
import { STARTER_PACKAGES, readStarterPackageBytes } from '../packages/wasm-os/src/packages.mjs'
import { verifyProcessProof, ZK_PROOF_FORMAT, ZK_WASM_SHA256 } from '../packages/wasm-os/src/zk.mjs'

const fixture = name => readFileSync(new URL(`fixtures/zk/${name}`, import.meta.url), 'utf8')
const reference = JSON.parse(fixture('filter-count.reference.proof.json'))
const jet = JSON.parse(fixture('filter-count.jet.proof.json'))
// Blob DAG root of packages/wasm-apps/artifacts/chronolog-filter.wasm.
const FILTER_REF = 'cas:sha256-2bd6bf1b45bf5e92e79893379f9a46e6b020c1f4b38636fdee72049c4c2954f3'
const decode = bytes => new TextDecoder().decode(bytes)

async function zk(args, stdin = new Uint8Array(0)) {
  return runWasiProcess({
    wasmBytes: readStarterPackageBytes('zk'), args: ['zk', ...args], stdin, intentId: 'zk-test', authorTimestampMs: 0,
    metering: 'bytecode', sovereign: true, maxFuel: 1_000_000, maxMemoryBytes: 64 * 1024 * 1024,
  })
}

test('the zk command is the pinned build', () => {
  assert.equal(createHash('sha256').update(readStarterPackageBytes('zk')).digest('hex'), ZK_WASM_SHA256)
})

test('zk is a starter package and refuses to prove inside the sandbox with a clear message', async () => {
  assert.equal(STARTER_PACKAGES.zk.name, 'zk')
  const result = await zk(['prove', '--', 'filter', '--count'])
  assert.equal(result.exitCode, 69)
  assert.match(decode(result.stderr), /never in a reducer, the shell or a browser/u)
  assert.match(decode(result.stderr), /chronolog zk prove/u)
})

test('a reference proof verifies in the sandbox and stands in for re-running the command', async () => {
  assert.equal(reference.format, ZK_PROOF_FORMAT)
  const { statement, output } = await verifyProcessProof(reference, {
    expect: { module: FILTER_REF, stdout: '{"bytes":27,"lines":2,"words":6}\n' },
  })
  assert.equal(statement.outcome, 'exit')
  assert.equal(statement.exitCode, 0)
  assert.equal(output.stdout, '{"bytes":27,"lines":2,"words":6}\n')
})

test('a tampered output, journal or receipt is refused', async () => {
  const forged = { ...reference, outputJson: reference.outputJson.replace('\\"words\\":6', '\\"words\\":7') }
  assert.notEqual(forged.outputJson, reference.outputJson)
  await assert.rejects(verifyProcessProof(forged), /disclosed output does not match/u)
  const journal = { ...reference, journal: reference.journal.replace('"exitCode":0', '"exitCode":1') }
  await assert.rejects(verifyProcessProof(journal), /receipt does not verify/u)
  const receipt = Buffer.from(reference.proof.receipt, 'base64')
  receipt[receipt.length - 9] ^= 1
  const flipped = { ...reference, proof: { ...reference.proof, receipt: receipt.toString('base64') } }
  await assert.rejects(verifyProcessProof(flipped), /receipt does not verify/u)
})

test('a jet proof commits the reference journal and verifies only for a trusted jet image', async () => {
  assert.equal(jet.journal, reference.journal)
  assert.equal(jet.proof.engine, 'jet')
  await assert.rejects(verifyProcessProof(jet), /--jet-image/u)
  await assert.rejects(verifyProcessProof(jet, { trustedJetImage: reference.proof.image }), /receipt does not verify/u)
  const { statement } = await verifyProcessProof(jet, { trustedJetImage: jet.proof.image })
  assert.equal(statement.outcome, 'exit')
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
