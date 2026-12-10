import assert from 'node:assert/strict'
import test from 'node:test'
import { bytesToHex, decodeUtf8 } from '../packages/os-runtime/src/bytes.mjs'
import { JetRegistry } from '@chronolog/kernel'
import { runWasiProcess } from '@chronolog/materializer'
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
  assert.equal(nativeJet.profileId, 'wasi-proc-v2')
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
    // the jet reports exactly the usage the canonical path charges under the same (cooperative) metering
    const cooperative = await stepRiscvMachine(req, { wasm, jetRegistry: registry, auditMode: true })
    assert.equal(cooperative.viaJet, false)
    assert.deepEqual(accelerated.usage, cooperative.usage)
    assert.equal(registry.isQuarantined?.(nativeJet.jetId) ?? false, false)
  }

  // 3. Differential `verifyJetEquivalence`: the jet's whole `JetOutcome` (process result, usage
  //    vector, depth) equals the canonical cooperative WASI run's, for several requests
  const inputs = [50_000, 7, 0].map(maxCycles => ({
    input: { stdin: encodeStepRequest({ profile: 'rv64gc-lp64d', maxCycles, program: prog }), metering: 'cooperative', sovereign: false },
    ctx: {},
  }))
  const eq = await verifyJetEquivalence({
    jet: nativeJet,
    registry,
    canonical: async input => {
      const { usage, viaJet, ...value } = await runWasiProcess({ ...input, wasmBytes: wasm.bytes, programHash: wasm.hash, intentId: 'riscv-step', authorTimestampMs: 0, auditMode: true, maxFuel: 200_000_000, maxMemoryBytes: 128 * 1024 * 1024 })
      assert.equal(viaJet, false)
      return { value, usage, maxCallDepth: 0 }
    },
    inputs,
  })
  assert.deepEqual(eq, { ok: true, checked: inputs.length })
  // bytecode (sovereign) metering counts WASM instructions only the canonical module knows: refused
  assert.throws(() => nativeJet.invoke({ ...inputs[0].input, metering: 'bytecode' }), /NATIVE_RISCV_JET_BYTECODE_METERING/)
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
