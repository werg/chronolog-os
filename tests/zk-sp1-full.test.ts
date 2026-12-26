// SPDX-License-Identifier: MIT
// Full SP1 Hypercube ZK process proofs, recursive batch/chain/compile bundles, on-log ML-DSA-65
// VK attestations, LogSession derive config, and CLI subcommands.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import {
  runWasiProcessForProof,
  stableJson,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
  WASI_PROCESS_BATCH_JOURNAL_FORMAT,
  WASI_PROCESS_CHAIN_JOURNAL_FORMAT,
  WASI_SP1_AGGREGATOR_VK,
  WASI_SP1_COMPILER_VK,
  WASI_SP1_COMPILE_JOURNAL_FORMAT,
  WASI_SP1_QUANTUM_VK,
  wasiProcessProofModule,
  type WasiProcessSp1Build,
} from '@chronolog/materializer'
import {
  generateSigningKeyPair,
  type LogSessionOptions,
} from '@chronolog/peer-session'
import { bytesToHex, principalOf } from '@chronolog/peer-session/canonical'
import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import {
  buildSessionDeriveProofConfig,
  checkSp1BuildTrust,
  compressSp1Receipt,
  computeMerkleRamRoot4KiB,
  connectSp1Prover,
  proveCompileSp1,
  proveProcessBatchSp1,
  proveProcessSp1,
  proveQuantumChainSp1,
  signSp1VkClaim,
  verifyCompileProofBundle,
  verifyProcessBatchBundle,
  verifyProcessChainBundle,
  verifyProcessProof,
  verifyProcessProofInProcess,
  verifySp1VkClaim,
  proveProcess,
  ZK_BATCH_PROOF_FORMAT,
  ZK_CHAIN_PROOF_FORMAT,
  ZK_COMPILE_PROOF_FORMAT,
  ZK_PROOF_FORMAT,
  ZK_SP1_BASE_HOST_REF,
  ZK_VK_ATTESTATION_FORMAT,
  ZK_WASM_PATH,
  ZkProverUnavailableError,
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
const JET_IMAGE = '3a3f329ecabd14304e3dcefa1689560244e480d1ba1b76c9730ff2d0cf56f7be'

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
  nextProveJournals: string[]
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
      const nextJournal = state.nextProveJournals.shift()
      if (nextJournal === undefined) {
        sendJson(res, 500, { error: 'NO_JOURNAL_QUEUED' })
        return
      }
      const journal = state.tamperProveJournal
        ? nextJournal.replace('"exitCode":0', '"exitCode":1')
        : nextJournal
      const parsed = JSON.parse(journal) as { module: string, maxMemoryBytes: number }
      sendJson(res, 200, {
        proof: {
          profile: 'sp1-rv64-wasi/v1',
          engine: 'aot',
          image: vkHex,
          compressed: true,
          sp1: {
            format: 'chronolog-wasi-sp1-build/v1',
            modules: [parsed.module],
            maxMemoryBytes: parsed.maxMemoryBytes,
            compiler: 'chronolog-wasm-compiler/0.7.0',
            baseHost: ZK_SP1_BASE_HOST_REF,
            vkHash: vkHex,
            stampedElfSha256,
          },
        },
        vkHex,
        vkFullHex,
        journal,
        receiptHex,
      })
      return
    }

    if (method === 'POST' && url === '/prove-batch') {
      const items = (body?.items as { receiptHex: string, vkFullHex: string, journal: string }[] | undefined) ?? []
      const runs = items.map(item => ({
        journalSha256: sha256Hex(item.journal),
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
        inputDigest: sha256Hex(String(body?.stdinBase64 ?? '')),
        maxMemoryBytes: Number(body?.maxMemoryBytes ?? 16 * 1024 * 1024),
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
      const items = (body?.items as { receiptHex: string, vkFullHex: string, journal: string }[] | undefined) ?? []
      assert.ok(items.length >= 1)
      const parsedSteps = items.map(i => JSON.parse(i.journal) as {
        module: string
        maxMemoryBytes: number
        stepIndex: number
        prevRamRoot: string
        nextRamRoot: string
        prevCheckpointRoot: string
        nextCheckpointRoot: string
        fuelUsed: number
      })
      const first = parsedSteps[0]!
      const last = parsedSteps[parsedSteps.length - 1]!
      const chainJournal = stableJson({
        endCheckpointRoot: last.nextCheckpointRoot,
        endRamRoot: last.nextRamRoot,
        format: WASI_PROCESS_CHAIN_JOURNAL_FORMAT,
        fromStep: first.stepIndex,
        maxMemoryBytes: first.maxMemoryBytes,
        module: first.module,
        startCheckpointRoot: first.prevCheckpointRoot,
        startRamRoot: first.prevRamRoot,
        stepJournalSha256s: items.map(i => sha256Hex(i.journal)),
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

test('1. ML-DSA-65 on-log SP1 VK attestations: 1-of-1, 2-of-2 quorum, tampering, untrusted signer, threshold failure', async () => {
  const keyA = await generateSigningKeyPair()
  const keyB = await generateSigningKeyPair()
  const keyUntrusted = await generateSigningKeyPair()
  const pubHexA = bytesToHex(keyA.publicKey)
  const pubHexB = bytesToHex(keyB.publicKey)
  const pubHexUntrusted = bytesToHex(keyUntrusted.publicKey)
  const principalA = principalOf(pubHexA)
  const principalB = principalOf(pubHexB)

  const sp1: WasiProcessSp1Build = {
    format: 'chronolog-wasi-sp1-build/v1',
    modules: [BASE64_BUNDLE.certificate.executables[0].module as string],
    maxMemoryBytes: 16 * 1024 * 1024,
    compiler: 'chronolog-wasm-compiler/0.7.0',
    baseHost: ZK_SP1_BASE_HOST_REF,
    vkHash: '11'.repeat(32),
    stampedElfSha256: '22'.repeat(32),
  }

  const signedA = await signSp1VkClaim(sp1, pubHexA, keyA.privateKey)
  const signedB = await signSp1VkClaim(sp1, pubHexB, keyB.privateKey)
  const signedUntrusted = await signSp1VkClaim(sp1, pubHexUntrusted, keyUntrusted.privateKey)

  assert.equal(signedA.claim.payload.runtime, ZK_VK_ATTESTATION_FORMAT)
  assert.equal(signedA.note.relation, 'claim')
  assert.match(signedA.drvRef, /^cas:sha256-[0-9a-f]{64}$/u)

  // Verify single claim with matching signer and baseHost
  const verifiedA = verifySp1VkClaim(signedA.claim, new Set([principalA]), { expectedBaseHost: ZK_SP1_BASE_HOST_REF })
  assert.ok(verifiedA !== null)
  assert.equal(verifiedA.signerId, principalA)
  assert.deepEqual(verifiedA.sp1, sp1)

  // Wrong expectedBaseHost fails
  assert.equal(
    verifySp1VkClaim(signedA.claim, new Set([principalA]), { expectedBaseHost: 'sha256:' + '00'.repeat(32) }),
    null,
  )

  // Untrusted signer fails
  assert.equal(verifySp1VkClaim(signedUntrusted.claim, new Set([principalA, principalB])), null)

  // Tampered vkHash fails verification and trust check
  const tamperedClaim = {
    ...signedA.claim,
    payload: {
      ...signedA.claim.payload,
      outputRef: `cas:sha256-${'99'.repeat(32)}`,
      context: {
        format: ZK_VK_ATTESTATION_FORMAT,
        sp1: { ...sp1, vkHash: '99'.repeat(32) },
      },
    },
  }
  assert.equal(verifySp1VkClaim(tamperedClaim, '*'), null)

  // 1-of-1 trust passes
  assert.equal(
    checkSp1BuildTrust(sp1, {
      vkAttestations: [signedA.claim],
      trustedVkSigners: new Set([principalA]),
      vkThreshold: 1,
    }),
    true,
  )

  // threshold=2 with only 1 valid signer (even duplicated) fails
  assert.equal(
    checkSp1BuildTrust(sp1, {
      vkAttestations: [signedA.claim, signedA.claim, signedUntrusted.claim],
      trustedVkSigners: new Set([principalA, principalB]),
      vkThreshold: 2,
    }),
    false,
  )

  // 2-of-2 quorum passes
  assert.equal(
    checkSp1BuildTrust(sp1, {
      vkAttestations: [signedA.claim, signedB.claim],
      trustedVkSigners: new Set([principalA, principalB]),
      vkThreshold: 2,
    }),
    true,
  )

  // Tampered sp1 vkHash fails trust check even with valid attestations for original vkHash
  assert.equal(
    checkSp1BuildTrust({ ...sp1, vkHash: 'ff'.repeat(32) }, {
      vkAttestations: [signedA.claim, signedB.claim],
      trustedVkSigners: new Set([principalA, principalB]),
      vkThreshold: 1,
    }),
    false,
  )
})

test('2. runWasiProcessForProof: allowSp1HostImports gating on zk.wasm + determinism and salt sensitivity on base64.wasm', async () => {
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
  assert.equal(run1.journal, run2.journal)
  assert.deepEqual(run1.statement, run2.statement)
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
  assert.equal(runSalted.statement.module, run1.statement.module)
  assert.equal(runSalted.statement.outputs, run1.statement.outputs)
  assert.notEqual(runSalted.statement.preState, run1.statement.preState)
  assert.notEqual(runSalted.statement.input, run1.statement.input)
  assert.notEqual(runSalted.statement.reads, run1.statement.reads)
  assert.notEqual(runSalted.journal, run1.journal)

  // allowSp1HostImports: zk.wasm calls chronolog_proc.zk_verify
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
  assert.equal(zkRun.statement.outcome, 'exit')
  assert.equal(zkRun.statement.exitCode, 0)
  assert.ok((zkRun.output as { stdout?: string }).stdout?.startsWith('verified '))
})

test('3. verifyProcessProof on pinned SP1 reference + C++ + RISC Zero jet fixtures, and bundle refusal checks', async () => {
  // Pinned SP1 reference base64 bundle
  const b64Verdict = await verifyProcessProof(BASE64_BUNDLE, {
    expect: {
      module: BASE64_BUNDLE.certificate.executables[0].module,
      stdout: 'cHJvdmVkIGluIHRoZSBmdWxsIGltYWdl\n',
    },
  })
  assert.equal(b64Verdict.statement.outcome, 'exit')

  // Pinned SP1 reference C++ exceptions bundle
  const cxxVerdict = await verifyProcessProof(CXX_BUNDLE, {
    expect: {
      module: CXX_BUNDLE.certificate.executables[0].module,
      stdout: 'start\ncleanup:.\ncaught:.\nint ok\n',
    },
  })
  assert.equal(cxxVerdict.statement.outcome, 'exit')
  assert.equal(cxxVerdict.statement.exitCode, 0)

  // Pinned RISC Zero jet bundle accepted via trustedJetImages Set as well as legacy trustedJetImage
  const jetVerdict = await verifyProcessProof(JET_BUNDLE, {
    trustedJetImages: new Set([JET_IMAGE]),
  })
  assert.equal(jetVerdict.statement.module, JET_BUNDLE.certificate.proof.jet.modules[0])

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
    nextProveJournals: [],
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

  // Precompute exact canonical journal for base64.wasm runs so mock server returns real journal matches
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
  state.nextProveJournals.push(expectedA.journal)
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
  assert.equal(single.statement.module, expectedA.statement.module)
  assert.equal(single.vkHex, 'ab'.repeat(32))
  assert.equal(single.vkFullHex, 'cd'.repeat(64))
  const singleNote = single.claimNote('aa'.repeat(32))
  assert.equal(singleNote.relation, 'claim')

  // 4b. Missing bearer token -> HTTP 401
  state.nextProveJournals.push(expectedA.journal)
  await assert.rejects(
    proveProcessSp1({
      wasmBytes: BASE64_WASM,
      args: ['base64'],
      stdin: new Uint8Array(Buffer.from('run-alpha\n')),
      proverUrl: server.url,
    }),
    /SP1_PROVER_HTTP_401/u,
  )
  state.nextProveJournals.length = 0

  // 4c. Statement / journal mismatch rejection
  state.tamperProveJournal = true
  state.nextProveJournals.push(expectedA.journal)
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
  state.nextProveJournals.push(expectedA.journal, expectedB.journal)
  const batch = await proveProcessBatchSp1(
    [
      { wasmBytes: BASE64_WASM, args: ['base64'], stdin: new Uint8Array(Buffer.from('run-alpha\n')) },
      { wasmBytes: BASE64_WASM, args: ['base64'], stdin: new Uint8Array(Buffer.from('run-beta\n')) },
    ],
    { client },
  )
  assert.equal(batch.bundle.certificate.format, ZK_BATCH_PROOF_FORMAT)
  assert.equal(batch.statements.length, 2)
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

  // 4h. CLI `chronolog zk prove-sp1` + CLI `verify-batch` / `verify-chain` / `verify-compile` blob-mismatch refusal
  const stdinFile = join(dir, 'stdin.txt')
  const outFile = join(dir, 'sp1-proof.json')
  const storeFile = join(dir, 'store.sqlite')
  await writeFile(stdinFile, 'run-alpha\n')
  state.nextProveJournals.push(expectedA.journal)
  const cliProved = await runCli([
    'zk', 'prove-sp1',
    '--prover-url', server.url,
    '--token', 'secret-token-123',
    '--stdin', stdinFile,
    '--out', outFile,
    '--store', storeFile,
    '--', fixturePath('zk/base64.wasm'),
  ]) as { out: string, ref: string, statement: { module: string }, vkHex: string }
  assert.equal(cliProved.out, outFile)
  assert.match(cliProved.ref, /^cas:sha256-[0-9a-f]{64}$/u)
  assert.equal(cliProved.statement.module, expectedA.statement.module)
  assert.equal(cliProved.vkHex, 'ab'.repeat(32))
  const writtenBundle = JSON.parse(await readFile(outFile, 'utf8'))
  assert.equal(writtenBundle.certificate.format, ZK_PROOF_FORMAT)

  const batchFile = join(dir, 'batch.json')
  const chainFile = join(dir, 'chain.json')
  const compileFile = join(dir, 'compile.json')
  await writeFile(batchFile, JSON.stringify(withMutatedBlob(batch.bundle, batch.certificate.batchJournalRef)))
  await writeFile(chainFile, JSON.stringify(withMutatedBlob(chain.bundle, chain.certificate.chainJournalRef)))
  await writeFile(compileFile, JSON.stringify(withMutatedBlob(compiled.bundle, compiled.certificate.journalRef)))
  await assert.rejects(runCli(['zk', 'verify-batch', batchFile]), /ZK_PROOF_BLOB_MISMATCH/u)
  await assert.rejects(runCli(['zk', 'verify-chain', chainFile]), /ZK_PROOF_BLOB_MISMATCH/u)
  await assert.rejects(runCli(['zk', 'verify-compile', compileFile]), /ZK_PROOF_BLOB_MISMATCH/u)
})

test('5. buildSessionDeriveProofConfig validates cleanly and matches LogSessionOptions["modules"]["derive"]', async () => {
  const signer = await generateSigningKeyPair()
  const signerPubHex = bytesToHex(signer.publicKey)
  const signerId = principalOf(signerPubHex)
  const sp1: WasiProcessSp1Build = {
    format: 'chronolog-wasi-sp1-build/v1',
    modules: [BASE64_BUNDLE.certificate.executables[0].module as string],
    maxMemoryBytes: 16 * 1024 * 1024,
    compiler: 'chronolog-wasm-compiler/0.7.0',
    baseHost: ZK_SP1_BASE_HOST_REF,
    vkHash: 'aa'.repeat(32),
    stampedElfSha256: 'bb'.repeat(32),
  }
  const { claim } = await signSp1VkClaim(sp1, signerPubHex, signer.privateKey)

  const cfg = buildSessionDeriveProofConfig({
    sp1Prover: {
      url: 'http://127.0.0.1:7199/',
      bearerToken: 'tok',
      allowSp1HostImports: true,
    },
    trustedJetImages: [JET_IMAGE],
    vkAttestations: [claim],
    trustedVkSigners: [signerId],
    vkThreshold: 1,
    trustedVkBindings: { ['bb'.repeat(32)]: 'aa'.repeat(32) },
  })

  // Compile-time & runtime assignment compatibility with LogSessionOptions['modules']['derive']
  type DeriveConfig = NonNullable<NonNullable<LogSessionOptions['modules']>['derive']>
  const sessionDerive: DeriveConfig = {
    policy: { mode: 'execute' },
    ...cfg,
  }
  assert.equal(sessionDerive.sp1Prover?.url, 'http://127.0.0.1:7199')
  assert.equal(sessionDerive.sp1Prover?.allowSp1HostImports, true)
  assert.equal(sessionDerive.processProofs?.trustedJetImages?.has(JET_IMAGE), true)
  assert.equal(sessionDerive.processProofs?.trustedVkSigners !== '*' && sessionDerive.processProofs?.trustedVkSigners?.has(signerId), true)
  assert.equal(sessionDerive.processProofs?.trustedVkBindings?.get('bb'.repeat(32)), 'aa'.repeat(32))

  // Invalid config rejections
  assert.throws(() => buildSessionDeriveProofConfig({ sp1Prover: { url: 'ftp://invalid' } }), /ZK_SP1_PROVER_URL_INVALID/u)
  assert.throws(() => buildSessionDeriveProofConfig({ trustedJetImages: ['not-hex'] }), /ZK_TRUSTED_IMAGE_INVALID/u)
  assert.throws(() => buildSessionDeriveProofConfig({ trustedVkSigners: ['not-hex'] }), /ZK_TRUSTED_SIGNER_INVALID/u)
  assert.throws(() => buildSessionDeriveProofConfig({ vkThreshold: 0 }), /ZK_VK_THRESHOLD_INVALID/u)
  assert.throws(() => buildSessionDeriveProofConfig({ trustedVkBindings: { bad: 'aa'.repeat(32) } }), /ZK_VK_BINDING_INVALID/u)
})

test('6. chronolog zk check-admit accepts base64.wasm, rejects dlopen main.wasm, and gates SP1 host extensions by profile', async () => {
  const b64Path = fixturePath('zk/base64.wasm')
  const dlopenPath = fixturePath('dlopen-job/main.wasm')

  const okVerifiable = await runCli(['zk', 'check-admit', b64Path]) as { ok: boolean, profile: string }
  assert.equal(okVerifiable.ok, true)
  assert.equal(okVerifiable.profile, 'verifiable')

  const okSp1 = await runCli(['zk', 'check-admit', '--profile', 'verifiable-sp1', b64Path]) as { ok: boolean, profile: string }
  assert.equal(okSp1.ok, true)
  assert.equal(okSp1.profile, 'verifiable-sp1')

  // dlopen module rejected under both profiles
  await assert.rejects(runCli(['zk', 'check-admit', dlopenPath]), /Forbidden host import: env\.dlopen/u)
  await assert.rejects(runCli(['zk', 'check-admit', '--profile', 'verifiable-sp1', dlopenPath]), /Forbidden host import: env\.dlopen/u)

  // zk.wasm uses chronolog_proc.zk_verify: rejected by verifiable, accepted by verifiable-sp1
  await assert.rejects(runCli(['zk', 'check-admit', '--profile', 'verifiable', ZK_WASM_PATH]), /Forbidden host import: chronolog_proc\.zk_verify/u)
  const okZkSp1 = await runCli(['zk', 'check-admit', '--profile', 'verifiable-sp1', ZK_WASM_PATH]) as {
    ok: boolean
    extensionImports: string[]
  }
  assert.equal(okZkSp1.ok, true)
  assert.ok(okZkSp1.extensionImports.includes('chronolog_proc.zk_verify'))

  // Invalid profile rejected
  await assert.rejects(runCli(['zk', 'check-admit', '--profile', 'bogus', b64Path]), /ZK_ADMIT_PROFILE_INVALID/u)
})

test('7. security regressions: batch/chain/compile pinning, loadBundleBlobs hardening, proveProcess/CLI int & ref validation', async t => {
  const dir = ownedTempDir('chronolog-zk-sec-')
  t.after(() => rm(dir, { force: true, recursive: true }))

  const state: MockProverState = {
    nextProveJournals: [],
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

  // 7a. verifyProcessBatchBundle: verifierRef pinning, aggregatorVk pinning, entry trust, and disclosed output/reads digest checks
  state.nextProveJournals.push(expectedA.journal)
  const batch = await proveProcessBatchSp1(
    [{ wasmBytes: BASE64_WASM, args: ['base64'], stdin: new Uint8Array(Buffer.from('sec-test\n')) }],
    { client },
  )

  // Wrong verifierRef rejected with ZK_PROOF_FORMAT
  await assert.rejects(
    verifyProcessBatchBundle({
      ...batch.bundle,
      certificate: { ...batch.certificate, verifierRef: 'cas:sha256-' + '00'.repeat(32) },
    }),
    /ZK_PROOF_FORMAT/u,
  )

  // Untrusted aggregatorVk rejected unless explicitly trusted
  await assert.rejects(
    verifyProcessBatchBundle({
      ...batch.bundle,
      certificate: { ...batch.certificate, aggregatorVk: '11'.repeat(32) },
    }),
    /WASI_PROCESS_AGGREGATOR_UNTRUSTED/u,
  )

  // Non-object entry rejected
  await assert.rejects(
    verifyProcessBatchBundle({
      ...batch.bundle,
      certificate: { ...batch.certificate, entries: [null as unknown as typeof batch.certificate.entries[0]] },
    }),
    /WASI_PROCESS_PROOF_FORMAT/u,
  )

  // Untrusted AOT entry rejected with WASI_PROCESS_JET_UNTRUSTED
  await assert.rejects(
    verifyProcessBatchBundle(batch.bundle),
    /WASI_PROCESS_JET_UNTRUSTED/u,
  )

  // Reference entry with wrong image rejected with WASI_PROCESS_IMAGE_MISMATCH
  await assert.rejects(
    verifyProcessBatchBundle({
      ...batch.bundle,
      certificate: {
        ...batch.certificate,
        entries: [{ ...batch.certificate.entries[0]!, engine: 'reference', image: '22'.repeat(32) }],
      },
    }),
    /WASI_PROCESS_IMAGE_MISMATCH/u,
  )

  // Tampered disclosed outputRef (valid CAS blob whose digest does not match statement.outputs) rejected
  const badOutputBytes = Buffer.from(JSON.stringify({ exitCode: 0, stdout: 'forged\n', stderr: '' }))
  const badOutputRef = casRef((await putBlobDag(preCas, new Uint8Array(badOutputBytes), 'public')).hash)
  await assert.rejects(
    verifyProcessBatchBundle(
      {
        certificate: {
          ...batch.certificate,
          entries: [{ ...batch.certificate.entries[0]!, outputRef: badOutputRef }],
        },
        blobs: { ...batch.bundle.blobs, [badOutputRef]: badOutputBytes.toString('base64') },
      },
      { trustedJetImages: new Set(['ab'.repeat(32)]) },
    ),
    /WASI_PROCESS_OUTPUT_MISMATCH/u,
  )

  // Tampered disclosed readsRef (valid CAS blob whose digest does not match statement.reads) rejected
  const badReadsBytes = Buffer.from(JSON.stringify({ entries: { '/forged': null }, dirs: {}, log: [], pure: false }))
  const badReadsRef = casRef((await putBlobDag(preCas, new Uint8Array(badReadsBytes), 'public')).hash)
  await assert.rejects(
    verifyProcessBatchBundle(
      {
        certificate: {
          ...batch.certificate,
          entries: [{ ...batch.certificate.entries[0]!, readsRef: badReadsRef }],
        },
        blobs: { ...batch.bundle.blobs, [badReadsRef]: badReadsBytes.toString('base64') },
      },
      { trustedJetImages: new Set(['ab'.repeat(32)]) },
    ),
    /WASI_PROCESS_READS_MISMATCH/u,
  )

  // 7b. verifyProcessChainBundle always pins trustedStepVks to WASI_SP1_QUANTUM_VK by default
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

  // 7c. proveCompileSp1 checks stampedElfSha256 matches statement
  state.tamperCompileElfSha256 = '00'.repeat(32)
  await assert.rejects(
    proveCompileSp1({ wasmBytes: BASE64_WASM, client }),
    /ZK_COMPILE_STATEMENT_MISMATCH/u,
  )
  state.tamperCompileElfSha256 = undefined

  // 7d. loadBundleBlobs rejects invalid JSON and array blobs with ZK_PROOF_FORMAT
  await assert.rejects(verifyProcessProof('{ not valid json'), /ZK_PROOF_FORMAT/u)
  await assert.rejects(
    verifyProcessProof({ certificate: BASE64_BUNDLE.certificate, blobs: [] as unknown as Record<string, string> }),
    /ZK_PROOF_FORMAT/u,
  )

  // 7e. verifyProcessProofInProcess rejects malformed trustedJetImage (prevents argv injection)
  await assert.rejects(
    verifyProcessProofInProcess(BASE64_BUNDLE, { trustedJetImage: '--print' }),
    /ZK_TRUSTED_IMAGE_INVALID/u,
  )

  // 7f. proveProcess rejects invalid po2 and malicious prover ref output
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

  // 7g. CLI validates --fuel, --memory, --po2 as positive safe integers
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

  // 7h. CLI `check-admit` also enforces `instrumentWasmModule` (rejects invalid import signature)
  const badSigWasm = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    // type 0: () -> ()
    0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
    // import wasi_ext.sock_open with wrong signature () -> () (22 = 0x16 bytes)
    0x02, 0x16, 0x01,
    0x08, ...Buffer.from('wasi_ext'),
    0x09, ...Buffer.from('sock_open'),
    0x00, 0x00,
    // func 1 (_start): type 0
    0x03, 0x02, 0x01, 0x00,
    // memory 1 page
    0x05, 0x03, 0x01, 0x00, 0x01,
    // export _start (func 1), memory (mem 0)
    0x07, 0x13, 0x02,
    0x06, ...Buffer.from('_start'), 0x00, 0x01,
    0x06, ...Buffer.from('memory'), 0x02, 0x00,
    // code: empty body
    0x0a, 0x04, 0x01, 0x02, 0x00, 0x0b,
  ])
  assert.equal(WebAssembly.validate(badSigWasm), true)
  const badSigPath = join(dir, 'bad-sig.wasm')
  await writeFile(badSigPath, badSigWasm)
  await assert.rejects(
    runCli(['zk', 'check-admit', badSigPath]),
    /ZK_ADMIT_FAILED:WASM_ADMIT_INSTRUMENT_FAILED/u,
  )
})
