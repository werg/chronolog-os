import test from 'node:test'
import assert from 'node:assert/strict'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import {
  loadCanonicalRiscvWasm,
  PersistentNativeRiscvJet,
  stepRiscvMachine,
} from '../packages/riscv-core/ts/index.mjs'
import { buildWfiTimerSleepProgram } from '../packages/linux-image/src/elf.mjs'

test('PersistentNativeRiscvJet (--daemon) produces bit-identical MerklePageFile ramRoot and UART output to canonical WASM chronolog_pages', async () => {
  const wasm = loadCanonicalRiscvWasm()
  const prog = buildWfiTimerSleepProgram(500)
  const vmgenid = new Uint8Array(16).fill(0x42)

  // 1. Canonical WASM with persistent 64 KiB `chronolog_pages` across WFI suspend -> resume
  const wasmCas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const w1 = await stepRiscvMachine(
    { profile: 'rv64gc-lp64d', maxCycles: 500, ramSize: 4 * 1024 * 1024, vmgenid, rngSeed: 77n, program: prog },
    { wasm, cas: wasmCas, ramRoot: null, usePages: true, intentId: 'parity-1', metering: 'none', sovereign: false },
  )
  assert.equal(w1.stop.kind, 'wfi')
  assert.equal(w1.stop.wakeAtMtime, 500n)
  assert.match(w1.ramRoot, /^[0-9a-f]{64}$/u)

  // Resume with ZERO program reload — code and RAM are demand-paged from `w1.ramRoot`!
  const w2 = await stepRiscvMachine(
    { profile: 'rv64gc-lp64d', maxCycles: 500, ramSize: 4 * 1024 * 1024, vmgenid, rngSeed: 77n, advanceMtime: 500n, snapshot: w1.snapshot },
    { wasm, cas: wasmCas, ramRoot: w1.ramRoot, usePages: true, intentId: 'parity-2', metering: 'none', sovereign: false },
  )
  assert.equal(w2.stop.kind, 'halted')
  assert.equal(w2.stop.exitCode, 0)
  assert.equal(new TextDecoder().decode(w2.uartOut), 'WOKE')

  // 2. Persistent long-lived native pipe-Jet (`--daemon`) committing dirty 64 KiB pages into `MerklePageFile`
  const jetCas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const jet = new PersistentNativeRiscvJet()
  try {
    await jet.init({ profile: 'rv64gc-lp64d', ramSize: 4 * 1024 * 1024, vmgenid, rngSeed: 77n })
    await jet.loadMem(0x8000_0000n, prog)
    const j1 = await jet.step({ maxCycles: 500, cas: jetCas, ramRoot: null })
    assert.equal(j1.stop.kind, 'wfi')
    assert.equal(j1.ramRoot, w1.ramRoot, 'WFI MerklePageFile ramRoot must be bit-identical between canonical WASM and native pipe-Jet')
    assert.equal(j1.ramDigest, w1.ramDigest)

    const j2 = await jet.step({ maxCycles: 500, advanceMtime: 500n, cas: jetCas, ramRoot: j1.ramRoot })
    assert.equal(j2.stop.kind, 'halted')
    assert.equal(j2.stop.exitCode, 0)
    assert.equal(new TextDecoder().decode(j2.uartOut), 'WOKE')
    assert.equal(j2.ramRoot, w2.ramRoot, 'Final MerklePageFile ramRoot must be bit-identical between canonical WASM and native pipe-Jet')
    assert.equal(j2.ramDigest, w2.ramDigest)
  } finally {
    jet.close()
  }
})
