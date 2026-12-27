// SPDX-License-Identifier: MIT
// A program as a job, which stops where it waits and goes on later, as the image has its terminal programs.
import { compileWasmContinuation, WASM_COMPILE_BUDGET, wasmCompileCost } from '@chronolog/peer-session/kernel'
import { JOB_MEMORY_BYTES, jobForm } from '../wasm-os/src/program-forms.ts'

/** Refuses what every run would refuse as `wasi:module_too_complex`: a function over Chronolog's compile budget. */
export function withinBudget(bytes: Uint8Array, what: string) {
  const cost = wasmCompileCost(bytes)
  if (cost !== null) throw new Error(`PROGRAM_TOO_COMPLEX: ${what}: function ${cost.functionIndex} has ${cost.locals} locals in ${cost.blocks} blocks, over ${WASM_COMPILE_BUDGET} pairs. Build it with -O2 or wasm-opt --coalesce-locals`)
}

/** Both the program and its job are checked: what can stop has more locals and blocks. */
export async function jobProgram(bytes: Uint8Array, { maxMemoryBytes = JOB_MEMORY_BYTES, what = 'the program' } = {}) {
  withinBudget(bytes, what)
  const program = await compileWasmContinuation(bytes, jobForm(maxMemoryBytes))
  withinBudget(program.bytes, `${what} as a job`)
  return program
}
