// SPDX-License-Identifier: MIT
// Browser-safe: what programs need of the runtime beyond WASI Preview 1, and whether this one has it.
import { lowerWasmExceptions, lowerWasmThreads, offersCall } from '@chronolog/peer-session/kernel'

/**
 * POSIX process, thread, terminal and filesystem imports granted to libchronolog-posix guests
 * (packages/wasi-posix/CONTRACT.md): what an install, the converter and the build checks accept.
 */
export const POSIX_WASI_EXT_IMPORTS = Object.freeze(
  ['dup2', 'fd_chmod', 'fd_lock', 'fd_stat', 'fork', 'futex_wait', 'futex_wake', 'map_move', 'map_shared', 'mprotect', 'msync', 'munmap', 'path_chmod', 'path_stat', 'pipe', 'posix_spawn', 'proc_exec', 'proc_ids', 'proc_kill', 'sig_catch', 'sig_next',
    'sock_accept', 'sock_bind', 'sock_connect', 'sock_listen', 'sock_name', 'sock_open', 'sock_pair', 'sock_recv', 'sock_send', 'sock_shutdown', 'thread_exit', 'thread_interrupt', 'thread_start', 'tty_get', 'tty_set', 'waitpid'])

/**
 * The module as the runtime runs it: exceptions and threads lowered to plain Wasm. A program with threads
 * then has its own memory and imports functions only, so what checks programs looks at this form.
 * @param {Uint8Array} bytes @returns {Uint8Array<ArrayBuffer>}
 */
export const loweredProgram = bytes => /** @type {Uint8Array<ArrayBuffer>} the lowerings make no shared one */ (lowerWasmThreads(lowerWasmExceptions(bytes)))

/** What a program imports beyond WASI Preview 1, as sorted `module.name`. @param {Uint8Array} bytes @returns {string[]} */
export function extensionImports(bytes) {
  return [...new Set(WebAssembly.Module.imports(new WebAssembly.Module(loweredProgram(bytes)))
    .filter(({ module }) => module !== 'wasi_snapshot_preview1').map(({ module, name }) => `${module}.${name}`))].sort()
}

/** Whether the Chronolog this runs on has the function `name` (`module.name`). @param {string} name @returns {boolean} */
export const runtimeProvides = name => offersCall(name)

/** What a list of packages says of one this runtime cannot start. */
const NEEDS_NEWER = 'needs a newer page version'

/** Why a package with these `imports` cannot run here, or null. @param {readonly string[] | undefined} imports as its catalogue entry records them */
export const unavailableHere = imports => imports?.some(name => !runtimeProvides(name)) ? NEEDS_NEWER : null

/**
 * Refuse packages whose programs need what this runtime lacks: they would fail when started.
 * @param {Readonly<Record<string, { imports?: readonly string[] }>>} packages by name, with the `imports` their catalogue entry records
 */
export function assertRuntimeProvides(packages) {
  const lacking = Object.entries(packages).map(([name, { imports = [] }]) => ({ name, missing: imports.filter(i => !runtimeProvides(i)) })).filter(p => p.missing.length)
  if (!lacking.length) return
  throw new Error(`RUNTIME_TOO_OLD:${lacking.map(p => p.name).join(',')}: needs ${[...new Set(lacking.flatMap(p => p.missing))].sort().join(', ')}, ` +
    'which this version of Chronolog OS does not provide; update @chronolog/wasm-os')
}
