// SPDX-License-Identifier: MIT
// Browser-safe: the OS image's preinstalled commands. `scripts/nix-autoport.mjs preinstall` converts
// a curated list of nixpkgs packages, keeps those that build, validate and pass a smoke run, and
// writes them to packages/nix-autoport/artifacts/<attr>/ with an index (preinstalled.json). Every
// new OS pins them as `/pkg/<command>` unless its creator passes its own `packages` map. Node reads
// the files from the repository (os.mjs); a page serves the same files and passes its own reader.
import { casRef, putBlobDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { putWasiToolPackage } from './wasi-package.mjs'

export const PREINSTALLED_FORMAT = 'chronolog-autoport-preinstalled/v1'

/**
 * Store the indexed commands in `cas` and return `{ command: pkgRef }`. `readFile(path)` returns the
 * bytes of `<attr>/<path>` below the artifacts directory. Commands needing the `wasm-eh-v1`
 * exception profile are included only for an OS created with it. The first package in the index to
 * claim a command name keeps it.
 */
export async function imagePackages(cas, { index, readFile, exceptions } = {}) {
  if (index?.format !== PREINSTALLED_FORMAT || !Array.isArray(index.packages)) throw new Error('PREINSTALLED_INDEX_INVALID')
  const eh = exceptions === 'wasm-eh-v1'
  const map = {}
  for (const pkg of index.packages) {
    const read = async path => {
      const bytes = await readFile(`${pkg.attr}/${path}`)
      if (!(bytes instanceof Uint8Array)) throw new Error(`PREINSTALLED_FILE_MISSING:${pkg.attr}/${path}`)
      return bytes
    }
    let libRoot = null
    if (pkg.data?.length) {
      const files = {}
      for (const path of pkg.data) files[path] = await read(path)
      libRoot = (await putTreeDag(cas, files, 'public')).ref
    }
    const blobs = new Map()
    for (const command of pkg.commands) {
      if (Object.hasOwn(map, command.name) || (command.exceptions === 'wasm-eh-v1' && !eh)) continue
      const file = command.aliasOf ?? command.name
      if (!blobs.has(file)) blobs.set(file, casRef((await putBlobDag(cas, await read(`bin/${file}`), 'public')).hash))
      map[command.name] = (await putWasiToolPackage(cas, {
        name: command.name, version: pkg.version, wasmRef: blobs.get(file), binName: command.name, libRoot,
        description: `${pkg.pname} ${pkg.version} (nixpkgs ${pkg.attr})`,
      })).ref
    }
  }
  return map
}
