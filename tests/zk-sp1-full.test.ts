// SPDX-License-Identifier: MIT
// Full SP1 Hypercube ZK process proofs, recursive batch/chain/compile bundles, and CLI subcommands.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import {
  quantumInputDigest,
  runWasiProcessForProof,
  stableJson,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
  WASI_PROCESS_BATCH_JOURNAL_FORMAT,
  WASI_PROCESS_CHAIN_JOURNAL_FORMAT,
  WASI_PROCESS_REFERENCE_IMAGE_ID,
  WASI_SP1_AGGREGATOR_VK,
  WASI_SP1_COMPILER_VK,
  WASI_SP1_COMPILE_JOURNAL_FORMAT,
  WASI_SP1_QUANTUM_VK,
  showWasiProcessRun,
  wasiProcessProofModule,
  type wasiSp1VkNote,
  type WasiProcessRun,
} from '@chronolog/materializer'
import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import {
  checkProvable,
  compressSp1Receipt,
  computeMerkleRamRoot4KiB,
  connectSp1Prover,
  proveCompileSp1,
  proveProcessBatchSp1,
  proveProcessSp1,
  proveQuantumChainSp1,
  verifyCompileProofBundle,
  verifyProcessBatchBundle,
  verifyProcessChainBundle,
  verifyProcessProof,
  verifyProcessProofInProcess,
  proveProcess,
  ZK_BATCH_PROOF_FORMAT,
  ZK_CHAIN_PROOF_FORMAT,
  ZK_COMPILE_PROOF_FORMAT,
  ZK_PROOF_FORMAT,
  ZK_SP1_BASE_HOST_REF,
  ZK_WASM_PATH,
  ZkProverUnavailableError,
  type OpenRunFields,
} from '../packages/wasm-os/src/zk.ts'
import { ownedTempDir } from './temp-dir.ts'

const fixturePath = (rel: string) => new URL(`fixtures/${rel}`, import.meta.url).pathname
const fixtureText = (rel: string) => readFileSync(new URL(`fixtures/${rel}`, import.meta.url), 'utf8')
const fixtureBytes = (rel: string) => new Uint8Array(readFileSync(new URL(`fixtures/${rel}`, import.meta.url)))

const BASE64_BUNDLE_TEXT = fixtureText('zk/base64.reference.bundle.json')
const BASE64_BUNDLE = JSON.parse(BASE64_BUNDLE_TEXT)
const CXX_BUNDLE = JSON.parse(fixtureText('zk/cxx.reference.bundle.json'))
const JET_BUNDLE = JSON.parse(fixtureText('zk/notes.jet.bundle.json'))
const BASE64_WASM = fixtureBytes('zk/base64.wasm')
const JET_IMAGE = JET_BUNDLE.certificate.proof.image as string

const stdoutOf = (run: { readonly output?: unknown }) => (run.output as { stdout?: string } | undefined)?.stdout
/** `program` as a run has it. */
const programOf = (module: string) => new Uint8Array(Buffer.from(module.replace(/^cas:sha256-/u, ''), 'hex'))
const text = (value: string) => new TextEncoder().encode(value)
const sha256Hex = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

function withMutatedBlob<T extends { blobs: Readonly<Record<string, string>> }>(
  bundle: T,
  ref: string,
): T {
  const existing = bundle.blobs[ref]
  assert.ok(existing !== undefined, `missing blob ${ref}`)
  const mutated = Buffer.concat([Buffer.from(existing, 'base64'), Buffer.from([0x20])])
  return { ...bundle, blobs: { ...bundle.blobs, [ref]: mutated.toString('base64') } }
}

/** The module that a proof of this program is about. */
async function moduleOf(program: Uint8Array): Promise<string> {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  return casRef((await putBlobDag(cas, wasiProcessProofModule(program).bytes, 'public')).hash)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw.length > 0 ? JSON.parse(raw) : null
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const encoded = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(encoded) })
  res.end(encoded)
}

interface MockProverState {
  expectedToken?: string
  force503?: boolean
  tamperProveJournal?: boolean
  tamperChainStepVk?: string
  tamperCompileElfSha256?: string
  nextProved: WasiProcessRun[]
  seenAuthHeaders: (string | undefined)[]
  seenEndpoints: string[]
}

async function startMockSp1Server(state: MockProverState) {
  const server = createServer(async (req, res) => {
    const url = req.url ?? '/'
    const method = req.method ?? 'GET'
    state.seenEndpoints.push(`${method} ${url}`)
    state.seenAuthHeaders.push(req.headers.authorization)

    if (state.force503) {
      sendJson(res, 503, { error: 'PROVER_QUEUE_FULL' })
      return
    }
    if (method === 'GET' && url === '/health') {
      sendJson(res, 200, {
        ok: true,
        baseHost: ZK_SP1_BASE_HOST_REF,
        hasAggregator: true,
        hasCompiler: true,
        hasQuantum: true,
        maxQueueDepth: 8,
        tls: false,
        mtls: false,
      })
      return
    }
    if (method === 'GET' && url === '/metrics') {
      sendJson(res, 200, {
        requestsTotal: state.seenEndpoints.length,
        requestsInFlight: 1,
        requestsRejected503: 0,
        requestsCancelled: 0,
        proveCount: 1,
        proveMsTotal: 42,
        vkCacheEntries: 2,
        maxQueueDepth: 8,
        uptimeSecs: 100,
      })
      return
    }
    if (method === 'POST' && state.expectedToken !== undefined) {
      if (req.headers.authorization !== `Bearer ${state.expectedToken}`) {
        sendJson(res, 401, { error: 'UNAUTHORIZED' })
        return
      }
    }

    const body = (await readJsonBody(req)) as Record<string, unknown> | null
    const vkHex = 'ab'.repeat(32)
    const vkFullHex = 'cd'.repeat(64)
    const stampedElfSha256 = 'ef'.repeat(32)
    const dummyReceipt = compressSp1Receipt(new Uint8Array([1, 0, 0, 0, 0xde, 0xad, 0xbe, 0xef]))
    const receiptHex = Buffer.from(dummyReceipt).toString('hex')

    if (method === 'POST' && url === '/prove') {
      const run = state.nextProved.shift()
      if (run === undefined) {
        sendJson(res, 500, { error: 'NO_JOURNAL_QUEUED' })
        return
      }
      sendJson(res, 200, {
        proof: {
          profile: 'sp1-rv64-wasi/v1',
          engine: 'aot',
          image: vkHex,
          compressed: true,
          sp1: {
            format: 'chronolog-wasi-sp1-build/v1',
            modules: [run.module],
            maxMemoryBytes: run.invocation.maxMemoryBytes,
            compiler: 'chronolog-wasm-compiler/0.7.0',
            baseHost: ZK_SP1_BASE_HOST_REF,
            vkHash: vkHex,
            stampedElfSha256,
          },
        },
        vkHex,
        vkFullHex,
        journalHex: state.tamperProveJournal ? '77'.repeat(32) : Buffer.from(run.journal).toString('hex'),
        receiptHex,
      })
      return
    }

    if (method === 'POST' && url === '/prove-batch') {
      const items = (body?.items as { receiptHex: string, vkFullHex: string, journalHex: string }[] | undefined) ?? []
      const runs = items.map(item => ({
        journalSha256: sha256Hex(Buffer.from(item.journalHex, 'hex')),
        vk: vkHex,
      }))
      const journal = stableJson({
        format: WASI_PROCESS_BATCH_JOURNAL_FORMAT,
        runs,
      })
      sendJson(res, 200, {
        aggregatorVk: WASI_SP1_AGGREGATOR_VK,
        journal,
        receiptHex,
      })
      return
    }

    if (method === 'POST' && url === '/prove-quantum-step') {
      const stepIndex = Number(body?.stepIndex ?? 0)
      const prevRam = typeof body?.prevRamBase64 === 'string'
        ? Buffer.from(body.prevRamBase64, 'base64')
        : new Uint8Array(4096)
      const nextRam = new Uint8Array(4096)
      nextRam[0] = stepIndex + 1
      const prevCheckpoint = typeof body?.prevCheckpointBase64 === 'string'
        ? Buffer.from(body.prevCheckpointBase64, 'base64')
        : new Uint8Array(0)
      const nextCheckpoint = new Uint8Array([stepIndex + 1])
      const moduleBytes = Buffer.from(String(body?.moduleBase64 ?? ''), 'base64')
      const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
      const modRef = casRef((await putBlobDag(cas, new Uint8Array(moduleBytes), 'public')).hash)
      const stepJournal = stableJson({
        format: 'chronolog-wasi-quantum-step/v1',
        fuelUsed: 1000 + stepIndex,
        inputDigest: quantumInputDigest(Buffer.from(String(body?.stdinBase64 ?? ''), 'base64')),
        maxMemoryBytes: Number(body?.maxMemoryBytes ?? 16 * 1024 * 1024),
        maxStepFuel: Number(body?.maxStepFuel),
        module: modRef,
        nextCheckpointRoot: sha256Hex(nextCheckpoint),
        nextRamRoot: computeMerkleRamRoot4KiB(nextRam),
        outputsDigest: sha256Hex(''),
        prevCheckpointRoot: sha256Hex(prevCheckpoint),
        prevRamRoot: computeMerkleRamRoot4KiB(prevRam),
        stepIndex,
      })
      sendJson(res, 200, {
        quantumVk: WASI_SP1_QUANTUM_VK,
        vkFullHex,
        journal: stepJournal,
        receiptHex,
        nextRamBase64: Buffer.from(nextRam).toString('base64'),
        nextCheckpointBase64: Buffer.from(nextCheckpoint).toString('base64'),
        halted: stepIndex >= 1,
        fuelUsed: 1000 + stepIndex,
      })
      return
    }

    if (method === 'POST' && url === '/prove-chain') {
      const items = (body?.items as { receiptHex: string, vkFullHex: string, journalHex: string }[] | undefined) ?? []
      assert.ok(items.length >= 1)
      const parsedSteps = items.map(i => JSON.parse(Buffer.from(i.journalHex, 'hex').toString('utf8')) as {
        module: string
        maxMemoryBytes: number
        stepIndex: number
        prevRamRoot: string
        nextRamRoot: string
        prevCheckpointRoot: string
        nextCheckpointRoot: string
        fuelUsed: number
        maxStepFuel: number
        inputDigest: string
      })
      const first = parsedSteps[0]!
      const last = parsedSteps[parsedSteps.length - 1]!
      const chainJournal = stableJson({
        endCheckpointRoot: last.nextCheckpointRoot,
        endRamRoot: last.nextRamRoot,
        format: WASI_PROCESS_CHAIN_JOURNAL_FORMAT,
        fromStep: first.stepIndex,
        inputDigests: parsedSteps.map(s => s.inputDigest),
        maxMemoryBytes: first.maxMemoryBytes,
        maxStepFuel: first.maxStepFuel,
        module: first.module,
        startCheckpointRoot: first.prevCheckpointRoot,
        startRamRoot: first.prevRamRoot,
        stepJournalSha256s: items.map(i => sha256Hex(Buffer.from(i.journalHex, 'hex'))),
        stepVks: items.map(() => state.tamperChainStepVk ?? WASI_SP1_QUANTUM_VK),
        stepsCount: items.length,
        toStep: last.stepIndex,
        totalFuelUsed: parsedSteps.reduce((acc, s) => acc + s.fuelUsed, 0),
      })
      sendJson(res, 200, {
        aggregatorVk: WASI_SP1_AGGREGATOR_VK,
        journal: chainJournal,
        receiptHex,
      })
      return
    }

    if (method === 'POST' && url === '/prove-compile') {
      const input = (body?.input as { module?: string, maxMemoryBytes?: number } | undefined) ?? {}
      const rawModule = typeof input.module === 'string' && input.module.startsWith('base64:')
        ? new Uint8Array(Buffer.from(input.module.slice('base64:'.length), 'base64'))
        : new Uint8Array(0)
      const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
      const modRef = casRef((await putBlobDag(cas, rawModule, 'public')).hash)
      const compileJournal = stableJson({
        baseHost: ZK_SP1_BASE_HOST_REF,
        compiler: 'chronolog-wasm-compiler/0.7.0',
        format: WASI_SP1_COMPILE_JOURNAL_FORMAT,
        maxMemoryBytes: Number(input.maxMemoryBytes ?? 16 * 1024 * 1024),
        modules: [modRef],
        stampedElfSha256,
      })
      sendJson(res, 200, {
        compilerVk: WASI_SP1_COMPILER_VK,
        journal: compileJournal,
        receiptHex,
        stampedElfSha256: state.tamperCompileElfSha256 ?? stampedElfSha256,
        vkHash: vkHex,
      })
      return
    }

    sendJson(res, 404, { error: `NOT_FOUND: ${method} ${url}` })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr !== null && typeof addr === 'object')
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  }
}

test('1. a run is named alike each time, and by a salt otherwise in every part', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const matCas = cas as unknown as Parameters<typeof runWasiProcessForProof>[0]['cas']

  // Determinism & salt sensitivity on base64.wasm
  const b64Program = casRef((await putBlobDag(cas, BASE64_WASM, 'public')).hash)
  const b64Desc = {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
    profile: WASI_PROC_V3_PROFILE,
    program: b64Program,
    maxFuel: 1_000_000_000,
    maxMemoryBytes: 16 * 1024 * 1024,
  }
  const b64Inputs = {
    args: ['base64'],
    env: {},
    cwd: '/mnt',
    stdinBase64: Buffer.from('hello sp1\n').toString('base64'),
    timeMs: 0,
    intentId: '0'.repeat(64),
  }
  const run1 = await runWasiProcessForProof({ cas: matCas, descriptor: b64Desc, inputs: b64Inputs, context: {}, partition: 'public' })
  const run2 = await runWasiProcessForProof({ cas: matCas, descriptor: b64Desc, inputs: b64Inputs, context: {}, partition: 'public' })
  assert.deepEqual(run1.journal, run2.journal)
  assert.deepEqual(run1.fields, run2.fields)
  assert.equal((run1.output as { stdout?: string }).stdout, 'aGVsbG8gc3AxCg==\n')

  const salt = new Uint8Array(32).fill(0x5a)
  const runSalted = await runWasiProcessForProof({
    cas: matCas,
    descriptor: b64Desc,
    inputs: b64Inputs,
    context: {},
    partition: 'public',
    salt,
  })
  // A salt hides what the run says, not what it does: the same fields, under another name in every part
  assert.deepEqual(runSalted.fields, run1.fields)
  assert.notDeepEqual(runSalted.stated.run, run1.stated.run)
  runSalted.stated.leaves.forEach((leaf, i) => assert.notDeepEqual(leaf, run1.stated.leaves[i]))

})

test('1b. a run that takes an SP1 proof is proved by SP1 only', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const matCas = cas as unknown as Parameters<typeof runWasiProcessForProof>[0]['cas']
  const zkWasmBytes = new Uint8Array(await readFile(ZK_WASM_PATH))
  const zkProgram = casRef((await putBlobDag(cas, zkWasmBytes, 'public')).hash)
  const zkDesc = {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
    profile: WASI_PROC_V3_PROFILE,
    program: zkProgram,
    maxFuel: 500_000_000,
    maxMemoryBytes: 64 * 1024 * 1024,
  }
  const zkInputs = {
    args: ['zk', 'verify', '-'],
    env: {},
    cwd: '/mnt',
    stdinBase64: Buffer.from(BASE64_BUNDLE_TEXT, 'utf8').toString('base64'),
    timeMs: 0,
    intentId: '0'.repeat(64),
  }

  await assert.rejects(
    runWasiProcessForProof({
      cas: matCas,
      descriptor: zkDesc,
      inputs: zkInputs,
      context: {},
      partition: 'public',
      allowSp1HostImports: false,
    }),
    /WASI_PROCESS_NOT_PROVABLE:chronolog_proc\.zk_verify/u,
  )

  const zkRun = await runWasiProcessForProof({
    cas: matCas,
    descriptor: zkDesc,
    inputs: zkInputs,
    context: {},
    partition: 'public',
    allowSp1HostImports: true,
  })
  const zkOutput = zkRun.output as { exitCode?: number, stdout?: string }
  assert.equal(zkOutput.exitCode, 0)
  assert.ok(zkOutput.stdout?.startsWith('verified '))
  assert.equal(zkRun.fields.given.length, 64, 'the run says which proof it took')
})

test('2. verifyProcessProof on pinned SP1 reference + C++ + RISC Zero jet fixtures, and bundle refusal checks', async () => {
  // Pinned SP1 reference base64 bundle
  const b64Verdict = await verifyProcessProof(BASE64_BUNDLE, {
    expect: { program: programOf(await moduleOf(BASE64_WASM)), stdout: text('cHJvdmVkIGluIHRoZSBmdWxsIGltYWdl\n') },
  })
  assert.equal((b64Verdict.output as { exitCode: number }).exitCode, 0)

  // Pinned SP1 reference C++ exceptions bundle
  const cxxVerdict = await verifyProcessProof(CXX_BUNDLE, {
    expect: { program: programOf(await moduleOf(fixtureBytes('zk/cxx.wasm'))), stdout: text('start\ncleanup:.\ncaught:.\nint ok\n') },
  })
  assert.equal((cxxVerdict.output as { exitCode: number }).exitCode, 0)

  // Pinned RISC Zero jet bundle accepted via trustedJetImages Set as well as legacy trustedJetImage
  const jetVerdict = await verifyProcessProof(JET_BUNDLE, {
    trustedJetImages: new Set([JET_IMAGE]),
  })
  assert.equal(jetVerdict.program, JET_BUNDLE.certificate.proof.jet.modules[0])

})

test('3. a bundle of one run is no batch, chain or compilation; RAM roots and compressed receipts', async () => {
  // Format mismatch rejections on batch/chain/compile verifiers
  await assert.rejects(verifyProcessBatchBundle(BASE64_BUNDLE), /ZK_PROOF_FORMAT/u)
  await assert.rejects(verifyProcessChainBundle(BASE64_BUNDLE), /ZK_PROOF_FORMAT/u)
  await assert.rejects(verifyCompileProofBundle(BASE64_BUNDLE), /ZK_PROOF_FORMAT/u)

  // Re-export sanity: Merkle RAM root & SP1 receipt compression are deterministic
  const page = new Uint8Array(4096)
  page[0] = 42
  assert.match(computeMerkleRamRoot4KiB(page), /^[0-9a-f]{64}$/u)
  assert.equal(computeMerkleRamRoot4KiB(page), computeMerkleRamRoot4KiB(page))
  assert.notEqual(computeMerkleRamRoot4KiB(page), computeMerkleRamRoot4KiB(new Uint8Array(4096)))
  const compressed = compressSp1Receipt(new Uint8Array([1, 0, 0, 0, 7, 8, 9]))
  assert.equal(Buffer.from(compressed.subarray(0, 4)).toString('ascii'), 'CGZ1')
})

test('4. SP1 HTTP prover client, single/batch/chain/compile proving, tampering & error paths, and CLI health/prove-sp1', async t => {
  const dir = ownedTempDir('chronolog-zk-sp1-')
  t.after(() => rm(dir, { force: true, recursive: true }))

  const state: MockProverState = {
    expectedToken: 'secret-token-123',
    nextProved: [],
    seenAuthHeaders: [],
    seenEndpoints: [],
  }
  const server = await startMockSp1Server(state)
  t.after(() => server.close())

  // Missing URL throws ZkProverUnavailableError
  const prevEnvUrl = process.env.CHRONOLOG_SP1_PROVER_URL
  delete process.env.CHRONOLOG_SP1_PROVER_URL
  try {
    assert.throws(() => connectSp1Prover(), ZkProverUnavailableError)
  } finally {
    if (prevEnvUrl !== undefined) process.env.CHRONOLOG_SP1_PROVER_URL = prevEnvUrl
  }

  // Health & metrics
  const client = connectSp1Prover(server.url, { bearerToken: 'secret-token-123' })
  const health = await client.health()
  assert.equal(health.ok, true)
  assert.equal(health.baseHost, ZK_SP1_BASE_HOST_REF)
  assert.equal(health.hasAggregator, true)
  assert.equal(health.hasCompiler, true)
  assert.equal(health.hasQuantum, true)

  const metrics = await client.metrics()
  assert.equal(metrics.maxQueueDepth, 8)

  // CLI `chronolog zk health`
  const cliHealth = await runCli(['zk', 'health', '--prover-url', server.url, '--token', 'secret-token-123']) as { ok: boolean }
  assert.equal(cliHealth.ok, true)

  // Record the base64.wasm runs beforehand, so that the mock server names the same ones
  const preCas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const preMatCas = preCas as unknown as Parameters<typeof runWasiProcessForProof>[0]['cas']
  const b64Ref = casRef((await putBlobDag(preCas, BASE64_WASM, 'public')).hash)
  const recordFor = (stdinText: string, args = ['base64']) => runWasiProcessForProof({
    cas: preMatCas,
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
      profile: WASI_PROC_V3_PROFILE,
      program: b64Ref,
      maxFuel: 1_000_000_000,
      maxMemoryBytes: 16 * 1024 * 1024,
    },
    inputs: {
      args,
      env: {},
      cwd: '/mnt',
      stdinBase64: Buffer.from(stdinText).toString('base64'),
      timeMs: 0,
      intentId: '0'.repeat(64),
    },
    context: {},
    partition: 'public',
  })

  const expectedA = await recordFor('run-alpha\n')
  const expectedB = await recordFor('run-beta\n')

  // 4a. proveProcessSp1 happy path + claimNote
  state.nextProved.push(expectedA)
  const single = await proveProcessSp1({
    wasmBytes: BASE64_WASM,
    args: ['base64'],
    stdin: new Uint8Array(Buffer.from('run-alpha\n')),
    proverUrl: server.url,
    bearerToken: 'secret-token-123',
  })
  assert.equal(single.bundle.certificate.format, ZK_PROOF_FORMAT)
  assert.equal(single.certificate.proof.profile, 'sp1-rv64-wasi/v1')
  assert.equal(single.certificate.proof.engine, 'aot')
  assert.equal(single.run.program, expectedA.module)
  assert.equal(single.run.run, Buffer.from(expectedA.stated.run).toString('hex'))
  assert.deepEqual([single.run.args, stdoutOf(single.run)], [['base64'], 'cnVuLWFscGhhCg==\n'])
  assert.equal(single.vkHex, 'ab'.repeat(32))
  assert.equal(single.vkFullHex, 'cd'.repeat(64))
  const singleNote = single.claimNote('aa'.repeat(32))
  assert.equal(singleNote.relation, 'claim')

  // 4b. Missing bearer token -> HTTP 401
  state.nextProved.push(expectedA)
  await assert.rejects(
    proveProcessSp1({
      wasmBytes: BASE64_WASM,
      args: ['base64'],
      stdin: new Uint8Array(Buffer.from('run-alpha\n')),
      proverUrl: server.url,
    }),
    /SP1_PROVER_HTTP_401/u,
  )
  state.nextProved.length = 0

  // 4c. A prover that proved another run is refused
  state.tamperProveJournal = true
  state.nextProved.push(expectedA)
  await assert.rejects(
    proveProcessSp1({
      wasmBytes: BASE64_WASM,
      args: ['base64'],
      stdin: new Uint8Array(Buffer.from('run-alpha\n')),
      client,
    }),
    /SP1_PROVER_JOURNAL_MISMATCH/u,
  )
  state.tamperProveJournal = false

  // 4d. HTTP 503 backpressure error
  state.force503 = true
  await assert.rejects(client.health(), /SP1_PROVER_HTTP_503/u)
  state.force503 = false

  // 4e. proveProcessBatchSp1 happy path + tampered blob refusal
  state.nextProved.push(expectedA, expectedB)
  const batch = await proveProcessBatchSp1(
    [
      { wasmBytes: BASE64_WASM, args: ['base64'], stdin: new Uint8Array(Buffer.from('run-alpha\n')) },
      { wasmBytes: BASE64_WASM, args: ['base64'], stdin: new Uint8Array(Buffer.from('run-beta\n')) },
    ],
    { client },
  )
  assert.equal(batch.bundle.certificate.format, ZK_BATCH_PROOF_FORMAT)
  assert.deepEqual(batch.runs.map(stdoutOf), ['cnVuLWFscGhhCg==\n', 'cnVuLWJldGEK\n'])
  assert.equal(batch.certificate.entries.length, 2)
  const batchNote = batch.claimNote(['11'.repeat(32), '22'.repeat(32)])
  assert.equal(batchNote.relation, 'claim')

  // Tampered blob on batch bundle -> ZK_PROOF_BLOB_MISMATCH (and untampered dummy receipt fails cryptographic verify with ZK_PROOF_INVALID)
  await assert.rejects(
    verifyProcessBatchBundle(withMutatedBlob(batch.bundle, batch.certificate.batchJournalRef)),
    /ZK_PROOF_BLOB_MISMATCH/u,
  )
  await assert.rejects(
    verifyProcessBatchBundle(batch.bundle),
    /ZK_PROOF_INVALID/u,
  )

  // Empty batch rejected
  await assert.rejects(proveProcessBatchSp1([], { client }), /ZK_BATCH_RUNS_INVALID/u)

  // 4f. proveQuantumChainSp1 happy path + tampered blob refusal
  const chain = await proveQuantumChainSp1({
    wasmBytes: BASE64_WASM,
    maxSteps: 4,
    stdinChunks: [new Uint8Array(Buffer.from('chunk0')), new Uint8Array(Buffer.from('chunk1'))],
    client,
  })
  assert.equal(chain.bundle.certificate.format, ZK_CHAIN_PROOF_FORMAT)
  assert.equal(chain.steps, 2)
  assert.equal(chain.halted, true)
  const chainNote = chain.claimNote('33'.repeat(32))
  assert.equal(chainNote.relation, 'claim')

  await assert.rejects(
    verifyProcessChainBundle(withMutatedBlob(chain.bundle, chain.certificate.chainJournalRef)),
    /ZK_PROOF_BLOB_MISMATCH/u,
  )
  await assert.rejects(
    verifyProcessChainBundle(chain.bundle),
    /ZK_PROOF_INVALID/u,
  )

  // 4g. proveCompileSp1 happy path + tampered blob refusal
  const compiled = await proveCompileSp1({
    wasmBytes: BASE64_WASM,
    client,
  })
  assert.equal(compiled.bundle.certificate.format, ZK_COMPILE_PROOF_FORMAT)
  assert.equal(compiled.statement.baseHost, ZK_SP1_BASE_HOST_REF)
  assert.equal(compiled.statement.modules[0], casRef((await putBlobDag(preCas, wasiProcessProofModule(BASE64_WASM).bytes, 'public')).hash))
  assert.equal(compiled.stampedElfSha256, 'ef'.repeat(32))
  assert.equal(compiled.vkHash, 'ab'.repeat(32))
  const compileNote = compiled.claimNote('44'.repeat(32))
  assert.equal(compileNote.relation, 'claim')

  await assert.rejects(
    verifyCompileProofBundle(withMutatedBlob(compiled.bundle, compiled.certificate.journalRef)),
    /ZK_PROOF_BLOB_MISMATCH/u,
  )
  await assert.rejects(
    verifyCompileProofBundle(compiled.bundle),
    /ZK_PROOF_INVALID/u,
  )

  // 4h. CLI `chronolog zk prove-sp1` + CLI `verify` of a batch, a chain and a compilation: blob-mismatch refusal
  const stdinFile = join(dir, 'stdin.txt')
  const outFile = join(dir, 'sp1-proof.json')
  const storeFile = join(dir, 'store.sqlite')
  await writeFile(stdinFile, 'run-alpha\n')
  state.nextProved.push(expectedA)
  const cliProved = await runCli([
    'zk', 'prove-sp1',
    '--prover-url', server.url,
    '--token', 'secret-token-123',
    '--stdin', stdinFile,
    '--out', outFile,
    '--store', storeFile,
    '--', fixturePath('zk/base64.wasm'),
  ]) as { out: string, ref: string, run: { program: string }, vkHex: string }
  assert.equal(cliProved.out, outFile)
  assert.match(cliProved.ref, /^cas:sha256-[0-9a-f]{64}$/u)
  assert.equal(cliProved.run.program, expectedA.module)
  assert.equal(cliProved.vkHex, 'ab'.repeat(32))
  const writtenBundle = JSON.parse(await readFile(outFile, 'utf8'))
  assert.equal(writtenBundle.certificate.format, ZK_PROOF_FORMAT)

  const batchFile = join(dir, 'batch.json')
  const chainFile = join(dir, 'chain.json')
  const compileFile = join(dir, 'compile.json')
  await writeFile(batchFile, JSON.stringify(withMutatedBlob(batch.bundle, batch.certificate.batchJournalRef)))
  await writeFile(chainFile, JSON.stringify(withMutatedBlob(chain.bundle, chain.certificate.chainJournalRef)))
  await writeFile(compileFile, JSON.stringify(withMutatedBlob(compiled.bundle, compiled.certificate.journalRef)))
  await assert.rejects(runCli(['zk', 'verify', batchFile]), /ZK_PROOF_BLOB_MISMATCH/u)
  await assert.rejects(runCli(['zk', 'verify', chainFile]), /ZK_PROOF_BLOB_MISMATCH/u)
  await assert.rejects(runCli(['zk', 'verify', compileFile]), /ZK_PROOF_BLOB_MISMATCH/u)
})

test('4b. what the RISC Zero prover proved becomes a certificate that shows what the owner opens', async t => {
  const dir = ownedTempDir('chronolog-zk-risc0-')
  t.after(() => rm(dir, { force: true, recursive: true }))
  const prover = join(dir, 'prover.mjs'), asked = join(dir, 'asked.json'), journal = join(dir, 'journal.bin'), image = '3c'.repeat(32)
  const module = await moduleOf(BASE64_WASM), build = { format: 'chronolog-wasi-jet-build/v2', modules: [module], maxMemoryBytes: 16 * 1024 * 1024, translator: 'sha256:' + '0'.repeat(64), imageId: image }
  // Stands in for chronolog-wasi-prover: writes the files it writes, with the journal laid out for it
  await writeFile(prover, `#!/usr/bin/env node
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
const [command, ...args] = process.argv.slice(2)
if (command === 'ref') console.log(${JSON.stringify(module)})
else if (command === 'jet-build') { mkdirSync(args[2], { recursive: true }); writeFileSync(args[2] + '/jet.json', ${JSON.stringify(JSON.stringify(build))}) }
else {
  mkdirSync(args[1], { recursive: true }); writeFileSync(${JSON.stringify(asked)}, JSON.stringify(args.slice(2)))
  copyFileSync(${JSON.stringify(journal)}, args[1] + '/journal.bin'); writeFileSync(args[1] + '/receipt.bin', 'receipt')
  writeFileSync(args[1] + '/proof.json', JSON.stringify({ profile: 'risc0-wasi/v1', engine: 'jet', image: ${JSON.stringify(image)}, jet: ${JSON.stringify(build)} }))
  console.log('{"segments":2}')
}
`, { mode: 0o755 })
  const salt = new Uint8Array(32).fill(7), spec = { wasmBytes: BASE64_WASM, args: ['base64'], stdin: text('secret'), salt }
  const { run } = await checkProvable(spec), named = (name: string) => writeFile(journal, Buffer.from(name + WASI_PROCESS_REFERENCE_IMAGE_ID, 'hex'))
  const prove = (open: OpenRunFields) => proveProcess({ ...spec, open, jet: true, prover, workDir: join(dir, 'work') })

  await assert.rejects(prove(['stdout']), /WASI_PROCESS_JET_MISMATCH/u, 'the image of a jet names its program, so a run that keeps it closed is not proved')
  await assert.rejects(readFile(asked), /ENOENT/u, 'and that is said before the proving')
  await named('00'.repeat(32))
  await assert.rejects(prove(['program', 'limits']), /ZK_PROOF_RUN_MISMATCH/u)
  await named(run)
  const proved = await prove(['program', 'limits'])
  assert.deepEqual([proved.run.run, stdoutOf(proved.run), proved.stats], [run, 'c2VjcmV0\n', { segments: 2 }])
  assert.ok((JSON.parse(await readFile(asked, 'utf8')) as string[]).includes('--public-program'))
  // The bundle shows the program and nothing of what it did
  assert.deepEqual(Object.keys(proved.bundle.blobs).sort(), [proved.bundle.certificate.runRef, proved.bundle.certificate.proof.receiptRef].sort())
  const shown = Buffer.from(proved.bundle.blobs[proved.bundle.certificate.runRef]!, 'base64')
  assert.equal(shown.includes('c2VjcmV0'), false)
  assert.equal(shown.includes(Buffer.from(programOf(module))), true)
  await assert.rejects(verifyProcessProof(proved.bundle), /WASI_PROCESS_JET_UNTRUSTED/u)
})

test('5. chronolog zk check says what a proof of this run would state, or why there can be none', async t => {
  const b64Path = fixturePath('zk/base64.wasm')
  type Shown = { run: string, args: string[], place: string, output: { exitCode: number } }
  const plain = await runCli(['zk', 'check', '--', b64Path]) as Shown
  assert.deepEqual([plain.args, plain.place, plain.output.exitCode], [['base64'], '', 0])
  // The same run by the other prover has the same name; one that is for something has another
  assert.equal((await runCli(['zk', 'check', '--sp1', '--', b64Path]) as Shown).run, plain.run)
  const placed = await runCli(['zk', 'check', '--place', 'c0de', '--', b64Path]) as Shown
  assert.equal(placed.place, 'c0de')
  assert.notEqual(placed.run, plain.run)
  await assert.rejects(runCli(['zk', 'check', '--place', 'xyz', '--', b64Path]), /ZK_CLI_INVALID_HEX/u)
  // SP1 proofs hide nothing
  await assert.rejects(runCli(['zk', 'check', '--sp1', '--salt', '5a'.repeat(32), '--', b64Path]), /WASI_PROCESS_NOT_PROVABLE:hidden_sp1/u)
  // Neither prover's guest writes this much
  const dir = ownedTempDir('chronolog-zk-check-')
  t.after(() => rm(dir, { force: true, recursive: true }))
  await writeFile(join(dir, 'big'), new Uint8Array(100_000))
  await assert.rejects(runCli(['zk', 'check', '--stdin', join(dir, 'big'), '--', b64Path]), /WASI_PROCESS_NOT_PROVABLE:large_output/u)
})

test('6. security regressions: batch/chain/compile pinning, loadBundleBlobs hardening, proveProcess/CLI int & ref validation', async t => {
  const dir = ownedTempDir('chronolog-zk-sec-')
  t.after(() => rm(dir, { force: true, recursive: true }))

  const state: MockProverState = {
    nextProved: [],
    seenAuthHeaders: [],
    seenEndpoints: [],
  }
  const server = await startMockSp1Server(state)
  t.after(() => server.close())
  const client = connectSp1Prover(server.url)

  const preCas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const preMatCas = preCas as unknown as Parameters<typeof runWasiProcessForProof>[0]['cas']
  const b64Ref = casRef((await putBlobDag(preCas, BASE64_WASM, 'public')).hash)
  const expectedA = await runWasiProcessForProof({
    cas: preMatCas,
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
      profile: WASI_PROC_V3_PROFILE,
      program: b64Ref,
      maxFuel: 1_000_000_000,
      maxMemoryBytes: 16 * 1024 * 1024,
    },
    inputs: {
      args: ['base64'],
      env: {},
      cwd: '/mnt',
      stdinBase64: Buffer.from('sec-test\n').toString('base64'),
      timeMs: 0,
      intentId: '0'.repeat(64),
    },
    context: {},
    partition: 'public',
  })

  // 6a. verifyProcessBatchBundle: verifierRef pinning, aggregatorVk pinning, entry trust, and the run each entry shows
  state.nextProved.push(expectedA)
  const batch = await proveProcessBatchSp1(
    [{ wasmBytes: BASE64_WASM, args: ['base64'], stdin: new Uint8Array(Buffer.from('sec-test\n')) }],
    { client },
  )

  // Untrusted aggregatorVk rejected unless explicitly trusted
  await assert.rejects(
    verifyProcessBatchBundle({
      ...batch.bundle,
      certificate: { ...batch.certificate, aggregatorVk: '11'.repeat(32) },
    }),
    /ZK_PROOF_INVALID: zk: batch proof aggregatorVk does not match the trusted aggregator VK/u,
  )

  // Non-object entry rejected
  await assert.rejects(
    verifyProcessBatchBundle({
      ...batch.bundle,
      certificate: { ...batch.certificate, entries: [null as unknown as typeof batch.certificate.entries[0]] },
    }),
    /ZK_PROOF_INVALID: zk: batch entry 0/u,
  )

  // An entry by a translated program is refused until enough of those the caller trusts vouch for its key
  const untrusted = /ZK_PROOF_INVALID: zk: batch entry 0: pass --vk abab/u, trusted = /ZK_PROOF_INVALID: zk: batch receipt does not verify|ZK_PROOF_INVALID: zk: SP1 /u
  const { sp1 } = batch.certificate.entries[0] as { sp1: Parameters<typeof wasiSp1VkNote>[0] }
  const word = (signerHex: string, build = sp1) => ({ signerHex, sp1: build }), [ada, bob, eve] = ['a1', 'b0', 'e0'].map(id => id.repeat(32)) as [string, string, string]
  const by = (...vkWords: ReturnType<typeof word>[]) => verifyProcessBatchBundle(batch.bundle, { vkWords, trustedVkSigners: new Set([ada, bob]), vkThreshold: 2 })
  await assert.rejects(verifyProcessBatchBundle(batch.bundle), untrusted)
  await assert.rejects(by(word(ada), word(ada), word(eve)), untrusted)
  await assert.rejects(by(word(ada), word(bob, { ...sp1, maxMemoryBytes: 1 })), untrusted)
  await assert.rejects(by(word(ada), word(bob)), trusted)
  await assert.rejects(verifyProcessBatchBundle(batch.bundle, { trustedJetImages: new Set(['ab'.repeat(32)]) }), trusted)

  // A key goes into the command's arguments only as a key
  await assert.rejects(verifyProcessBatchBundle({
    ...batch.bundle, certificate: { ...batch.certificate, entries: [{ ...batch.certificate.entries[0]!, sp1: { ...sp1, vkHash: '--print' } }] },
  }, { trustedJetImages: new Set(['--print']) }), /ZK_TRUSTED_IMAGE_INVALID/u)

  // Reference entry with wrong image
  await assert.rejects(
    verifyProcessBatchBundle({
      ...batch.bundle,
      certificate: {
        ...batch.certificate,
        entries: [{ ...batch.certificate.entries[0]!, engine: 'reference', image: '22'.repeat(32) }],
      },
    }),
    /ZK_PROOF_INVALID: zk: batch entry 0: pass --vk 2222/u,
  )

  // Another run in the place of the one that was proved
  const otherRun = showWasiProcessRun(await runWasiProcessForProof({
    cas: preMatCas,
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program: b64Ref, maxFuel: 1_000_000_000, maxMemoryBytes: 16 * 1024 * 1024 },
    inputs: { args: ['base64'], env: {}, cwd: '/mnt', stdinBase64: '', timeMs: 0, intentId: '0'.repeat(64) },
    context: {}, partition: 'public',
  }))
  const otherRef = casRef((await putBlobDag(preCas, otherRun, 'public')).hash)
  await assert.rejects(
    verifyProcessBatchBundle({
      certificate: { ...batch.certificate, entries: [{ ...batch.certificate.entries[0]!, runRef: otherRef }] },
      blobs: { ...batch.bundle.blobs, [otherRef]: Buffer.from(otherRun).toString('base64') },
    }, { trustedJetImages: new Set(['ab'.repeat(32)]) }),
    /ZK_PROOF_INVALID: zk: batch entry 0 does not match the proven batch journal/u,
  )

  // 6b. verifyProcessChainBundle always pins trustedStepVks to WASI_SP1_QUANTUM_VK by default
  state.tamperChainStepVk = '99'.repeat(32)
  const untrustedStepChain = await proveQuantumChainSp1({
    wasmBytes: BASE64_WASM,
    maxSteps: 2,
    client,
  })
  state.tamperChainStepVk = undefined
  await assert.rejects(
    verifyProcessChainBundle(untrustedStepChain.bundle),
    /WASI_PROCESS_JET_UNTRUSTED/u,
  )

  // 6c. proveCompileSp1 checks stampedElfSha256 matches statement
  state.tamperCompileElfSha256 = '00'.repeat(32)
  await assert.rejects(
    proveCompileSp1({ wasmBytes: BASE64_WASM, client }),
    /ZK_COMPILE_STATEMENT_MISMATCH/u,
  )
  state.tamperCompileElfSha256 = undefined

  // 6d. loadBundleBlobs rejects invalid JSON and array blobs with ZK_PROOF_FORMAT
  await assert.rejects(verifyProcessProof('{ not valid json'), /ZK_PROOF_FORMAT/u)
  await assert.rejects(
    verifyProcessProof({ certificate: BASE64_BUNDLE.certificate, blobs: [] as unknown as Record<string, string> }),
    /ZK_PROOF_FORMAT/u,
  )

  // 6e. verifyProcessProofInProcess rejects malformed trustedJetImage (prevents argv injection)
  await assert.rejects(
    verifyProcessProofInProcess(BASE64_BUNDLE, { trustedJetImage: '--print' }),
    /ZK_TRUSTED_IMAGE_INVALID/u,
  )

  // 6f. proveProcess rejects invalid po2 and malicious prover ref output
  const fakeProver = join(dir, 'evil-prover.mjs')
  await writeFile(fakeProver, '#!/usr/bin/env node\nconsole.log("../../escape")\n', { mode: 0o755 })
  await assert.rejects(
    proveProcess({ wasmBytes: BASE64_WASM, prover: fakeProver, workDir: join(dir, 'work1'), po2: 0 }),
    /ZK_PROVE_PO2_INVALID/u,
  )
  await assert.rejects(
    proveProcess({ wasmBytes: BASE64_WASM, prover: fakeProver, workDir: join(dir, 'work2'), jet: true }),
    /ZK_PROVE_REF_INVALID/u,
  )

  // 6g. A hidden run says what it shows before any proving
  await assert.rejects(
    proveProcess({ wasmBytes: BASE64_WASM, prover: fakeProver, workDir: join(dir, 'work3'), salt: new Uint8Array(32).fill(7) }),
    /WASI_PROCESS_OPEN_FIELDS_MISSING/u,
  )

  // 6h. CLI validates --fuel, --memory, --po2 as positive safe integers
  const b64Path = fixturePath('zk/base64.wasm')
  await assert.rejects(
    runCli(['zk', 'prove-sp1', '--prover-url', server.url, '--fuel', 'NaN', '--', b64Path]),
    /ZK_CLI_INVALID_INT/u,
  )
  await assert.rejects(
    runCli(['zk', 'prove-sp1', '--prover-url', server.url, '--memory=-100', '--', b64Path]),
    /ZK_CLI_INVALID_INT/u,
  )
  await assert.rejects(
    runCli(['zk', 'prove', '--prover', fakeProver, '--po2', '1.5', '--', b64Path]),
    /ZK_CLI_INVALID_INT/u,
  )
})
