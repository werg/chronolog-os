// SPDX-License-Identifier: MIT
// The limits of the image's programs, in a module that imports nothing: a page reads them before it shows
// anything, and must not load the session for them (tests/page-static-imports.test.ts). `program-forms.ts`
// has how each form is made, and gives these too; `packages/image` prepares anew when either changes.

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
