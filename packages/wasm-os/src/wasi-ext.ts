// SPDX-License-Identifier: MIT
// Browser-safe: what programs need of the runtime beyond WASI Preview 1, and whether this one has it.
import { lowerWasmExceptions, lowerWasmThreads, offersCall } from '@chronolog/peer-session/kernel'

/**
 * The module as the runtime runs it: exceptions and threads lowered to plain Wasm. A program with threads
 * then has its own memory and imports functions only, so what checks programs looks at this form.
 */
export const loweredProgram = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => (lowerWasmThreads(lowerWasmExceptions(bytes)) as Uint8Array<ArrayBuffer>)

/** What a program imports beyond WASI Preview 1, as sorted `module.name`. */
export function extensionImports(bytes: Uint8Array): string[] {
  return [...new Set(WebAssembly.Module.imports(new WebAssembly.Module(loweredProgram(bytes)))
    .filter(({ module }) => module !== 'wasi_snapshot_preview1').map(({ module, name }) => `${module}.${name}`))].sort()
}

const DL_IMPORTS = new Set(['env.dlopen', 'env.dlsym', 'env.dlclose', 'env.dlerror', 'env.dladdr', 'env.dl_param_counts'])

/** Whether the Chronolog this runs on has the function `name` (`module.name`). */
export const runtimeProvides = (name: string): boolean => DL_IMPORTS.has(name) || offersCall(name)

/**
 * The process, thread, socket, terminal and file calls (`wasi_ext`) that programs with libchronolog-posix may import
 * (packages/wasi-posix/CONTRACT.md): what an install, the converter and the build checks accept is what the runtime has.
 */
export const POSIX_IMPORTS: Pick<readonly string[], 'includes'> = Object.freeze({ includes: name => DL_IMPORTS.has(name) || (name.startsWith('wasi_ext.') && offersCall(name)) })

/** What a list of packages says of one this runtime cannot start. */
const NEEDS_NEWER = 'needs a newer page version'

/** Why a package with these `imports` cannot run here, or null. */
export const unavailableHere = (imports: readonly string[] | undefined) => imports?.some(name => !runtimeProvides(name)) ? NEEDS_NEWER : null

/** Refuse packages whose programs need what this runtime lacks: they would fail when started. */
export function assertRuntimeProvides(packages: Readonly<Record<string, { imports?: readonly string[] }>>) {
  const lacking = Object.entries(packages).map(([name, { imports = [] }]) => ({ name, missing: imports.filter(i => !runtimeProvides(i)) })).filter(p => p.missing.length)
  if (!lacking.length) return
  throw new Error(`RUNTIME_TOO_OLD:${lacking.map(p => p.name).join(',')}: needs ${[...new Set(lacking.flatMap(p => p.missing))].sort().join(', ')}, ` +
    'which this version of Chronolog OS does not provide; update @chronolog/wasm-os')
}
