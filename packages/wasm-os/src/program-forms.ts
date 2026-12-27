// SPDX-License-Identifier: MIT
// What decides the forms the image's programs are prepared in, besides the program and Chronolog's compiler:
// their limits, and how each form is made. packages/image/prepare.ts makes the forms from this module alone, so
// whatever changes one stands here, and a change elsewhere prepares nothing anew.
import { wasiProcV3BuildKey, wasiProcV3BuildSource } from '@chronolog/peer-session/kernel'

/** The memory of a job, where its program has no limit of its own. */
export const JOB_MEMORY_BYTES = 64 * 1024 * 1024

// The limits of an image command, in its package (`tool.limits`), unless its index entry sets its
// own: memory, of which a program takes what it uses, and, for a program that cannot start others, a fuel budget well above what the image's tools use on ordinary
// inputs. A program that can start others (it imports posix_spawn: awk's system(), sed's `e`, less's
// shell escape) gets no fuel budget, because its children run within its budget: they keep their own.
export const COMMAND_MEMORY_BYTES = 1024 ** 3
export const LEAF_COMMAND_FUEL = 100_000_000_000

/**
 * The budget of one input to a CPython process: a job's line, the kernel's cell, and in either the
 * start before it. CPython needs about 3 billion to start and run a cell, and
 * importing IPython 4 to 5.6 billion (DX9). pip is heavier: `pip list` takes 3.2
 * billion and installing two small wheels from the wheelhouse, with list, uninstall and freeze,
 * 6.3 billion (DX8e), more with the IPython start before it. Installing numpy and pandas takes 25 billion,
 * and one product of two 2000 by 2000 matrices 43 billion: vector code uses some 30 billion a second.
 */
export const PYTHON_FUEL = 256_000_000_000
/**
 * The limits of the image's CPython package (`tool.limits`), for every run of python3, pip and
 * their children: room for pip's builds, which start the C compiler within this fuel budget.
 */
export const PYTHON_LIMITS = Object.freeze({ maxMemoryBytes: 2 * 1024 ** 3, maxFuel: PYTHON_FUEL })

/** The limits of the image's Node.js. Memory that a program does not use costs nothing. TypeScript needs over 100 MiB for the smallest program. */
export const NODE_LIMITS = Object.freeze({ maxMemoryBytes: 2 * 1024 ** 3 })

/** The limits of the image's Bun. */
export const BUN_LIMITS = Object.freeze({ maxMemoryBytes: 2 * 1024 ** 3 })

// The shell's own memory, of which it takes what it uses: `tar`, `sort` and others are part of it. It has no fuel budget of its own: every command it starts runs within it.
// With it every OS run has a limited program, which Chronolog proves once its process proofs
// commit packages' limits (upstream DX20).
export const SHELL_LIMITS = Object.freeze({ maxMemoryBytes: 1024 ** 3 })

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
