// SPDX-License-Identifier: MIT
// What decides the forms the image's programs are prepared in, besides the program and Chronolog's compiler:
// their limits (`program-limits.ts`), and how each form is made. packages/image/prepare.ts makes the forms from
// these two modules alone, so whatever changes one stands there, and a change elsewhere prepares nothing anew.
import { wasiProcV3BuildKey, wasiProcV3BuildSource } from '@chronolog/peer-session/kernel'

import { JOB_MEMORY_BYTES } from './program-limits.ts'

export * from './program-limits.ts'

/**
 * The form tools are built in: it stops where the tool waits for another process, which one that others start has to, and
 * a run takes it wherever the tool runs.
 */
const TOOL_LOWERING = 'stopping'
const DLOPEN = [3, ...new TextEncoder().encode('env'), 6, ...new TextEncoder().encode('dlopen'), 0]

/** The form a run of this tool takes: one that loads libraries has only one, `main`. */
export function toolLowering(bytes: Uint8Array): 'main' | 'stopping' {
  let at = 8
  while (at < bytes.length) {
    const id = bytes[at++]
    let size = 0, shift = 0, byte
    do { byte = bytes[at++] ?? 0; size += (byte & 127) * 2 ** shift; shift += 7 } while (byte & 128)
    if (id === 2) {
      const dlopen0 = DLOPEN[0]!
      for (let from = at; (from = bytes.indexOf(dlopen0, from)) !== -1 && from < at + size; from++) {
        if (DLOPEN.every((b, i) => bytes[from + i] === b)) return 'main'
      }
    }
    if (id !== undefined && id >= 2) break
    at += size
  }
  return TOOL_LOWERING
}

/** The key a run asks for the build of a tool by. */
export function toolBuildKey(wasmBytes: Uint8Array, maxMemoryBytes: number) {
  const lowering = toolLowering(wasmBytes)
  return wasiProcV3BuildKey(wasiProcV3BuildSource(wasmBytes, lowering), { maxMemoryBytes, lowering })
}

/** How a job's program is made: it stops where it waits, and at the first check after its quantum's fuel, so one that never waits runs in slices too and hears signals. A step reads only the pages it touches. */
export const jobForm = (maxMemoryBytes = JOB_MEMORY_BYTES) => ({ maxMemoryBytes, allowWasi: true, residency: true, polls: 'io+fuel' as const })

/** A program that asks for its terminal, so the image has it as a job; interpreters whose prompt reads lines are named. */
const TERMINAL_INTERPRETERS = ['bc']
export function isTerminalProgram(bytes: Uint8Array<ArrayBuffer>, name: string) {
  return TERMINAL_INTERPRETERS.includes(name) ||
    WebAssembly.Module.imports(new WebAssembly.Module(bytes)).some(i => i.module === 'wasi_ext' && (i.name === 'tty_get' || i.name === 'tty_set'))
}
