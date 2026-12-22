// SPDX-License-Identifier: MIT
// Browser-safe: a compile in the OS as a Chronolog build (docs/WASI_DYNAMIC_LINKING.md in
// Chronolog, "Builds as claimed derivations"), so a device can claim what its compile made and
// another can see that its own compile of the same inputs made the same bytes.
//
// A build is named by `buildKey({ format, source, profile, limits })`. For `cc` and the other
// commands of the image's Clang (CC_BUILD_FORMAT):
//   source   the sha256 of [format, argv, image, inputs]: the command's arguments as typed (the
//            command by its name), the OS image digest (it names the toolchain's bytes and its
//            headers and libraries), and every drive path the run read with what it found there,
//            by its path relative to the working directory when it is below it (the folders
//            above it left out, as where it is): a file by its
//            content reference (the bytes, not their metadata; null for an empty file), a
//            directory as one, a symlink by its target, and null for a path it looked for and did
//            not find. The driver maps the working directory out of its output
//            (-ffile-prefix-map), so the same files in another folder are the same build.
//   profile  the driver and the defaults it adds to every compile (packages/nix-autoport/clang).
//   limits   the commands' limits (CLANG_LIMITS).
// The inputs must be the run's whole drive read set: a header the source includes is an input as
// much as the source is, and a key that left one out would name two builds, so one device's honest
// result would overturn another's. Without a read set there is no key. The read set is the run's
// own (`out.reads` of Chronolog's runner), not a re-read of the files afterwards, which another
// command could have changed. The output is one file, claimed as `cas:sha256-<its sha256>`.
import { CC_COMMANDS, CLANG_LIMITS } from './clang-image.mjs'

export const CC_BUILD_FORMAT = 'chronolog-build/cc/v1'
// What packages/nix-autoport/clang/driver.c adds before the caller's arguments (paths into its
// own lib tree and the working directory aside), and to a program's link.
export const CC_DRIVER_DEFAULTS = Object.freeze([
  '-D_WASI_EMULATED_PROCESS_CLOCKS', '-D_WASI_EMULATED_MMAN', '-mexception-handling', '-mllvm', '-wasm-enable-sjlj',
  '-mllvm', '-wasm-use-legacy-eh=false', '-ffile-prefix-map=<cwd>=.', '-Qunused-arguments',
  '-Wl,-z,stack-size=8388608', '-lchronolog-posix', '-lsetjmp',
])

const hex = (/** @type {ArrayBuffer} */ bytes) => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('')
const sha256Hex = async (/** @type {string} */ text) => hex(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))

/** `path` (absolute) relative to `cwd` when it is `cwd` (`.`) or below it (`./x`), else as it is. */
/** @param {string} cwd @param {string} path */
function relativeTo(cwd, path) {
  const dir = cwd.endsWith('/') ? cwd : `${cwd}/`
  if (path === cwd || path === dir) return '.'
  return path.startsWith(dir) ? `./${path.slice(dir.length)}` : path
}

/** Whether `path` is a directory above `cwd` (`/mnt` for `/mnt/shared`): implied by `cwd` itself. */
const above = (/** @type {string} */ cwd, /** @type {string} */ path) => path !== cwd && cwd.startsWith(path.endsWith('/') ? path : `${path}/`)

/**
 * What a read found, as a build input: `[kind, contentRef]` for a file (null only when it is
 * empty, as Chronolog's read set gives it) and a directory (no content of its own), `[kind,
 * target]` for a symlink. Undefined for anything else, which names no build.
 */
/**
 * @param {unknown} value what the run found: a `DriveRead`, or null
 * @returns {[kind: string, content: string | null] | null | undefined}
 */
function inputOf(value) {
  const read = /** @type {Partial<import('./shapes.mjs').DriveRead> | null} */ (value) // every field is checked below
  if (read === null) return null
  if (typeof read !== 'object') return undefined
  const ref = read.contentRef
  if (read.kind === 'file') {
    if (typeof ref === 'string' && ref) return ['file', ref]
    return ref === null && read.size === 0 ? ['file', null] : undefined
  }
  if (read.kind === 'dir') return ref === null || ref === undefined ? ['dir', null] : undefined
  if (read.kind === 'symlink') return typeof read.target === 'string' ? ['symlink', read.target] : undefined
  return undefined
}

/**
 * The build spec of one compile, or null when it is not a build this format names: `argv` (the
 * command line's words, the first a compiler command), `cwd`, `image` (the OS image digest),
 * `reads` ({ '/mnt/…': { kind, contentRef, size, target? } | null }, the run's whole drive read set, its
 * `result.reads`) and
 * `output` (the one file it wrote, absolute). The caller turns it into a key with Chronolog's `buildKey`.
 *
 * @param {{ argv?: readonly string[] | null, cwd?: string | null, image?: string | null,
 *   reads?: Record<string, unknown> | null, output?: string | null }} run
 */
export async function ccBuildSpec({ argv, cwd, image, reads, output }) {
  const command = typeof argv?.[0] === 'string' ? argv[0].split('/').pop() ?? '' : ''
  if (!argv || !CC_COMMANDS.includes(command) || command === 'ld') return null
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || typeof image !== 'string' || !image) return null
  if (!reads || typeof reads !== 'object' || typeof output !== 'string') return null
  /** @type {[string, ReturnType<typeof inputOf>][]} */
  const inputs = []
  for (const [path, read] of Object.entries(reads)) {
    if (path === output) continue
    const input = inputOf(read)
    if (input === undefined) return null
    // The folders above the working directory are where it is, which the key leaves out.
    if (above(cwd, path) && input?.[0] === 'dir') continue
    inputs.push([relativeTo(cwd, path), input])
  }
  inputs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  const source = await sha256Hex(JSON.stringify([CC_BUILD_FORMAT, [command, ...argv.slice(1)], image, inputs]))
  return {
    format: CC_BUILD_FORMAT,
    source,
    profile: { driver: 'chronolog-cc', defaults: [...CC_DRIVER_DEFAULTS] },
    limits: { ...CLANG_LIMITS },
  }
}

/** The claimed output of a build: its one file, by its sha256. */
export const buildOutputRef = (/** @type {string} */ sha256) => `cas:sha256-${sha256}`
