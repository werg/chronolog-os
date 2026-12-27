// SPDX-License-Identifier: MIT
// A program as a job, which stops where it waits and goes on later, as the image has its terminal programs.
import { compileWasmContinuation, WASM_COMPILE_BUDGET, wasmCompileCost } from '@chronolog/peer-session/kernel'
import { JOB_MEMORY_BYTES, jobForm } from '../wasm-os/src/program-forms.ts'

/** Refuses what every run would refuse as `wasi:module_too_complex`: a function over Chronolog's compile budget. For what an engine compiles, not for a program as it was built: nobody compiles that, and it may have atomic instructions, which are gone in every form of it. */
export function withinBudget(bytes: Uint8Array, what: string) {
  const cost = wasmCompileCost(bytes)
  if (cost !== null) throw new Error(`PROGRAM_TOO_COMPLEX: ${what}: function ${cost.functionIndex} has ${cost.locals} locals in ${cost.blocks} blocks, over ${WASM_COMPILE_BUDGET} pairs. Build it with -O2 or wasm-opt --coalesce-locals`)
}

/** The compiler refuses a job over the budget itself (`compile_cost`). */
export function jobProgram(bytes: Uint8Array, { maxMemoryBytes = JOB_MEMORY_BYTES } = {}) {
  return compileWasmContinuation(bytes, jobForm(maxMemoryBytes))
}
