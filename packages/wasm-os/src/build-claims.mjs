// SPDX-License-Identifier: MIT
// Browser-safe: a compile in the OS as a Chronolog build (docs/WASI_DYNAMIC_LINKING.md in
// Chronolog, "Builds as claimed derivations"), so a device can claim what its compile made and
// another can see that its own compile of the same inputs made the same bytes.
//
// A build is named by `buildKey({ format, source, profile, limits })`. For `cc` and the other
// commands of the image's Clang (CC_BUILD_FORMAT):
//   source   the sha256 of [format, argv, image, inputs]: the command's arguments as typed (the
//            command by its name), the OS image digest (it names the toolchain's bytes and its
//            headers and libraries), and every drive path the run read with what it found there
//            (its kind and content reference: the bytes, not their metadata; null for a path it
//            looked for and did not find), by its path relative to the working directory when it
//            is below it. The driver maps the working directory out of its output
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

const hex = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('')
const sha256Hex = async text => hex(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))

/** `path` (absolute) relative to `cwd` when it is below it (`./x`), else as it is. */
function relativeTo(cwd, path) {
  const dir = cwd.endsWith('/') ? cwd : `${cwd}/`
  return path.startsWith(dir) ? `./${path.slice(dir.length)}` : path
}

/**
 * The build spec of one compile, or null when it is not a build this format names: `argv` (the
 * command line's words, the first a compiler command), `cwd`, `image` (the OS image digest),
 * `reads` ({ absolutePath: { kind, contentRef, size } | null }, the run's whole drive read set) and
 * `output` (the one file it wrote, absolute). The caller turns it into a key with Chronolog's `buildKey`.
 */
export async function ccBuildSpec({ argv, cwd, image, reads, output }) {
  const command = typeof argv?.[0] === 'string' ? argv[0].split('/').pop() : null
  if (!CC_COMMANDS.includes(command) || command === 'ld') return null
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || typeof image !== 'string' || !image) return null
  if (!reads || typeof reads !== 'object' || typeof output !== 'string') return null
  const inputs = []
  for (const [path, read] of Object.entries(reads)) {
    if (path === output) continue
    if (read !== null && (typeof read?.kind !== 'string' || typeof read.contentRef !== 'string' || !read.contentRef)) return null
    inputs.push([relativeTo(cwd, path), read === null ? null : [read.kind, read.contentRef]])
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
export const buildOutputRef = sha256 => `cas:sha256-${sha256}`
