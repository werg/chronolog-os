// SPDX-License-Identifier: MIT
// Browser-safe: the image's C/C++ toolchain as /pkg commands. scripts/build-clang-image.ts packs
// it (packages/nix-autoport/clang) into packages/nix-autoport/artifacts/clang/ with an index
// (clang.json). Two programs serve every command:
//   bin/cc.wasm    the gcc-style driver: cc, gcc, clang, c++, g++, clang++ and ld. Each mounts the toolchain's lib
//                  tree at /pkg/<command>/lib (sysroot, Clang's resource headers, the POSIX layer).
//   bin/llvm.wasm  Clang, LLD and binutils as one program that picks its tool from argv[0]: llvm
//                  (which the driver runs), wasm-ld, ar, ranlib, nm, objdump, objcopy, strip, size
//                  and readelf.
import { casRef, putBlobDag, putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { withCasBatch } from './internal/util.ts'
import { startFiles, toolLimits } from './wasi-package.ts'

import type { ContentAddressedStore } from '@chronolog/peer-session/kernel'
export type ProgramLimits = import('./wasi-package.ts').ProgramLimits
/** `clang.json`, the index of the packed toolchain. */
export interface ClangImageIndex {
  format: string
  dir: string
  files: Record<string, unknown> // path below `dir` -> what the pack recorded of it
  limits: ProgramLimits
  llvm: string
  wasiSdk: string
  rev: string
}

export const CLANG_IMAGE_FORMAT = 'chronolog-os-clang-image/v1'
// The driver compiles C++ as c++, g++ or clang++ (or with --driver-mode=g++).
export const CC_COMMANDS = Object.freeze(['cc', 'gcc', 'clang', 'c++', 'g++', 'clang++', 'ld'])
export const LLVM_COMMANDS = Object.freeze(['llvm', 'wasm-ld', 'ar', 'ranlib', 'nm', 'objdump', 'objcopy', 'strip', 'size', 'readelf'])
// What a compile may use: a C++ compile with iostream takes about 6 G fuel, an -O2 compile of a 2,000-line C file 5 G, an amalgamated C
// library tens of G, and Clang grows its memory to about 40 MiB on those. A large C++ file with many templates takes a gigabyte and more. The index (clang.json) records them as `limits`,
// and both packages carry them (`tool.limits`), so every run of cc, of the llvm tools it starts and
// of cc started by make or pip gets them, within the OS descriptor's caps.
export const CLANG_LIMITS = Object.freeze({ maxFuel: 1_000_000_000_000, maxMemoryBytes: 2 * 1024 ** 3 })

// The packed toolchain (artifacts/clang/) is not committed: it is over 150 MB. It ships as one
// reproducible archive (a tar.zst of artifacts/clang/), fetched and checked by
// scripts/fetch-clang-image.ts: the archive by its sha256, then every file against clang.json.
export const CLANG_IMAGE_ARCHIVE = Object.freeze({
  url: 'https://github.com/werg/chronolog-os/releases/download/clang-wasi-23.1.0-dc8e0c7af9c3/clang-image-23.1.0-dc8e0c7af9c3.tar.zst',
  sha256: 'dc8e0c7af9c368516b2f0fa49e125273636b0f17e8cd3ac68b6bde819beb2fa9',
})

/**
 * Store the toolchain in `cas` and return `{ command: pkgRef }` for CC_COMMANDS and LLVM_COMMANDS.
 * `readFile(path)` returns the bytes of a path below the artifacts directory (`clang/bin/cc.wasm`).
 */
export async function clangImagePackages(cas: ContentAddressedStore, { index, readFile }: { index: ClangImageIndex, readFile: (path: string) => Uint8Array | Promise<Uint8Array> } = ({} as { index: ClangImageIndex, readFile: (path: string) => Uint8Array })): Promise<Record<string, string>> {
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
  const read = async (path: string) => {
    const bytes = await readFile(`${index.dir}/${path}`)
    if (!(bytes instanceof Uint8Array)) throw new Error(`CLANG_IMAGE_FILE_MISSING:${path}`)
    return bytes
  }
  const run = async (store: ContentAddressedStore) => {
    const libPaths = Object.keys(index.files).filter(path => path.startsWith('lib/')).sort()
    const libEntries = await Promise.all(libPaths.map(async path => [path.slice(4), await read(path)]))
    const libRoot = (await putTreeDag(store, Object.fromEntries(libEntries), 'public')).ref
    const version = String(index.llvm)
    const program = async (name: string, entry: string, commands: readonly string[], tool: { libRoot?: string, description: string }) => {
      const bytes = await read(entry)
      const { hash } = await putBlobDag(store, bytes, 'public')
      const ref = (await putPackageDag(store, {
        name, version, runtime: 'wasi-proc-v3',
        fileRefs: { [entry]: casRef(hash) }, ...(tool.libRoot === undefined ? {} : { files: startFiles(name) }),
        wasm: { entry, abi: 'wasi-proc-v3' },
        tool: { bin: Object.fromEntries(commands.map(command => [command, entry])), ...tool, limits },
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
  return withCasBatch(cas, run)
}
