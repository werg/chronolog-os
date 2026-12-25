// SPDX-License-Identifier: MIT
// Browser-safe: what programs need of the runtime beyond WASI Preview 1, and whether this one has it.
import { instrumentWasmModule } from '@chronolog/peer-session/kernel'

/**
 * POSIX process, terminal and filesystem imports granted to libchronolog-posix guests
 * (packages/wasi-posix/CONTRACT.md): what an install, the converter and the build checks accept.
 */
export const POSIX_WASI_EXT_IMPORTS = Object.freeze(
  ['dup2', 'fd_chmod', 'fd_lock', 'fd_stat', 'fork', 'path_chmod', 'path_stat', 'pipe', 'posix_spawn', 'proc_exec', 'proc_ids', 'proc_kill', 'sig_catch', 'sig_next', 'tty_get', 'tty_set', 'waitpid'])

/** What a program imports beyond WASI Preview 1, as sorted `module.name`. @param {BufferSource} bytes @returns {string[]} */
export function extensionImports(bytes) {
  return [...new Set(WebAssembly.Module.imports(new WebAssembly.Module(bytes))
    .filter(({ module }) => module !== 'wasi_snapshot_preview1').map(({ module, name }) => `${module}.${name}`))].sort()
}

/** The most parameters a runtime function takes (`wasi_ext.posix_spawn`), and one to spare. */
const MAX_PARAMS = 8
/** @type {Map<string, boolean>} */
const provided = new Map()

/**
 * Whether the Chronolog this runs on has the function, asked of its own admission check with a module
 * that only imports it. Every such function takes and returns i32; the count is what is tried.
 * @param {string} name `module.name`
 */
export function runtimeProvides(name) {
  const known = provided.get(name)
  if (known !== undefined) return known
  const dot = name.indexOf('.')
  const text = (/** @type {string} */ s) => { const bytes = [...new TextEncoder().encode(s)]; return [bytes.length, ...bytes] }
  const section = (/** @type {number} */ id, /** @type {number[]} */ body) => [id, body.length, ...body]
  let found = false
  for (let params = 0; params <= MAX_PARAMS && !found && name.length < 100; params++) {
    const probe = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
      ...section(1, [1, 0x60, params, ...Array(params).fill(0x7f), 1, 0x7f]),
      ...section(2, [1, ...text(name.slice(0, dot)), ...text(name.slice(dot + 1)), 0, 0])])
    try { instrumentWasmModule(probe, { allowWasiImports: true, allowProcImports: true }); found = true } catch { /* not with this many, or not at all */ }
  }
  provided.set(name, found)
  return found
}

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
