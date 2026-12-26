// SPDX-License-Identifier: MIT
// Browser-safe: the image's Rust 1.90.0 toolchain as /pkg/mrustc. scripts/build-rust-image.mjs
// packs packages/nix-autoport/rust-toolchain into packages/nix-autoport/artifacts/rust/ with an
// index (rust.json):
//   bin/mrustc.wasm  mrustc compiled for wasm32-wasip1 with wasm32-wasip1 target support,
//                    #[link(wasm_import_module = "...")] codegen, and direct posix_spawn of /pkg/cc
//   lib/             precompiled Rust 1.90.0 wasm32-wasip1 stdlib sysroot (libcore, liballoc,
//                    libstd, libtest, libpanic_unwind, libpanic_abort, libcompiler_builtins, ...)
//                    mounted at /pkg/mrustc/lib
import { casRef, putBlobDag, putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { withCasBatch } from './internal/util.mjs'
import { toolLimits } from './wasi-package.mjs'

/** @import { ContentAddressedStore } from '@chronolog/peer-session/kernel' */
/** @typedef {import('./wasi-package.mjs').ProgramLimits} ProgramLimits */
/**
 * `rust.json`, the index of the packed Rust toolchain.
 * @typedef {object} RustImageIndex
 * @property {string} format
 * @property {string} dir
 * @property {Record<string, unknown>} files path below `dir` -> sha256 recorded by the pack
 * @property {ProgramLimits} limits
 * @property {string} rustc
 * @property {string} mrustcRev
 * @property {string} wasiSdk
 */

export const RUST_IMAGE_FORMAT = 'chronolog-os-rust-image/v1'
export const MRUSTC_COMMANDS = Object.freeze(['mrustc'])
export const RUST_LIMITS = Object.freeze({ maxFuel: 1_000_000_000_000, maxMemoryBytes: 2 * 1024 ** 3 })

/**
 * Store the Rust 1.90.0 toolchain in `cas` and return `{ command: pkgRef }` for MRUSTC_COMMANDS.
 * `readFile(path)` returns the bytes of a path below the artifacts directory (`rust/bin/mrustc.wasm`).
 * @param {ContentAddressedStore} cas
 * @param {{ index: RustImageIndex, readFile: (path: string) => Uint8Array | Promise<Uint8Array> }} options
 * @returns {Promise<Record<string, string>>}
 */
export async function rustImagePackages(cas, { index, readFile } = /** @type {{ index: RustImageIndex, readFile: (path: string) => Uint8Array }} */ ({})) {
  if (index?.format !== RUST_IMAGE_FORMAT || typeof index.dir !== 'string' || typeof index.files !== 'object' ||
      !index.files['bin/mrustc.wasm'] || !index.files['lib/libstd.rlib.hir']) {
    throw new Error('RUST_IMAGE_INDEX_INVALID')
  }
  let limits
  try {
    limits = toolLimits(index.limits)
  } catch {
    throw new Error('RUST_IMAGE_LIMITS_INVALID')
  }
  const read = async (/** @type {string} */ path) => {
    const bytes = await readFile(`${index.dir}/${path}`)
    if (!(bytes instanceof Uint8Array)) throw new Error(`RUST_IMAGE_FILE_MISSING:${path}`)
    return bytes
  }
  const run = async (/** @type {ContentAddressedStore} */ store) => {
    const libPaths = Object.keys(index.files).filter(path => path.startsWith('lib/')).sort()
    const libEntries = await Promise.all(libPaths.map(async path => [path.slice(4), await read(path)]))
    const libRoot = (await putTreeDag(store, Object.fromEntries(libEntries), 'public')).ref
    const version = String(index.rustc)
    const entry = 'bin/mrustc.wasm'
    const bytes = await read(entry)
    const { hash } = await putBlobDag(store, bytes, 'public')
    const ref = (await putPackageDag(store, {
      name: 'mrustc', version, runtime: 'wasi-proc-v3',
      fileRefs: { [entry]: casRef(hash) },
      wasm: { entry, abi: 'wasi-proc-v3' },
      tool: {
        bin: Object.fromEntries(MRUSTC_COMMANDS.map(command => [command, entry])),
        libRoot,
        description: `Real Rust ${version} compiler backend (mrustc ${String(index.mrustcRev).slice(0, 12)}, wasm32-wasip1 stdlib sysroot)`,
        limits,
      },
    }, 'public')).ref
    return Object.fromEntries(MRUSTC_COMMANDS.map(command => [command, ref]))
  }
  return withCasBatch(cas, run)
}
