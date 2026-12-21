// SPDX-License-Identifier: MIT
import { relative, resolve } from 'node:path'
import { verifyMutations } from './mutation-runner.mjs'
import { REACTOR_WASM_PATH } from '../packages/riscv-core/ts/reactor.mjs'
import { RISCV_JET_NODE_PATH } from '../packages/riscv-core/ts/riscv-jet.mjs'

const root = resolve(import.meta.dirname, '..')
const file = 'tests/riscv-checkpoint-parity.test.mjs'
const name = 'RV64 native jet and Wasm exchange checkpoints mid-loop and charge the same after cold resume'
const mutations = [
  ['addon.step(handle, maxCycles, advanceMtime)', 'addon.step(handle, maxCycles, advanceMtime + 1)', 'warm jet checkpoint and usage'],
  ['addon.resume(handle, maxCycles)', 'addon.resume(handle, maxCycles - 1)', 'cold resume checkpoint and usage'],
  ['jitInstructions: () => addon.jitInstructions(handle)', 'jitInstructions: () => 0n', 'the Cranelift JIT retired the hot loop'],
]

export const sites = [[file, name, 'packages/riscv-core/ts/riscv-jet.mjs', mutations]]
export const inventory = 'scripts/test-riscv-mutations.inventory.json'

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  await verifyMutations({
    inputs: ['tests/riscv-snapshot-fields.mjs', 'packages/riscv-core/src/snapshot.rs',
      'packages/riscv-core/ts', 'packages/wasm-os/src/bytes.mjs',
      relative(root, REACTOR_WASM_PATH), relative(root, RISCV_JET_NODE_PATH)],
    sites,
    inventory,
  })
}
