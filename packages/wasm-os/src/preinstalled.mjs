// SPDX-License-Identifier: MIT
// Browser-safe: the OS image's preinstalled commands. `scripts/nix-autoport.mjs preinstall` converts
// a curated list of nixpkgs packages, keeps those that build, validate and pass a smoke run, and
// writes them to packages/nix-autoport/artifacts/<attr>/ with an index (preinstalled.json). Every
// new OS pins them as `/pkg/<command>` unless its creator passes its own `packages` map. Node reads
// the files from the repository (os.mjs); a page serves the same files and passes its own reader.
import { casRef, putBlobDag, putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { PYTHON_LIMITS, pythonEnv } from './jobs.mjs'
import { putWasiToolPackage, toolLimits, wasmImportNames } from './wasi-package.mjs'

export const PREINSTALLED_FORMAT = 'chronolog-autoport-preinstalled/v1'

// The limits of an image command, in its package (`tool.limits`), unless its index entry sets its
// own: the memory every command had before programs had limits of their own, and, for a program
// that cannot start others, a fuel budget well above what the image's tools use on ordinary
// inputs. A program that can start others (it imports posix_spawn: awk's system(), sed's `e`, less's
// shell escape) gets no fuel budget, because its children run within its budget: they keep their own.
export const COMMAND_MEMORY_BYTES = 64 * 1024 * 1024
export const LEAF_COMMAND_FUEL = 4_000_000_000
const SPAWN_IMPORTS = new Set(['wasi_ext.posix_spawn', 'chronolog_proc.spawn'])

/** The limits the image gives a command whose program is `bytes` (see COMMAND_MEMORY_BYTES). */
export function commandLimits(bytes) {
  const spawns = wasmImportNames(bytes).some(name => SPAWN_IMPORTS.has(name))
  return spawns ? { maxMemoryBytes: COMMAND_MEMORY_BYTES } : { maxMemoryBytes: COMMAND_MEMORY_BYTES, maxFuel: LEAF_COMMAND_FUEL }
}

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
      if (!blobs.has(file)) {
        const bytes = await read(`bin/${file}`)
        blobs.set(file, { ref: casRef((await putBlobDag(cas, bytes, 'public')).hash), limits: commandLimits(bytes) })
      }
      const { ref, limits } = blobs.get(file)
      map[command.name] = (await putWasiToolPackage(cas, {
        name: command.name, version: pkg.version, wasmRef: ref, binName: command.name, libRoot,
        description: `${pkg.pname} ${pkg.version} (nixpkgs ${pkg.attr})`,
        limits: command.limits !== undefined ? toolLimits(command.limits) : limits,
      })).ref
    }
  }
  return map
}

// The image's Python: one interpreter at /pkg/python3 (also run as `python` and `py`) and the pinned
// pure libraries at /pkg/<name>/lib. `scripts/build-python-image.mjs` writes it to
// packages/nix-autoport/artifacts/python3/ (the slot: bin/python3.wasm, lib/python3.13/, LICENSE)
// and artifacts/python-libs/<name>/lib/, and the wheelhouse to artifacts/python-wheels/ (mounted
// at /pkg/wheels, pip's offline source), with this index (python.json) naming every file and its
// sha256. Any interpreter laid out the same way fills the slot.
export const PYTHON_IMAGE_FORMAT = 'chronolog-os-python-image/v1'
export const PYTHON_COMMANDS = Object.freeze(['python3', 'python', 'py'])

/**
 * Store the image's Python in `cas` and return `{ mount: pkgRef }`: the interpreter under each of
 * PYTHON_COMMANDS, each library under its name, and the wheelhouse, if any, as `wheels`. `readFile(path)` reads below the artifacts
 * directory. An interpreter that needs the `wasm-eh-v1` profile is left out of an OS without it.
 */
export async function pythonImagePackages(cas, { index, readFile, exceptions } = {}) {
  if (index?.format !== PYTHON_IMAGE_FORMAT || typeof index.python?.files !== 'object' || !Array.isArray(index.libraries)) {
    throw new Error('PYTHON_IMAGE_INDEX_INVALID')
  }
  const read = async (dir, path) => {
    const bytes = await readFile(`${dir}/${path}`)
    if (!(bytes instanceof Uint8Array)) throw new Error(`PYTHON_IMAGE_FILE_MISSING:${dir}/${path}`)
    return bytes
  }
  const libTree = async ({ dir, files }) => {
    const tree = {}
    for (const path of Object.keys(files).sort()) if (path.startsWith('lib/')) tree[path.slice(4)] = await read(dir, path)
    return (await putTreeDag(cas, tree, 'public')).ref
  }
  const map = {}
  for (const lib of index.libraries) {
    map[lib.name] = (await putPackageDag(cas, {
      name: lib.name, version: lib.version, runtime: 'wasi-proc-v3',
      files: { 'manifest.json': JSON.stringify({ format: 'chronolog-lib-tree/v1', name: lib.name, version: lib.version }) },
      tool: { libRoot: await libTree(lib), description: `Python library ${lib.name} ${lib.version} mounted at /pkg/${lib.name}/lib` },
    }, 'public')).ref
  }
  // The wheelhouse at /pkg/wheels, as DX12 builds it: wheels, their .metadata and the simple/
  // pages. pip finds the wheels there before it asks PyPI (chronolog_pip).
  if (index.wheelhouse !== undefined) {
    const paths = typeof index.wheelhouse?.files === 'object' ? Object.keys(index.wheelhouse.files) : null
    if (paths === null || !paths.includes('wheelhouse.json') ||
        paths.some(path => path.split('/').some(part => part === '' || part === '.' || part === '..'))) {
      throw new Error('PYTHON_IMAGE_INDEX_INVALID')
    }
    const wheels = {}
    for (const path of paths.sort()) wheels[path] = await read(index.wheelhouse.dir, path)
    map.wheels = (await putTreeDag(cas, wheels, 'public')).ref
  }
  const python = index.python
  if (python.exceptions === 'wasm-eh-v1' && exceptions !== 'wasm-eh-v1') return map
  const entry = 'bin/python3.wasm'
  const ref = (await putPackageDag(cas, {
    name: 'python3', version: python.version, runtime: 'wasi-proc-v3',
    files: { [entry]: await read(python.dir, entry), ...(python.files.LICENSE && { LICENSE: await read(python.dir, 'LICENSE') }),
      // C headers (a dynamic image's), at /pkg/python3/include where sysconfig looks for them.
      ...Object.fromEntries(await Promise.all(Object.keys(python.files).filter(path => path.startsWith('include/')).sort()
        .map(async path => [path, await read(python.dir, path)]))) },
    wasm: { entry, abi: 'wasi-proc-v3' },
    tool: {
      bin: Object.fromEntries(PYTHON_COMMANDS.map(name => [name, entry])),
      libRoot: await libTree(python),
      description: `CPython ${python.version} (${python.source?.kind ?? 'image'})`,
      env: pythonEnv(),
      // Its children (pip's compiler, subprocess) run within its fuel budget, and keep their own.
      limits: toolLimits(python.limits ?? PYTHON_LIMITS),
    },
  }, 'public')).ref
  for (const name of PYTHON_COMMANDS) map[name] = ref
  return map
}
