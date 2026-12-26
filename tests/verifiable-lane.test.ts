// SPDX-License-Identifier: MIT
// Phase 1A verifiable computing tests: verifiable Wasm admission profiles,
// 4 KiB sparse binary SHA-256 Merkle RAM root parity, direct `wasi-proc-v3`
// verifiable execution, Merkle read inclusion proofs, tamper detection, and
// salted private-input transcript commitments.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { computeMerkleRamRoot4KiB as materializerMerkleRamRoot4KiB } from '@chronolog/materializer'
import {
  ContentAddressedStore,
  MemoryBytesStore,
  WASM_COMPILE_BUDGET,
} from '@chronolog/peer-session/kernel'
import {
  admitVerifiableProgram,
  admitWasmProgram,
  assessWasmVerifiability,
  RISC0_PROVABLE_PROC_IMPORTS,
  SP1_PROVABLE_PROC_IMPORTS,
  UNPROVABLE_WASI_EXT_IMPORTS,
  VERIFIABLE_DEFAULT_MAX_MEMORY_BYTES,
  VERIFIABLE_MAX_OUTPUT_BYTES,
} from '../packages/wasm-os/src/wasm-admit.ts'
import {
  buildVerifiableTranscript,
  computeMerkleRamRoot4KiB,
  getReadInclusionProof,
  MERKLE_PAGE_BYTES,
  runVerifiableProgram,
  VERIFIABLE_RECEIPT_FORMAT,
  VERIFIABLE_TRANSCRIPT_FORMAT,
  verifyReadInclusionProof,
  verifyVerifiableTranscript,
} from '../packages/wasm-os/src/verifiable-lane.ts'

const base64Wasm = new Uint8Array(readFileSync(new URL('fixtures/zk/base64.wasm', import.meta.url)))
const dlopenWasm = new Uint8Array(readFileSync(new URL('fixtures/dlopen-job/main.wasm', import.meta.url)))

function uleb128(value: number): number[] {
  const out: number[] = []
  let v = value >>> 0
  do {
    let byte = v & 0x7f
    v >>>= 7
    if (v !== 0) byte |= 0x80
    out.push(byte)
  } while (v !== 0)
  return out
}

function wasmSection(id: number, body: readonly number[]): number[] {
  return [id, ...uleb128(body.length), ...body]
}

function wasmString(text: string): number[] {
  const bytes = [...new TextEncoder().encode(text)]
  return [...uleb128(bytes.length), ...bytes]
}

/** Construct a minimal, spec-valid Wasm binary for admission boundary tests. */
function buildMinimalWasm(options: {
  exportMemory?: boolean
  imports?: readonly { module: string; name: string; params?: readonly number[]; results?: readonly number[] }[]
  extraLocals?: number
  extraBlocks?: number
  startParams?: readonly number[]
  startResults?: readonly number[]
} = {}): Uint8Array<ArrayBuffer> {
  const {
    exportMemory = true,
    imports = [],
    extraLocals = 0,
    extraBlocks = 0,
    startParams = [],
    startResults = [],
  } = options

  // Type 0: () -> ()
  const types: { params: readonly number[]; results: readonly number[] }[] = [{ params: [], results: [] }]
  const addType = (params: readonly number[], results: readonly number[]): number => {
    if (params.length === 0 && results.length === 0) return 0
    const idx = types.length
    types.push({ params, results })
    return idx
  }
  const importTypeIndices = imports.map(imp => addType(imp.params ?? [], imp.results ?? []))
  const startTypeIndex = addType(startParams, startResults)

  const typeEntries: number[] = [...uleb128(types.length)]
  for (const t of types) {
    typeEntries.push(0x60, ...uleb128(t.params.length), ...t.params, ...uleb128(t.results.length), ...t.results)
  }

  const sections: number[] = [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...wasmSection(1, typeEntries),
  ]

  if (imports.length > 0) {
    const importEntries: number[] = [...uleb128(imports.length)]
    for (let i = 0; i < imports.length; i++) {
      const imp = imports[i]!
      importEntries.push(...wasmString(imp.module), ...wasmString(imp.name), 0x00, ...uleb128(importTypeIndices[i]!))
    }
    sections.push(...wasmSection(2, importEntries))
  }

  // Function section: 1 local function (_start)
  sections.push(...wasmSection(3, [1, ...uleb128(startTypeIndex)]))

  // Memory section: 1 page (min=1)
  if (exportMemory) {
    sections.push(...wasmSection(5, [1, 0x00, 1]))
  }

  // Export section: `_start` (func index = imports.length), optionally `memory` (mem index 0)
  const startFuncIndex = imports.length
  const exportEntries: number[] = []
  let exportCount = 1
  exportEntries.push(...wasmString('_start'), 0x00, ...uleb128(startFuncIndex))
  if (exportMemory) {
    exportCount += 1
    exportEntries.push(...wasmString('memory'), 0x02, 0)
  }
  sections.push(...wasmSection(7, [...uleb128(exportCount), ...exportEntries]))

  // Code section: body of `_start`
  const localsPart = extraLocals > 0
    ? [1, ...uleb128(extraLocals), 0x7f] // 1 group of `extraLocals` i32 locals
    : [0]
  const bodyBytes: number[] = [...localsPart]
  for (let i = 0; i < extraBlocks; i++) {
    bodyBytes.push(0x02, 0x40, 0x0b) // block (void) ... end
  }
  for (const resType of startResults) {
    if (resType === 0x7f) bodyBytes.push(0x41, 0x00) // i32.const 0
    else if (resType === 0x7e) bodyBytes.push(0x42, 0x00) // i64.const 0
    else if (resType === 0x7d) bodyBytes.push(0x43, 0, 0, 0, 0) // f32.const 0
    else if (resType === 0x7c) bodyBytes.push(0x44, 0, 0, 0, 0, 0, 0, 0, 0) // f64.const 0
  }
  bodyBytes.push(0x0b) // end function
  sections.push(...wasmSection(10, [1, ...uleb128(bodyBytes.length), ...bodyBytes]))

  const out = new Uint8Array(sections)
  assert.equal(WebAssembly.validate(out), true, 'hand-crafted test wasm must be spec-valid')
  return out
}

test('admitWasmProgram with verifiable profile accepts base64.wasm and reports risc0+sp1 provability and compileCost', async () => {
  const admitted = admitWasmProgram(base64Wasm, { profile: 'verifiable', instrument: true })
  assert.ok(admitted.verifiableReport !== null)
  assert.equal(admitted.verifiableReport.profile, 'verifiable')
  assert.deepEqual(admitted.verifiableReport.provableBy, ['risc0', 'sp1'])
  assert.equal(admitted.verifiableReport.hasExportedMemory, true)
  assert.deepEqual(admitted.verifiableReport.sp1HostImportsUsed, [])
  assert.equal(admitted.verifiableReport.maxMemoryBytes, VERIFIABLE_DEFAULT_MAX_MEMORY_BYTES)
  assert.equal(admitted.verifiableReport.compileCost.withinBudget, true)
  assert.equal(admitted.verifiableReport.compileCost.budget, WASM_COMPILE_BUDGET)
  assert.equal(admitted.verifiableReport.compileCost.cost, 0)
  assert.match(admitted.verifiableReport.moduleBlobRef, /^cas:sha256-[0-9a-f]{64}$/u)

  const asyncAdmitted = await admitVerifiableProgram(base64Wasm)
  assert.match(asyncAdmitted.verifiableReport.loweredSha256, /^[0-9a-f]{64}$/u)
  assert.equal(asyncAdmitted.verifiableReport.moduleBlobRef, admitted.verifiableReport.moduleBlobRef)

  // Non-verifiable profiles remain backward-compatible with `verifiableReport: null`.
  const posixAdmitted = admitWasmProgram(base64Wasm, { profile: 'posix' })
  assert.equal(posixAdmitted.verifiableReport, null)
  assert.equal(VERIFIABLE_MAX_OUTPUT_BYTES, 4 * 1024 * 1024)
  assert.ok(RISC0_PROVABLE_PROC_IMPORTS.includes('chronolog_proc.log_query'))
  assert.ok(SP1_PROVABLE_PROC_IMPORTS.includes('chronolog_proc.zk_verify'))
})

test('admitWasmProgram with verifiable profile rejects dlopen, missing memory, resident host imports, and over-budget compile cost', () => {
  // 1. Dynamic linking (`env.dlopen` / `env.dlsym` / `env.dlerror`) is rejected with WASM_ADMIT_UNPROVABLE_IMPORT.
  assert.throws(
    () => admitWasmProgram(dlopenWasm, { profile: 'verifiable' }),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'WASM_ADMIT_UNPROVABLE_IMPORT')
      return true
    },
  )
  assert.throws(
    () => admitWasmProgram(dlopenWasm, { profile: 'verifiable-sp1' }),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'WASM_ADMIT_UNPROVABLE_IMPORT')
      return true
    },
  )

  // 2. Module with no exported linear memory is rejected with WASM_ADMIT_MISSING_MEMORY.
  const noMemoryWasm = buildMinimalWasm({ exportMemory: false })
  assert.throws(
    () => admitWasmProgram(noMemoryWasm, { profile: 'verifiable' }),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'WASM_ADMIT_MISSING_MEMORY')
      return true
    },
  )

  // 3. Resident-only import `chronolog_proc.await_http` is rejected with WASM_ADMIT_UNPROVABLE_IMPORT.
  const residentWasm = buildMinimalWasm({
    imports: [{ module: 'chronolog_proc', name: 'await_http' }],
  })
  assert.throws(
    () => admitWasmProgram(residentWasm, { profile: 'verifiable' }),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'WASM_ADMIT_UNPROVABLE_IMPORT')
      return true
    },
  )
  assert.throws(
    () => admitWasmProgram(residentWasm, { profile: 'verifiable-sp1' }),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'WASM_ADMIT_UNPROVABLE_IMPORT')
      return true
    },
  )

  // 4. Function exceeding `WASM_COMPILE_BUDGET` (5000 locals * 3400 blocks = 17,000,000 > 16,777,216).
  const overBudgetWasm = buildMinimalWasm({ extraLocals: 5000, extraBlocks: 3400 })
  assert.throws(
    () => admitWasmProgram(overBudgetWasm, { profile: 'verifiable' }),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'WASM_ADMIT_COMPILE_BUDGET_EXCEEDED')
      return true
    },
  )
})

test('admitWasmProgram distinguishes verifiable-sp1 host imports from risc0+sp1 verifiable imports', () => {
  const zkVerifyWasm = buildMinimalWasm({
    imports: [{ module: 'chronolog_proc', name: 'zk_verify' }],
  })

  // Rejected under `verifiable`, accepted under `verifiable-sp1`.
  assert.throws(
    () => admitWasmProgram(zkVerifyWasm, { profile: 'verifiable' }),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'WASM_ADMIT_UNPROVABLE_IMPORT')
      return true
    },
  )

  const sp1Admitted = admitWasmProgram(zkVerifyWasm, { profile: 'verifiable-sp1', instrument: true })
  assert.ok(sp1Admitted.verifiableReport !== null)
  assert.equal(sp1Admitted.verifiableReport.profile, 'verifiable-sp1')
  assert.deepEqual(sp1Admitted.verifiableReport.provableBy, ['sp1'])
  assert.deepEqual(sp1Admitted.verifiableReport.sp1HostImportsUsed, ['chronolog_proc.zk_verify'])

  // RISC0-provable import `chronolog_proc.log_query` is accepted under both profiles as `['risc0', 'sp1']`.
  const logQueryWasm = buildMinimalWasm({
    imports: [{ module: 'chronolog_proc', name: 'log_query' }],
  })
  const bothAdmitted = admitWasmProgram(logQueryWasm, { profile: 'verifiable', instrument: true })
  assert.ok(bothAdmitted.verifiableReport !== null)
  assert.deepEqual(bothAdmitted.verifiableReport.provableBy, ['risc0', 'sp1'])
  assert.deepEqual(bothAdmitted.verifiableReport.sp1HostImportsUsed, [])
})

test('computeMerkleRamRoot4KiB matches @chronolog/materializer byte-for-byte across empty, 1-page, 3-page, and multi-page inputs', async () => {
  const page1NonZero = new Uint8Array(MERKLE_PAGE_BYTES)
  for (let i = 0; i < page1NonZero.length; i++) page1NonZero[i] = (i * 37 + 11) & 0xff

  const partialPage = new Uint8Array(137)
  for (let i = 0; i < partialPage.length; i++) partialPage[i] = (i + 1) & 0xff

  // 3 pages (non-power-of-two): page 0 non-zero, page 1 all-zero (sparse), page 2 non-zero.
  const threePages = new Uint8Array(3 * MERKLE_PAGE_BYTES)
  threePages[0] = 0xab
  threePages[4095] = 0xcd
  threePages[2 * MERKLE_PAGE_BYTES + 17] = 0xef

  // 9 pages + partial tail (36864 + 77 bytes): sparse gaps in pages 1, 2, 4, 6, 7.
  const multiPages = new Uint8Array(9 * MERKLE_PAGE_BYTES + 77)
  multiPages[12] = 0x42
  multiPages[3 * MERKLE_PAGE_BYTES + 500] = 0x99
  multiPages[5 * MERKLE_PAGE_BYTES] = 0x11
  multiPages[8 * MERKLE_PAGE_BYTES + 4095] = 0x7f
  multiPages[9 * MERKLE_PAGE_BYTES + 76] = 0x55

  const vectors: readonly [string, Uint8Array][] = [
    ['empty', new Uint8Array(0)],
    ['1-page-all-zero', new Uint8Array(MERKLE_PAGE_BYTES)],
    ['1-page-nonzero', page1NonZero],
    ['partial-page', partialPage],
    ['3-pages-sparse', threePages],
    ['multi-page-sparse-with-tail', multiPages],
  ]

  for (const [label, bytes] of vectors) {
    const expected = materializerMerkleRamRoot4KiB(bytes)
    const actual = await computeMerkleRamRoot4KiB(bytes)
    assert.equal(actual, expected, `Merkle RAM root mismatch on vector "${label}"`)
    assert.match(actual, /^[0-9a-f]{64}$/u)
  }
})

test('runVerifiableProgram executes base64.wasm directly, verifies transcript & inclusion proofs, and detects tampering', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const receipt = await runVerifiableProgram({
    cas,
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: 'proved in the full image',
  })

  assert.equal(receipt.format, VERIFIABLE_RECEIPT_FORMAT)
  assert.equal(receipt.assuranceTier, 'executed')
  assert.equal(receipt.transcript.format, VERIFIABLE_TRANSCRIPT_FORMAT)
  assert.equal(receipt.output.exitCode, 0)
  assert.equal(receipt.output.stdout, 'cHJvdmVkIGluIHRoZSBmdWxsIGltYWdl\n')
  assert.equal(receipt.output.stderr, '')
  assert.equal(receipt.provableOutcome, true)
  assert.deepEqual(receipt.nonProvableReasons, [])
  assert.ok(receipt.fuelUsed > 0)
  assert.deepEqual(receipt.admissionReport.provableBy, ['risc0', 'sp1'])
  assert.equal(receipt.statement.moduleRef, receipt.moduleRef)
  assert.equal(receipt.statement.readsMerkleRoot, receipt.transcript.readsMerkleRoot)
  assert.equal(receipt.statement.outputDigest, receipt.transcript.outputDigest)

  // Verify the entire transcript including caller expectations.
  const verified = await verifyVerifiableTranscript(receipt.transcript, {
    expectModuleRef: receipt.moduleRef,
    expectReadsRoot: receipt.transcript.readsMerkleRoot,
    expectOutputDigest: receipt.transcript.outputDigest,
  })
  assert.equal(verified.valid, true)
  assert.deepEqual(verified.errors, [])

  // Verify individual read inclusion proof on the observed read leaf from real execution.
  assert.ok(receipt.transcript.readLeaves.length >= 1)
  const firstLeaf = receipt.transcript.readLeaves[0]
  assert.ok(firstLeaf !== undefined)
  const proof = await getReadInclusionProof(receipt.transcript, firstLeaf.key)
  assert.ok(proof !== null)
  assert.equal(
    await verifyReadInclusionProof(receipt.transcript.readsMerkleRoot, firstLeaf.key, firstLeaf.value, proof),
    true,
  )
  assert.equal(
    await verifyReadInclusionProof(receipt.transcript.readsMerkleRoot, firstLeaf.key, 'tampered-digest', proof),
    false,
  )
  assert.equal(await getReadInclusionProof(receipt.transcript, 'entry:/does-not-exist'), null)

  // Multi-leaf transcript with entries, dirs, log queries, users, and staged writes tests deep Merkle proofs.
  const richTranscript = await buildVerifiableTranscript({
    moduleRef: receipt.moduleRef,
    envRoot: 'cas:sha256-' + 'aa'.repeat(32),
    inputs: receipt.transcript.inputs,
    reads: {
      entries: {
        '/mnt/a.txt': '11'.repeat(32),
        '/mnt/b.txt': null,
        '/mnt/c.txt': '22'.repeat(32),
      },
      dirs: {
        '/mnt': '33'.repeat(32),
      },
      log: [
        { topic: 'notes', query: { limit: 1 }, answer: '44'.repeat(32) },
      ],
      users: {
        'name:alice': '55'.repeat(32),
      },
      pure: false,
    },
    stagedWrites: {
      commands: [{ command: 'writeFile', arguments: { path: '/mnt/out.txt', base64: 'aGk=' } }],
      writes: { notes: [{ command: 'append', arguments: { text: 'ok' } }] },
    },
    output: {
      exitCode: 0,
      stdout: 'ok\n',
      stderr: '',
    },
  })
  assert.equal(richTranscript.readLeaves.length, 6)
  assert.equal((await verifyVerifiableTranscript(richTranscript)).valid, true)

  for (const leaf of richTranscript.readLeaves) {
    const leafProof = await getReadInclusionProof(richTranscript, leaf.key)
    assert.ok(leafProof !== null, `expected inclusion proof for ${leaf.key}`)
    assert.ok(leafProof.siblings.length === 3, '6 leaves -> height 3 binary Merkle tree')
    assert.equal(
      await verifyReadInclusionProof(richTranscript.readsMerkleRoot, leaf.key, leaf.value, leafProof),
      true,
    )
    // Tampering with a sibling hash must fail verification.
    const badProof = {
      ...leafProof,
      siblings: leafProof.siblings.map((s, idx) => (idx === 0 ? { ...s, hash: 'ff'.repeat(32) } : s)),
    }
    assert.equal(
      await verifyReadInclusionProof(richTranscript.readsMerkleRoot, leaf.key, leaf.value, badProof),
      false,
    )
  }

  // Tamper detection on modified reads, output, staged writes, and expectation mismatches.
  const tamperedRead = {
    ...richTranscript,
    reads: {
      ...richTranscript.reads,
      entries: { ...richTranscript.reads.entries, '/mnt/a.txt': '99'.repeat(32) },
    },
  }
  const readCheck = await verifyVerifiableTranscript(tamperedRead)
  assert.equal(readCheck.valid, false)
  assert.ok(readCheck.errors.includes('VERIFIABLE_TRANSCRIPT_READS_ROOT_MISMATCH'))

  const tamperedOutput = {
    ...receipt.transcript,
    output: {
      ...receipt.transcript.output,
      stdout: 'tampered output\n',
    },
  }
  const outputCheck = await verifyVerifiableTranscript(tamperedOutput)
  assert.equal(outputCheck.valid, false)
  assert.ok(outputCheck.errors.includes('VERIFIABLE_TRANSCRIPT_STDOUT_HASH_MISMATCH'))
  assert.ok(outputCheck.errors.includes('VERIFIABLE_TRANSCRIPT_OUTPUT_DIGEST_MISMATCH'))

  const tamperedWrites = {
    ...richTranscript,
    stagedWrites: {
      ...richTranscript.stagedWrites,
      commands: [{ command: 'writeFile', arguments: { path: '/mnt/out.txt', base64: 'YmFk' } }],
    },
  }
  const writeCheck = await verifyVerifiableTranscript(tamperedWrites)
  assert.equal(writeCheck.valid, false)
  assert.ok(writeCheck.errors.includes('VERIFIABLE_TRANSCRIPT_POST_STATE_ROOT_MISMATCH'))

  const wrongExpect = await verifyVerifiableTranscript(receipt.transcript, {
    expectModuleRef: 'cas:sha256-' + '00'.repeat(32),
    expectReadsRoot: '00'.repeat(32),
    expectOutputDigest: '00'.repeat(32),
  })
  assert.equal(wrongExpect.valid, false)
  assert.ok(wrongExpect.errors.includes('VERIFIABLE_TRANSCRIPT_EXPECT_MODULE_MISMATCH'))
  assert.ok(wrongExpect.errors.includes('VERIFIABLE_TRANSCRIPT_EXPECT_READS_ROOT_MISMATCH'))
  assert.ok(wrongExpect.errors.includes('VERIFIABLE_TRANSCRIPT_EXPECT_OUTPUT_DIGEST_MISMATCH'))
})

test('salted private-input runs produce identical outputs with different commitments across salts and deterministic commitments for the same salt', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const saltA = '11'.repeat(32)
  const saltB = '22'.repeat(32)

  const runA1 = await runVerifiableProgram({
    cas,
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: 'proved in the full image',
    saltHex: saltA,
  })
  const runA2 = await runVerifiableProgram({
    cas,
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: 'proved in the full image',
    saltHex: saltA,
  })
  const runB = await runVerifiableProgram({
    cas,
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: 'proved in the full image',
    saltHex: saltB,
  })

  // Outputs are identical across all three runs.
  assert.equal(runA1.output.stdout, 'cHJvdmVkIGluIHRoZSBmdWxsIGltYWdl\n')
  assert.equal(runA2.output.stdout, runA1.output.stdout)
  assert.equal(runB.output.stdout, runA1.output.stdout)
  assert.equal(runA1.output.exitCode, 0)
  assert.equal(runB.output.exitCode, 0)

  // Same salt -> deterministic commitments.
  assert.equal(runA1.transcript.inputDigest, runA2.transcript.inputDigest)
  assert.equal(runA1.transcript.readsMerkleRoot, runA2.transcript.readsMerkleRoot)
  assert.equal(runA1.transcript.preStateDigest, runA2.transcript.preStateDigest)
  assert.equal(runA1.transcript.postStateMerkleRoot, runA2.transcript.postStateMerkleRoot)
  assert.equal(runA1.transcript.outputDigest, runA2.transcript.outputDigest)
  assert.equal(runA1.transcript.transcriptDigest, runA2.transcript.transcriptDigest)

  // Different salts -> distinct inputDigest, readsMerkleRoot, preStateDigest, and transcriptDigest.
  assert.notEqual(runA1.transcript.inputDigest, runB.transcript.inputDigest)
  assert.notEqual(runA1.transcript.readsMerkleRoot, runB.transcript.readsMerkleRoot)
  assert.notEqual(runA1.transcript.preStateDigest, runB.transcript.preStateDigest)
  assert.notEqual(runA1.transcript.transcriptDigest, runB.transcript.transcriptDigest)

  // Both salted transcripts verify cleanly.
  assert.equal((await verifyVerifiableTranscript(runA1.transcript)).valid, true)
  assert.equal((await verifyVerifiableTranscript(runB.transcript)).valid, true)
})

test('security regressions: wasm-admit instrumentation output, allow override block, _start signature, Chronolog 0.7.0 posix/v1 imports', async () => {
  // 1. instrument: true populates `instrumented` with valid metered Wasm bytes (result.bytes, not result.wasm)
  const admitted = admitWasmProgram(base64Wasm, { profile: 'verifiable', instrument: true })
  assert.ok(admitted.instrumented instanceof Uint8Array)
  assert.ok(admitted.instrumented.byteLength > 0)
  assert.equal(WebAssembly.validate(new Uint8Array(admitted.instrumented)), true)

  const asyncAdmitted = await admitVerifiableProgram(base64Wasm)
  assert.ok(asyncAdmitted.instrumented instanceof Uint8Array)
  assert.ok(asyncAdmitted.instrumented.byteLength > 0)

  // 2. Passing `allow` alongside verifiable profiles throws WASM_ADMIT_ALLOW_INVALID
  for (const profile of ['verifiable', 'verifiable-sp1'] as const) {
    assert.throws(
      () => admitWasmProgram(base64Wasm, { profile, allow: ['env.dlopen'] }),
      (err: unknown) => (err as { code?: string }).code === 'WASM_ADMIT_ALLOW_INVALID',
    )
  }
  await assert.rejects(
    () => admitVerifiableProgram(base64Wasm, { allow: ['env.dlopen'] } as unknown as Parameters<typeof admitVerifiableProgram>[1]),
    (err: unknown) => (err as { code?: string }).code === 'WASM_ADMIT_ALLOW_INVALID',
  )

  // 3. admitVerifiableProgram always forces enforceCompileBudget: true even if bypassed via cast
  const overBudgetWasm = buildMinimalWasm({ extraLocals: 5000, extraBlocks: 3400 })
  await assert.rejects(
    () => admitVerifiableProgram(overBudgetWasm, { enforceCompileBudget: false } as unknown as Parameters<typeof admitVerifiableProgram>[1]),
    (err: unknown) => (err as { code?: string }).code === 'WASM_ADMIT_COMPILE_BUDGET_EXCEEDED',
  )

  // 4. Reject `_start` with float parameters or non-empty signature under verifiable profiles and assessWasmVerifiability
  const floatStartWasm = buildMinimalWasm({ startParams: [0x7d] }) // (f32) -> ()
  const nonEmptyStartWasm = buildMinimalWasm({ startResults: [0x7f] }) // () -> (i32)
  for (const badWasm of [floatStartWasm, nonEmptyStartWasm]) {
    assert.throws(
      () => admitWasmProgram(badWasm, { profile: 'verifiable' }),
      (err: unknown) => (err as { code?: string }).code === 'WASM_ADMIT_START_SIGNATURE_INVALID',
    )
    assert.throws(
      () => admitWasmProgram(badWasm, { profile: 'verifiable-sp1' }),
      (err: unknown) => (err as { code?: string }).code === 'WASM_ADMIT_START_SIGNATURE_INVALID',
    )
    const assessment = assessWasmVerifiability(badWasm)
    assert.equal(assessment.provable, false)
    assert.deepEqual(assessment.provableBy, [])
    assert.ok(assessment.blockers.some(b => b.includes('_start')))
  }
  const floatAssessment = assessWasmVerifiability(floatStartWasm)
  assert.ok(floatAssessment.blockers.some(b => b.includes('float')))

  // 5. Chronolog 0.7.0 posix/v1 alignment: sockets, map_shared, chmod are provable; env.dl* and resident chronolog_proc.* are not
  assert.deepEqual(UNPROVABLE_WASI_EXT_IMPORTS, [])
  const posix070Wasm = buildMinimalWasm({
    imports: [
      { module: 'wasi_ext', name: 'sock_open', params: [0x7f, 0x7f, 0x7f], results: [0x7f] },
      { module: 'wasi_ext', name: 'map_shared', params: [0x7f, 0x7f, 0x7f, 0x7f, 0x7e], results: [0x7f] },
      { module: 'wasi_ext', name: 'path_chmod', params: [0x7f, 0x7f, 0x7f, 0x7f], results: [0x7f] },
    ],
  })
  const posix070Admitted = admitWasmProgram(posix070Wasm, { profile: 'verifiable', instrument: true })
  assert.deepEqual(posix070Admitted.verifiableReport?.provableBy, ['risc0', 'sp1'])
  assert.ok(posix070Admitted.instrumented instanceof Uint8Array)
  const posix070Assess = assessWasmVerifiability(posix070Wasm)
  assert.equal(posix070Assess.provable, true)
  assert.deepEqual(posix070Assess.provableBy, ['risc0', 'sp1'])
})

test('security regressions: verifiable-lane digest bindings, inclusion proof shape/bit-position, malformed transcripts, write-leaf collision, proto safety', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const receipt = await runVerifiableProgram({
    cas,
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: 'hello',
    env: Object.defineProperty({}, '__proto__', { value: 'safe', enumerable: true, configurable: true }),
  })
  // Prototype was not polluted
  assert.equal(({} as Record<string, unknown>).polluted, undefined)

  // 1. stdoutRef / stderrRef committed into outputDigest
  const refA = 'cas:sha256-' + 'aa'.repeat(32)
  const refB = 'cas:sha256-' + 'bb'.repeat(32)
  const tWithRefA = await buildVerifiableTranscript({
    moduleRef: receipt.moduleRef,
    inputs: receipt.transcript.inputs,
    reads: { entries: {}, dirs: {}, log: [], pure: true },
    stagedWrites: { commands: [], writes: {} },
    output: { exitCode: 0, stdout: '', stderr: '', stdoutRef: refA },
  })
  const tWithRefB = await buildVerifiableTranscript({
    moduleRef: receipt.moduleRef,
    inputs: receipt.transcript.inputs,
    reads: { entries: {}, dirs: {}, log: [], pure: true },
    stagedWrites: { commands: [], writes: {} },
    output: { exitCode: 0, stdout: '', stderr: '', stdoutRef: refB },
  })
  assert.notEqual(tWithRefA.outputDigest, tWithRefB.outputDigest)
  const tamperedStdoutRef = await verifyVerifiableTranscript({
    ...tWithRefA,
    output: { ...tWithRefA.output, stdoutRef: refB },
  })
  assert.equal(tamperedStdoutRef.valid, false)
  assert.ok(tamperedStdoutRef.errors.includes('VERIFIABLE_TRANSCRIPT_OUTPUT_DIGEST_MISMATCH'))

  // 2. reads.pure committed into preStateDigest and transcriptDigest
  const tImpure = await buildVerifiableTranscript({
    moduleRef: receipt.moduleRef,
    inputs: receipt.transcript.inputs,
    reads: { entries: {}, dirs: {}, log: [], pure: false },
    stagedWrites: { commands: [], writes: {} },
    output: { exitCode: 0, stdout: '', stderr: '' },
  })
  const tPure = await buildVerifiableTranscript({
    moduleRef: receipt.moduleRef,
    inputs: receipt.transcript.inputs,
    reads: { entries: {}, dirs: {}, log: [], pure: true },
    stagedWrites: { commands: [], writes: {} },
    output: { exitCode: 0, stdout: '', stderr: '' },
  })
  assert.notEqual(tImpure.preStateDigest, tPure.preStateDigest)
  assert.notEqual(tImpure.transcriptDigest, tPure.transcriptDigest)
  const tamperedPure = await verifyVerifiableTranscript({
    ...tPure,
    reads: { ...tPure.reads, pure: false },
  })
  assert.equal(tamperedPure.valid, false)
  assert.ok(tamperedPure.errors.includes('VERIFIABLE_TRANSCRIPT_PRE_STATE_DIGEST_MISMATCH'))
  assert.ok(tamperedPure.errors.includes('VERIFIABLE_TRANSCRIPT_DIGEST_MISMATCH'))

  // 3. Invalid envRoot and invalid timeMs rejected
  await assert.rejects(
    () => buildVerifiableTranscript({
      moduleRef: receipt.moduleRef,
      envRoot: 'not-a-cas-ref',
      inputs: receipt.transcript.inputs,
      reads: { entries: {}, dirs: {}, log: [], pure: true },
      stagedWrites: { commands: [], writes: {} },
      output: { exitCode: 0, stdout: '', stderr: '' },
    }),
    (err: unknown) => (err as { code?: string }).code === 'VERIFIABLE_ENV_ROOT_INVALID',
  )
  await assert.rejects(
    () => buildVerifiableTranscript({
      moduleRef: receipt.moduleRef,
      inputs: { ...receipt.transcript.inputs, timeMs: 1.5 },
      reads: { entries: {}, dirs: {}, log: [], pure: true },
      stagedWrites: { commands: [], writes: {} },
      output: { exitCode: 0, stdout: '', stderr: '' },
    }),
    (err: unknown) => (err as { code?: string }).code === 'VERIFIABLE_TIME_INVALID',
  )

  // 4. verifyReadInclusionProof checks proof shape, depth, index/leafCount bounds, and bit-position matching
  const twoLeafTranscript = await buildVerifiableTranscript({
    moduleRef: receipt.moduleRef,
    inputs: receipt.transcript.inputs,
    reads: {
      entries: { '/a': '11'.repeat(32), '/b': '22'.repeat(32) },
      dirs: {},
      log: [],
      pure: false,
    },
    stagedWrites: { commands: [], writes: {} },
    output: { exitCode: 0, stdout: '', stderr: '' },
  })
  const proof0 = await getReadInclusionProof(twoLeafTranscript, 'entry:/a')
  assert.ok(proof0 !== null)
  assert.equal(await verifyReadInclusionProof(twoLeafTranscript.readsMerkleRoot, 'entry:/a', '11'.repeat(32), proof0), true)
  // Null / non-object proof returns false (never throws)
  assert.equal(await verifyReadInclusionProof(twoLeafTranscript.readsMerkleRoot, 'entry:/a', '11'.repeat(32), null as unknown as typeof proof0), false)
  // Wrong leafCount / depth mismatch returns false
  assert.equal(await verifyReadInclusionProof(twoLeafTranscript.readsMerkleRoot, 'entry:/a', '11'.repeat(32), { ...proof0, leafCount: 4 }), false)
  assert.equal(await verifyReadInclusionProof(twoLeafTranscript.readsMerkleRoot, 'entry:/a', '11'.repeat(32), { ...proof0, index: 2 }), false)
  // Bit-position mismatch: index=1 expects first sibling on 'left', but proof0 has sibling on 'right'
  assert.equal(await verifyReadInclusionProof(twoLeafTranscript.readsMerkleRoot, 'entry:/a', '11'.repeat(32), { ...proof0, index: 1 }), false)

  // 5. verifyVerifiableTranscript returns { valid: false, errors } on malformed/null objects without throwing TypeError
  for (const malformed of [
    null,
    'not-an-object',
    { format: VERIFIABLE_TRANSCRIPT_FORMAT, moduleRef: receipt.moduleRef, envRoot: null, saltHex: '00'.repeat(32) },
    { ...tPure, reads: null, output: null, readLeaves: 'bad' },
  ]) {
    const res = await verifyVerifiableTranscript(malformed as unknown as typeof tPure)
    assert.equal(res.valid, false)
    assert.ok(res.errors.length > 0)
  }

  // 6. Unambiguous write-leaf key encoding prevents colon-concatenation collision
  const writeTranscriptA = await buildVerifiableTranscript({
    moduleRef: receipt.moduleRef,
    inputs: receipt.transcript.inputs,
    reads: { entries: {}, dirs: {}, log: [], pure: true },
    stagedWrites: {
      commands: [],
      writes: {
        'a:0': [{ command: 'b', arguments: {} }],
      },
    },
    output: { exitCode: 0, stdout: '', stderr: '' },
  })
  const writeTranscriptB = await buildVerifiableTranscript({
    moduleRef: receipt.moduleRef,
    inputs: receipt.transcript.inputs,
    reads: { entries: {}, dirs: {}, log: [], pure: true },
    stagedWrites: {
      commands: [],
      writes: {
        a: [{ command: '0:b', arguments: {} }],
      },
    },
    output: { exitCode: 0, stdout: '', stderr: '' },
  })
  assert.notEqual(writeTranscriptA.writeLeaves[0]?.key, writeTranscriptB.writeLeaves[0]?.key)
  assert.notEqual(writeTranscriptA.postStateMerkleRoot, writeTranscriptB.postStateMerkleRoot)
})
