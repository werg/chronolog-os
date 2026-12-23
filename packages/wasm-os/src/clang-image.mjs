// SPDX-License-Identifier: MIT
// Browser-safe: the image's C/C++ toolchain as /pkg commands. scripts/build-clang-image.mjs packs
// it (packages/nix-autoport/clang) into packages/nix-autoport/artifacts/clang/ with an index
// (clang.json). Two programs serve every command:
//   bin/cc.wasm    the gcc-style driver: cc, gcc, clang, c++, g++, clang++ and ld. Each mounts the toolchain's lib
//                  tree at /pkg/<command>/lib (sysroot, Clang's resource headers, the POSIX layer).
//   bin/llvm.wasm  Clang, LLD and binutils as one program that picks its tool from argv[0]: llvm
//                  (which the driver runs), wasm-ld, ar, ranlib, nm, objdump, objcopy, strip, size
//                  and readelf.
// Neither program uses Wasm exceptions, so both run in an OS without the wasm-eh-v1 profile. A C++
// program they build does use them, and runs where the profile is on (or as a job, which lowers them).
import { casRef, putBlobDag, putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { toolLimits } from './wasi-package.mjs'

/** @import { ContentAddressedStore } from '@chronolog/peer-session/kernel' */
/** @typedef {import('./wasi-package.mjs').ProgramLimits} ProgramLimits */
/**
 * `clang.json`, the index of the packed toolchain.
 * @typedef {object} ClangImageIndex
 * @property {string} format
 * @property {string} dir
 * @property {Record<string, unknown>} files path below `dir` -> what the pack recorded of it
 * @property {ProgramLimits} limits
 * @property {string} llvm
 * @property {string} wasiSdk
 * @property {string} rev
 */

export const CLANG_IMAGE_FORMAT = 'chronolog-os-clang-image/v1'
// The driver compiles C++ as c++, g++ or clang++ (or with --driver-mode=g++).
export const CC_COMMANDS = Object.freeze(['cc', 'gcc', 'clang', 'c++', 'g++', 'clang++', 'ld'])
export const LLVM_COMMANDS = Object.freeze(['llvm', 'wasm-ld', 'ar', 'ranlib', 'nm', 'objdump', 'objcopy', 'strip', 'size', 'readelf'])
// What a compile may use, far above an ordinary command's 64 MiB: a C++ compile with iostream
// takes about 6 G fuel, an -O2 compile of a 2,000-line C file 5 G, an amalgamated C library tens of G, and Clang grows its memory to
// about 40 MiB on those (more on larger sources). The index (clang.json) records them as `limits`,
// and both packages carry them (`tool.limits`), so every run of cc, of the llvm tools it starts and
// of cc started by make or pip gets them, within the OS descriptor's caps.
export const CLANG_LIMITS = Object.freeze({ maxFuel: 200_000_000_000, maxMemoryBytes: 256 * 1024 * 1024 })

// The packed toolchain (artifacts/clang/) is not committed: it is over 150 MB. It ships as one
// reproducible archive (a tar.zst of artifacts/clang/), fetched and checked by
// scripts/fetch-clang-image.mjs: the archive by its sha256, then every file against clang.json.
export const CLANG_IMAGE_ARCHIVE = Object.freeze({
  url: 'https://github.com/werg/chronolog-os/releases/download/clang-wasi-23.1.0-dde60ef9064c/clang-image-23.1.0-895aa2c896ad.tar.zst',
  sha256: 'dde60ef9064c219dfbc19e1416a264caafdd0b6def0d5d6a7b76e66173729f44',
})

/**
 * Store the toolchain in `cas` and return `{ command: pkgRef }` for CC_COMMANDS and LLVM_COMMANDS.
 * `readFile(path)` returns the bytes of a path below the artifacts directory (`clang/bin/cc.wasm`).
 * `builds(bytes, limits)` gives the pins of a program's prebuilt builds (`tool.builds`, made at pack
 * time: os.mjs `imageToolBuilds`), or null for none: pins only, the build bytes are not stored here.
 * @param {ContentAddressedStore} cas
 * @param {{ index: ClangImageIndex, readFile: (path: string) => Uint8Array | Promise<Uint8Array>,
 *   builds?: ((bytes: Uint8Array, limits: ProgramLimits) => Record<string, string> | null | Promise<Record<string, string> | null>) | null }} options
 * @returns {Promise<Record<string, string>>}
 */
export async function clangImagePackages(cas, { index, readFile, builds = null } = /** @type {{ index: ClangImageIndex, readFile: (path: string) => Uint8Array }} */ ({})) {
  if (index?.format !== CLANG_IMAGE_FORMAT || typeof index.dir !== 'string' || typeof index.files !== 'object' ||
      !index.files['bin/cc.wasm'] || !index.files['bin/llvm.wasm']) {
    throw new Error('CLANG_IMAGE_INDEX_INVALID')
  }
  let limits
  try {
    limits = toolLimits(index.limits)
  } catch {
    throw new Error('CLANG_IMAGE_LIMITS_INVALID')
  }
  const read = async (/** @type {string} */ path) => {
    const bytes = await readFile(`${index.dir}/${path}`)
    if (!(bytes instanceof Uint8Array)) throw new Error(`CLANG_IMAGE_FILE_MISSING:${path}`)
    return bytes
  }
  const run = async (/** @type {ContentAddressedStore} */ store) => {
    const libPaths = Object.keys(index.files).filter(path => path.startsWith('lib/')).sort()
    const libEntries = await Promise.all(libPaths.map(async path => [path.slice(4), await read(path)]))
    const libRoot = (await putTreeDag(store, Object.fromEntries(libEntries), 'public')).ref
    const version = String(index.llvm)
    /** @param {string} name @param {string} entry @param {readonly string[]} commands @param {{ libRoot?: string, description: string }} tool */
    const program = async (name, entry, commands, tool) => {
      const bytes = await read(entry)
      const { hash } = await putBlobDag(store, bytes, 'public')
      const pins = builds === null ? null : await builds(bytes, limits)
      const ref = (await putPackageDag(store, {
        name, version, runtime: 'wasi-proc-v3',
        fileRefs: { [entry]: casRef(hash) },
        wasm: { entry, abi: 'wasi-proc-v3' },
        tool: { bin: Object.fromEntries(commands.map(command => [command, entry])), ...tool, limits, ...(pins ? { builds: pins } : {}) },
      }, 'public')).ref
      return Object.fromEntries(commands.map(command => [command, ref]))
    }
    const [ccPkgs, llvmPkgs] = await Promise.all([
      program('cc', 'bin/cc.wasm', CC_COMMANDS, {
        libRoot, description: `C and C++ compiler driver (Clang ${version}, wasi-sdk ${index.wasiSdk} sysroot)`,
      }),
      program('llvm', 'bin/llvm.wasm', LLVM_COMMANDS, {
        description: `Clang, LLD and LLVM binutils ${version} (llvm-project ${String(index.rev).slice(0, 12)})`,
      }),
    ])
    return { ...ccPkgs, ...llvmPkgs }
  }
  if (typeof cas?.beginBatch !== 'function' || typeof cas?.flushBatch !== 'function') return run(cas)
  const batch = cas.beginBatch()
  const staged = new Proxy(cas, {
    get(target, prop) {
      if (prop === 'put') return (/** @type {Parameters<ContentAddressedStore['put']>} */ ...[bytes, links = [], partition = 'public', opts = {}]) => target.put(bytes, links, partition, { ...opts, staged: true })
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  try {
    const result = await run(staged)
    await cas.flushBatch(batch)
    return result
  } catch (error) {
    cas.rollbackBatch?.(batch)
    throw error
  }
}
