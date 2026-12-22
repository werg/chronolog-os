// SPDX-License-Identifier: MIT
// Fixed, explicit boot inputs shared by the real-user continuation experiments.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function automaticUserConfiguration(prepared, work, execution, {
  bootTaskAddress = /** @type {number | null} null: the guest reports it */ (403520), guestSliceFuel = 64, panicOnWarn = false,
} = {}) {
  const original = new WebAssembly.Module(prepared.sourceKernel)
  const custom = name => {
    const found = WebAssembly.Module.customSections(original, name)
    assert.equal(found.length, 1)
    return new Uint8Array(found[0])
  }
  const { read_wasm_memories } = await import(pathToFileURL(join(work, 'runtime/kernel/dist/wasm_binary.js')).href)
  const { generate_devicetree } = await import(pathToFileURL(join(work, 'runtime/kernel/dist/devicetree.js')).href)
  const memoryTypes = read_wasm_memories(prepared.sourceKernel)
  const modulePages = Number(memoryTypes.imports[0].type.minimum)
  const initcpioAddress = modulePages * 65_536
  const maximumPages = prepared.programs.kernel.maxMemoryBytes / 65_536
  const sections = JSON.parse(new TextDecoder().decode(custom('.linux.sections')))
  const boot = {
    initialPages: modulePages + Math.ceil(prepared.initcpio.length / 65_536), maximumPages,
    initcpioAddress, initcpio: prepared.initcpio, initramfs: custom('.linux.initramfs'), bootTaskAddress,
    userInitializerAddress: prepared.manifest.fixture?.userInitializerAddress ?? 1412,
    ...(prepared.manifest.fixture?.replacementInitializerAddress === undefined ? {} : {
      replacementInitializerAddress: prepared.manifest.fixture.replacementInitializerAddress,
    }),
    guestSliceFuel,
    clock: { epochNs: 1_000_000_000n, incrementPerReadNs: 1_000_000n },
    deviceTree: generate_devicetree({
      '#address-cells': 1, '#size-cells': 1,
      chosen: { 'rng-seed': new Uint8Array(64).fill(0x5a),
        bootargs: `console=hvc0 rdinit=/init panic=-1${panicOnWarn ? ' panic_on_warn=1' : ''}`,
        ncpus: 1, sections, 'linux,initrd-start': initcpioAddress, 'linux,initrd-end': initcpioAddress + prepared.initcpio.length },
      aliases: {}, memory: { device_type: 'memory', reg: [0, maximumPages * 65_536] },
      'reserved-memory': { '#address-cells': 1, '#size-cells': 1, ranges: undefined },
    }, { memory_reservations: [{ address: initcpioAddress, size: prepared.initcpio.length }] }),
  }
  return { programs: prepared.programs, boot, ...(execution ? { execution } : {}) }
}
