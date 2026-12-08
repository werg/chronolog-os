import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { JetRegistry } from '@chronolog/kernel'
import { bytesToHex } from '../packages/os-runtime/src/bytes.mjs'
import {
  createNativeRiscvJet,
  defaultBootargs,
  encodeBootBundle,
  loadCanonicalRiscvWasm,
  stepRiscvMachine,
} from '../packages/riscv-core/ts/index.mjs'

const KERNEL = new URL('../artifacts/linux/Image-arm64', import.meta.url)

test('AArch64 Linux boot: canonical WASM and Native Jet are bit-identical (CPU, devices, RAM digest, UART)', { skip: !existsSync(KERNEL) && 'build Image-arm64 first (npm run build:linux:arm64)' }, async () => {
  const wasm = loadCanonicalRiscvWasm()
  const registry = new JetRegistry()
  registry.register(createNativeRiscvJet(wasm.hash))
  const req = {
    profile: 'aarch64',
    bootBundle: true,
    program: encodeBootBundle({ kernelImage: new Uint8Array(readFileSync(KERNEL)), bootargs: defaultBootargs('aarch64') }),
    ramSize: 128 * 1024 * 1024,
    maxCycles: 25_000_000,
  }
  const canonical = await stepRiscvMachine(req, { wasm, auditMode: true, maxFuel: 50_000_000_000, maxMemoryBytes: 512 * 1024 * 1024 })
  const native = await stepRiscvMachine(req, { wasm, jetRegistry: registry, auditMode: false })
  assert.equal(canonical.viaJet, false)
  assert.equal(native.viaJet, true)
  const uart = new TextDecoder().decode(native.uartOut)
  assert.match(uart, /Booting Linux on physical CPU 0x0000000000/)
  assert.match(uart, /Machine model: chronolog-arm64-virt/)
  assert.equal(native.mcycle, canonical.mcycle)
  assert.equal(native.mtime, canonical.mtime)
  assert.equal(native.ramDigest, canonical.ramDigest)
  assert.equal(bytesToHex(native.uartOut), bytesToHex(canonical.uartOut))
  assert.equal(bytesToHex(native.snapshot), bytesToHex(canonical.snapshot))
})
