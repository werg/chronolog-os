// SPDX-License-Identifier: MIT
// Browser-safe, no imports: what the OS's runtime gives programs beyond WASI Preview 1.

/**
 * The `wasi_ext` functions a command may import (packages/wasi-posix/CONTRACT.md). This is the only
 * list of them: the converter, the review of guest builds and the check before an install read it.
 * Add a function here when the Chronolog version this package needs provides it.
 */
export const WASI_EXT_IMPORTS = Object.freeze(
  ['dup2', 'fd_stat', 'path_stat', 'pipe', 'posix_spawn', 'proc_ids', 'sig_next', 'tty_get', 'tty_set', 'waitpid'])

/** The same as `module.name`, the form `validateWasiAbi` takes. */
export const WASI_EXT_GRANTS = Object.freeze(WASI_EXT_IMPORTS.map(name => `wasi_ext.${name}`))

/** What a program imports beyond WASI Preview 1, as sorted `module.name`. @param {BufferSource} bytes @returns {string[]} */
export function extensionImports(bytes) {
  return [...new Set(WebAssembly.Module.imports(new WebAssembly.Module(bytes))
    .filter(({ module }) => module !== 'wasi_snapshot_preview1').map(({ module, name }) => `${module}.${name}`))].sort()
}

/**
 * Refuse packages whose programs need what this runtime lacks: they would fail when started.
 * @param {Readonly<Record<string, { imports?: readonly string[] }>>} packages by name, with the `imports` their catalogue entry records
 */
export function assertRuntimeProvides(packages) {
  const lacking = Object.entries(packages).map(([name, { imports = [] }]) => ({ name, missing: imports.filter(i => !WASI_EXT_GRANTS.includes(i)) })).filter(p => p.missing.length)
  if (!lacking.length) return
  throw new Error(`RUNTIME_TOO_OLD:${lacking.map(p => p.name).join(',')}: needs ${[...new Set(lacking.flatMap(p => p.missing))].sort().join(', ')}, ` +
    'which this version of Chronolog OS does not provide; update @chronolog/wasm-os')
}
