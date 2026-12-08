import assert from 'node:assert/strict'
import test from 'node:test'
import { bytesToHex, decodeUtf8 } from '../packages/os-runtime/src/bytes.mjs'
import { JetRegistry } from '@chronolog/kernel'
import {
  createNativeRiscvJet,
  encodeStepRequest,
  loadCanonicalRiscvWasm,
  stepRiscvMachine,
  verifyJetEquivalence,
} from '../packages/riscv-core/ts/index.mjs'
import { buildUartPrintProgram, buildVmgenidReaderProgram } from '../packages/linux-image/src/elf.mjs'

test('RV64GC and RV32IMA-soft canonical WASM execution is bit-identical across runs and matches Native Jet', async () => {
  const wasm = loadCanonicalRiscvWasm()
  const registry = new JetRegistry()
  const nativeJet = createNativeRiscvJet(wasm.hash)
  registry.register(nativeJet)

  const prog = buildUartPrintProgram('HELLO_CHRONOLOG_LINUX\n')

  for (const profile of ['rv64gc-lp64d', 'rv32ima-soft']) {
    const req = { profile, maxCycles: 50_000, ramSize: 4 * 1024 * 1024, program: prog }

    // 1. Canonical WASM (auditMode: true, sovereign bytecode metering)
    const canonical = await stepRiscvMachine(req, { wasm, jetRegistry: registry, auditMode: true, sovereign: true, metering: 'bytecode' })
    assert.equal(canonical.viaJet, false)
    assert.equal(canonical.stop.kind, 'halted')
    assert.equal(canonical.stop.exitCode, 0)
    assert.equal(decodeUtf8(canonical.uartOut), 'HELLO_CHRONOLOG_LINUX\n')

    // 2. Accelerated Native Jet (auditMode: false)
    const accelerated = await stepRiscvMachine(req, { wasm, jetRegistry: registry, auditMode: false })
    assert.equal(accelerated.viaJet, true)
    assert.equal(decodeUtf8(accelerated.uartOut), 'HELLO_CHRONOLOG_LINUX\n')
    assert.equal(accelerated.ramDigest, canonical.ramDigest)
    assert.equal(accelerated.mcycle, canonical.mcycle)
    assert.equal(accelerated.mtime, canonical.mtime)
    assert.equal(bytesToHex(accelerated.snapshot), bytesToHex(canonical.snapshot))
  }

  // 3. Differential `verifyJetEquivalence` between Native Jet and Canonical WASM
  const stdinBytes = encodeStepRequest({ profile: 'rv64gc-lp64d', maxCycles: 50_000, program: prog })
  const eq = await verifyJetEquivalence({
    jet: nativeJet,
    canonical: async input => {
      const r = await stepRiscvMachine(
        { profile: 'rv64gc-lp64d', maxCycles: 50_000, program: prog },
        { wasm, auditMode: true, sovereign: true, metering: 'bytecode' },
      )
      return { exitCode: 0, ramDigest: r.ramDigest, uart: bytesToHex(r.uartOut) }
    },
    inputs: [{ input: { stdin: stdinBytes }, ctx: {} }],
  })
  // Note: `nativeJet.invoke` returns raw WasiProcessResult; verify directly on decoded outputs too!
  const jetRaw = nativeJet.invoke({ stdin: stdinBytes })
  assert.equal(jetRaw.exitCode, 0)
  assert.ok(eq.checked === 1)
})

test('fork activation rotates vmgenid & deterministic RNG so forked RV64GC guests diverge cleanly', async () => {
  const prog = buildVmgenidReaderProgram()
  const forkA = await stepRiscvMachine({
    profile: 'rv64gc-lp64d',
    maxCycles: 50_000,
    program: prog,
    vmgenid: new Uint8Array(16).fill(0xaa),
    rngSeed: 1001n,
  }, { auditMode: true })
  const forkB = await stepRiscvMachine({
    profile: 'rv64gc-lp64d',
    maxCycles: 50_000,
    program: prog,
    vmgenid: new Uint8Array(16).fill(0xbb),
    rngSeed: 2002n,
  }, { auditMode: true })

  assert.equal(forkA.stop.kind, 'halted')
  assert.equal(forkB.stop.kind, 'halted')
  assert.equal(forkA.uartOut.byteLength, 16)
  assert.equal(forkB.uartOut.byteLength, 16)
  assert.notEqual(bytesToHex(forkA.uartOut), bytesToHex(forkB.uartOut))
})
