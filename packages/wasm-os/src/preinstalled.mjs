// SPDX-License-Identifier: MIT
// Browser-safe: the OS image's preinstalled commands. `scripts/nix-autoport.mjs preinstall` converts
// a curated list of nixpkgs packages, keeps those that build, validate and pass a smoke run, and
// writes them to packages/nix-autoport/artifacts/<attr>/ with an index (preinstalled.json). Every
// new OS pins them as `/pkg/<command>` unless its creator passes its own `packages` map. Node reads
// the files from the repository (os.mjs); a page serves the same files and passes its own reader.
import { casRef, encodeTreeNode, putBlobDag, putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { PYTHON_LIMITS, pythonEnv } from './jobs.mjs'
import { pinnedWasiToolBuilds, putWasiToolPackage, toolLimits, wasmImportNames } from './wasi-package.mjs'

/** @import { ContentAddressedStore } from '@chronolog/peer-session/kernel' */
/** @import { ProgramLimits, ToolBuildsIndex } from './wasi-package.mjs' */
/** @typedef {(path: string) => Uint8Array | Promise<Uint8Array>} ImageReader the bytes of a path below the artifacts directory */
/** @typedef {((deflated: Uint8Array, size: number) => Uint8Array | ArrayBuffer) | null} InflateRaw */
/** @typedef {{ name: string, aliasOf?: string, limits?: ProgramLimits }} PreinstalledCommand */
/** @typedef {{ attr: string, pname: string, version: string, data?: string[], commands: PreinstalledCommand[] }} PreinstalledPackage */
/** @typedef {{ format: string, packages: PreinstalledPackage[] }} PreinstalledIndex `preinstalled.json` */
/** @typedef {{ dir: string, files: Record<string, string>, source?: { kind?: string } & Record<string, unknown> }} ImageSlot files: path below `dir` -> sha256 */
/** @typedef {{ dir: string, maxMemoryBytes: number, programs: Record<string, { root: string }> }} PythonBuilds */
/**
 * `python.json`, the index of the image's Python.
 * @typedef {object} PythonImageIndex
 * @property {string} format
 * @property {ImageSlot & { version: string, limits?: ProgramLimits, linking?: string, source?: { kind?: string } }} python
 * @property {(ImageSlot & { name: string, version: string })[]} libraries
 * @property {ImageSlot} [wheelhouse]
 * @property {PythonBuilds} [builds] one-shot builds
 * @property {ImageSlot & { programs: PythonBuilds['programs'] }} [jobBuilds] the extension modules' builds for a Python job
 */

export const PREINSTALLED_FORMAT = 'chronolog-autoport-preinstalled/v1'
const HEX64 = /^[0-9a-f]{64}$/u

// The limits of an image command, in its package (`tool.limits`), unless its index entry sets its
// own: memory, of which a program takes what it uses, and, for a program that cannot start others, a fuel budget well above what the image's tools use on ordinary
// inputs. A program that can start others (it imports posix_spawn: awk's system(), sed's `e`, less's
// shell escape) gets no fuel budget, because its children run within its budget: they keep their own.
export const COMMAND_MEMORY_BYTES = 1024 ** 3
export const LEAF_COMMAND_FUEL = 100_000_000_000
const SPAWN_IMPORTS = new Set(['wasi_ext.posix_spawn', 'chronolog_proc.spawn'])

/** The limits the image gives a command whose program is `bytes` (see COMMAND_MEMORY_BYTES). */
export function commandLimits(/** @type {Uint8Array} */ bytes) {
  const spawns = wasmImportNames(bytes).some(name => SPAWN_IMPORTS.has(name))
  return spawns ? { maxMemoryBytes: COMMAND_MEMORY_BYTES } : { maxMemoryBytes: COMMAND_MEMORY_BYTES, maxFuel: LEAF_COMMAND_FUEL }
}

const PAGE_CONCURRENCY = 24

/**
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function mapBounded(items, limit, fn) {
  /** @type {R[]} */
  const out = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }))
  return out
}

/**
 * Stage CAS writes inside a single `beginBatch()`/`flushBatch()` transaction when `cas` supports
 * batching, avoiding per-blob persistence round trips while keeping identical CAS hashes.
 */
/**
 * @template R
 * @param {ContentAddressedStore} cas
 * @param {(store: ContentAddressedStore) => Promise<R>} fn
 * @returns {Promise<R>}
 */
async function withCasBatch(cas, fn) {
  if (typeof cas?.beginBatch !== 'function' || typeof cas?.flushBatch !== 'function') return fn(cas)
  const batch = cas.beginBatch()
  const staged = new Proxy(cas, {
    get(target, prop) {
      if (prop === 'put') return (/** @type {Parameters<ContentAddressedStore['put']>} */ ...[bytes, links = [], partition = 'public', opts = {}]) => target.put(bytes, links, partition, { ...opts, staged: true })
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  try {
    const result = await fn(staged)
    await cas.flushBatch(batch)
    return result
  } catch (error) {
    cas.rollbackBatch?.(batch)
    throw error
  }
}

/**
 * Store one package converted from nixpkgs: a `chronolog-pkg/v1` for each of its commands that
 * `include` accepts (all of them by default), sharing the data tree and, for an alias, the program.
 * The one way a conversion becomes packages, so the OS image, the catalogue (nix-catalogue.mjs) and
 * a conversion on this machine give a command the same ref. `read(path)` returns a file of the
 * package: `share/...` (`pkg.data`) and `bin/<command>`.
 * @param {ContentAddressedStore} cas
 * @param {PreinstalledPackage} pkg
 * @param {ImageReader} read
 * @param {(command: PreinstalledCommand) => boolean} [include]
 * @param {{ toolBuilds?: ToolBuildsIndex | null }} [options]
 * @returns {Promise<{ commands: Record<string, string>, libRoot: string | null }>} the ref of each command
 */
export async function putConvertedPackage(cas, pkg, read, include = () => true, { toolBuilds = null } = {}) {
  const wanted = pkg.commands.filter(include)
  /** @type {Record<string, string>} */
  const commands = {}
  if (!wanted.length) return { commands, libRoot: null }
  /** @type {string | null} */
  let libRoot = null
  if (pkg.data?.length) {
    const loaded = await mapBounded(pkg.data, PAGE_CONCURRENCY, async path => /** @type {const} */ ([path, await read(path)]))
    libRoot = (await putTreeDag(cas, Object.fromEntries(loaded), 'public')).ref
  }
  /** @type {Map<string, { ref: string, bytes: Uint8Array, limits: ProgramLimits }>} */
  const programs = new Map()
  for (const command of wanted) {
    const file = command.aliasOf ?? command.name
    if (!programs.has(file)) {
      const bytes = await read(`bin/${file}`)
      programs.set(file, { ref: casRef((await putBlobDag(cas, bytes, 'public')).hash), bytes, limits: commandLimits(bytes) })
    }
    const { ref, bytes, limits } = /** @type {{ ref: string, bytes: Uint8Array, limits: ProgramLimits }} */ (programs.get(file)) // set above
    const finalLimits = command.limits !== undefined ? toolLimits(command.limits) : limits
    const builds = toolBuilds && typeof finalLimits.maxMemoryBytes === 'number'
      ? await pinnedWasiToolBuilds(toolBuilds, bytes, { maxMemoryBytes: finalLimits.maxMemoryBytes })
      : null
    commands[command.name] = (await putWasiToolPackage(cas, {
      name: command.name, version: pkg.version, wasmRef: ref, binName: command.name, libRoot,
      description: `${pkg.pname} ${pkg.version} (nixpkgs ${pkg.attr})`,
      limits: finalLimits,
      builds,
    })).ref
  }
  return { commands, libRoot }
}

/**
 * Store the indexed commands in `cas` and return `{ command: pkgRef }`. `readFile(path)` returns the
 * bytes of `<attr>/<path>` below the artifacts directory. The first package in the index to claim a
 * command name keeps it.
 * @param {ContentAddressedStore} cas
 * @param {{ index: PreinstalledIndex, readFile: ImageReader, toolBuilds?: ToolBuildsIndex | null }} options
 * @returns {Promise<Record<string, string>>}
 */
export async function imagePackages(cas, { index, readFile, toolBuilds = null } = /** @type {{ index: PreinstalledIndex, readFile: ImageReader, toolBuilds?: ToolBuildsIndex | null }} */ ({})) {
  if (index?.format !== PREINSTALLED_FORMAT || !Array.isArray(index.packages)) throw new Error('PREINSTALLED_INDEX_INVALID')
  return withCasBatch(cas, async store => {
    /** @type {Record<string, string>} */
    const map = {}
    for (const pkg of index.packages) {
      const read = async (/** @type {string} */ path) => {
        const bytes = await readFile(`${pkg.attr}/${path}`)
        if (!(bytes instanceof Uint8Array)) throw new Error(`PREINSTALLED_FILE_MISSING:${pkg.attr}/${path}`)
        return bytes
      }
      const stored = await putConvertedPackage(store, pkg, read, command => !Object.hasOwn(map, command.name), { toolBuilds })
      Object.assign(map, stored.commands)
    }
    return map
  })
}

// The image's Python: one interpreter at /pkg/python3 (also run as `python` and `py`) and the pinned
// pure libraries at /pkg/<name>/lib. `scripts/build-python-image.mjs` writes it to
// packages/nix-autoport/artifacts/python3/ (the slot: bin/python3.wasm, lib/python3.13/, LICENSE)
// and artifacts/python-libs/<name>/lib/, and the wheelhouse to artifacts/python-wheels/ (mounted
// at /pkg/wheels, pip's offline source), with this index (python.json) naming every file and its
// sha256. Any interpreter laid out the same way fills the slot.
export const PYTHON_IMAGE_FORMAT = 'chronolog-os-python-image/v1'
/** The mount of the wheelhouse's wheels unpacked: /pkg/wheel-files/<wheel file>/<path in the wheel>. */
export const WHEEL_FILES = 'wheel-files'
export const PYTHON_COMMANDS = Object.freeze(['python3', 'python', 'py'])

/**
 * Store the image's Python in `cas` and return `{ mount: pkgRef }`: the interpreter under each of
 * PYTHON_COMMANDS, each library under its name, and the wheelhouse, if any, as `wheels` with its
 * wheels unpacked as `wheel-files` (see `wheelFilesTree`). `readFile(path)` reads below the artifacts
 * directory.
 * @param {ContentAddressedStore} cas
 * @param {{ index: PythonImageIndex, readFile: ImageReader, inflateRaw?: InflateRaw, continuation?: string | null }} options `continuation` as `pythonInterpreterPackage` takes it
 * @returns {Promise<Record<string, string>>}
 */
export async function pythonImagePackages(cas, { index, readFile, inflateRaw = null, continuation = null } = /** @type {{ index: PythonImageIndex, readFile: ImageReader }} */ ({})) {
  if (index?.format !== PYTHON_IMAGE_FORMAT || typeof index.python?.files !== 'object' || !Array.isArray(index.libraries)) {
    throw new Error('PYTHON_IMAGE_INDEX_INVALID')
  }
  const read = async (/** @type {string} */ dir, /** @type {string} */ path) => {
    const bytes = await readFile(`${dir}/${path}`)
    if (!(bytes instanceof Uint8Array)) throw new Error(`PYTHON_IMAGE_FILE_MISSING:${dir}/${path}`)
    return bytes
  }
  return withCasBatch(cas, async store => {
    const libTree = async (/** @type {ImageSlot} */ { dir, files }) => {
      const paths = Object.keys(files).filter(path => path.startsWith('lib/')).sort()
      const loaded = await mapBounded(paths, PAGE_CONCURRENCY, async path => /** @type {const} */ ([path.slice(4), await read(dir, path)]))
      return (await putTreeDag(store, Object.fromEntries(loaded), 'public')).ref
    }
    /** @type {Record<string, string>} */
    const map = {}
    for (const lib of index.libraries) {
      map[lib.name] = (await putPackageDag(store, {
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
      const sorted = paths.sort()
      const { dir } = index.wheelhouse
      const loaded = await mapBounded(sorted, PAGE_CONCURRENCY, async path => /** @type {const} */ ([path, await read(dir, path)]))
      const wheels = Object.fromEntries(loaded)
      map.wheels = (await putTreeDag(store, wheels, 'public')).ref
      const unpacked = await wheelFilesTree(store, wheels, { inflateRaw })
      if (unpacked !== null) map[WHEEL_FILES] = unpacked
    }
    const ref = await pythonInterpreterPackage(store, { index, readFile, continuation })
    for (const name of PYTHON_COMMANDS) map[name] = ref
    return map
  })
}

/**
 * The image's interpreter as one package (the ref of /pkg/python3): bin/python3.wasm, its library
 * at /pkg/<name>/lib and pythonEnv(). Core publishes the same files under its own `name` and
 * `version` (packages/core/python.mjs), so there is one Python whichever way it is installed.
 * `continuation` is the image's Python job program (`pythonContinuation` in os.mjs): what a process of a job starts
 * too, so no device makes one for `subprocess`, and the pinned job builds are those of its extension modules.
 * @param {ContentAddressedStore} cas
 * @param {{ index: PythonImageIndex, readFile: ImageReader, name?: string, version?: string, continuation?: string | null }} options
 * @returns {Promise<string>}
 */
export async function pythonInterpreterPackage(cas, { index, readFile, name = 'python3', version = index?.python?.version, continuation = null } = /** @type {{ index: PythonImageIndex, readFile: ImageReader }} */ ({})) {
  const python = index?.python
  if (index?.format !== PYTHON_IMAGE_FORMAT || typeof python?.files !== 'object') throw new Error('PYTHON_IMAGE_INDEX_INVALID')
  const read = async (/** @type {string} */ path) => {
    const bytes = await readFile(`${python.dir}/${path}`)
    if (!(bytes instanceof Uint8Array)) throw new Error(`PYTHON_IMAGE_FILE_MISSING:${python.dir}/${path}`)
    return bytes
  }
  const libPaths = Object.keys(python.files).filter(path => path.startsWith('lib/')).sort()
  const lib = Object.fromEntries(await mapBounded(libPaths, PAGE_CONCURRENCY, async path => /** @type {const} */ ([path.slice(4), await read(path)])))
  const entry = 'bin/python3.wasm'
  const limits = python.limits ?? PYTHON_LIMITS
  const builds = { ...await pythonImageBuilds(cas, { index, readFile, maxMemoryBytes: limits.maxMemoryBytes }), ...pythonJobPins(index) }
  return (await putPackageDag(cas, {
    name, version, runtime: 'wasi-proc-v3',
    files: { [entry]: await read(entry), ...(python.files.LICENSE && { LICENSE: await read('LICENSE') }),
      // C headers (a dynamic image's), at /pkg/python3/include where sysconfig looks for them.
      ...Object.fromEntries(await Promise.all(Object.keys(python.files).filter(path => path.startsWith('include/')).sort()
        .map(async path => [path, await read(path)]))) },
    wasm: { entry, abi: 'wasi-proc-v3' },
    tool: {
      bin: Object.fromEntries(PYTHON_COMMANDS.map(command => [command, entry])),
      libRoot: (await putTreeDag(cas, lib, 'public')).ref,
      description: `CPython ${python.version} (${python.source?.kind ?? 'image'})`,
      env: pythonEnv(),
      // Its children (pip's compiler, subprocess) run within its fuel budget, and keep their own.
      limits: toolLimits(limits),
      // The one-shot builds of the interpreter and the extension modules, and a job's of the
      // extension modules, which the pin vouches for: lazy references, fetched by a device only when
      // a run takes one.
      ...(Object.keys(builds).length > 0 && { builds }),
      ...(continuation !== null && { continuation: Object.fromEntries(PYTHON_COMMANDS.map(command => [command, continuation])) }),
    },
  }, 'public')).ref
}

/**
 * The pins of the index's builds for a Python job (`jobBuilds`), by build key. Pins only: they are
 * large, and a device takes those of the modules it imports, so a host stores them
 * (`storeOsImageBuilds`). A key names the job's limits, so another job's modules match none.
 * @param {PythonImageIndex} index
 * @returns {Record<string, string>}
 */
function pythonJobPins(index) {
  const programs = Object.entries(index.jobBuilds?.programs ?? {})
  if (programs.some(([key, program]) => !HEX64.test(key) || !HEX64.test(program?.root ?? ''))) throw new Error('PYTHON_IMAGE_INDEX_INVALID')
  return Object.fromEntries(programs.map(([key, program]) => [key, casRef(program.root)]))
}

/**
 * The index's one-shot builds (`builds`), stored in `cas`, by build key: none unless they were made
 * for `maxMemoryBytes`, the memory a Python run has (a run's build key names it). A build this
 * store holds already is not read again; one whose file is not the build the index names is
 * refused (PYTHON_IMAGE_BUILD_MISMATCH).
 */
async function pythonImageBuilds(/** @type {ContentAddressedStore} */ cas, /** @type {{ index: PythonImageIndex, readFile: ImageReader, maxMemoryBytes: number | undefined }} */ { index, readFile, maxMemoryBytes }) {
  const builds = index.builds
  if (builds === undefined) return null
  if (typeof builds?.programs !== 'object' || typeof builds.dir !== 'string') throw new Error('PYTHON_IMAGE_INDEX_INVALID')
  if (builds.maxMemoryBytes !== maxMemoryBytes) return null
  /** @type {Record<string, string>} */
  const pinned = {}
  for (const [key, program] of Object.entries(builds.programs)) {
    if (!HEX64.test(key) || !HEX64.test(program?.root ?? '')) throw new Error('PYTHON_IMAGE_INDEX_INVALID')
    if (await cas.get(program.root, 'public') === null) {
      const bytes = await readFile(`${builds.dir}/${key}.wasm`)
      if (!(bytes instanceof Uint8Array)) throw new Error(`PYTHON_IMAGE_FILE_MISSING:${builds.dir}/${key}.wasm`)
      if ((await putBlobDag(cas, bytes, 'public')).hash !== program.root) throw new Error(`PYTHON_IMAGE_BUILD_MISMATCH:${key}`)
    }
    pinned[key] = casRef(program.root)
  }
  return pinned
}

/**
 * The wheelhouse's wheels unpacked, as one tree: `<wheel file>/<path in the wheel>`. pip links a
 * wheel's files from /pkg/wheel-files/<wheel file> onto the drive (chronolog_pip, the `link` call of
 * /dev/chronolog) instead of writing them, so the drive names the image's blobs: every peer reads
 * them as it reads the image, and an install stages one command. The files of a wheel's RECORD are
 * pip's to write, so it is left out. A wheel with a .data directory (files for other places than
 * site-packages), or one this reader does not take (zip64, a method other than stored or deflated,
 * a path outside the wheel), is left out whole: pip writes its files. Each blob is stored as it is
 * unpacked, so at most one file is held. Null when no wheel is in it.
 * @param {ContentAddressedStore} cas
 * @param {Record<string, Uint8Array>} wheels file name -> bytes
 * @param {{ inflateRaw?: InflateRaw }} [options]
 * @returns {Promise<string | null>}
 */
export async function wheelFilesTree(cas, wheels, { inflateRaw = null } = {}) {
  /** @type {Record<string, string>} */
  const entries = {}
  for (const [file, bytes] of Object.entries(wheels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (file.includes('/') || !file.endsWith('.whl')) continue
    const members = zipMembers(bytes)
    if (members === null || members.some(m => m.name.split('/')[0].endsWith('.data'))) continue
    const kept = []
    for (const member of members) {
      if (/^[^/]+\.dist-info\/RECORD$/u.test(member.name)) continue
      kept.push(member)
    }
    /** @type {[path: string, ref: string][]} */
    const refs = new Array(kept.length)
    let whole = true
    if (typeof inflateRaw === 'function') {
      for (let i = 0; i < kept.length; i++) {
        const member = kept[i]
        const data = await zipMemberBytes(bytes, member, inflateRaw)
        if (data === null) { whole = false; break }
        refs[i] = [`${file}/${member.name}`, casRef((await putBlobDag(cas, data, 'public')).hash)]
      }
    } else {
      await mapBounded(kept, PAGE_CONCURRENCY, async (member, i) => {
        if (!whole) return
        const data = await zipMemberBytes(bytes, member, null)
        if (data === null) { whole = false; return }
        refs[i] = [`${file}/${member.name}`, casRef((await putBlobDag(cas, data, 'public')).hash)]
      })
    }
    if (whole) for (const [path, ref] of refs) entries[path] = ref
  }
  if (Object.keys(entries).length === 0) return null
  const encoded = encodeTreeNode({ format: 'chronolog-tree/v1', entries })
  return casRef(await cas.put(encoded.bytes, encoded.links, 'public'))
}

/** The files of a zip archive from its central directory, or null when it is not one this reads. */
/** @typedef {{ name: string, method: number, compressed: number, size: number, offset: number }} ZipMember */
/** @param {Uint8Array} bytes @returns {ZipMember[] | null} */
function zipMembers(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let end = -1
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at--) {
    if (view.getUint32(at, true) === 0x06054b50) { end = at; break }
  }
  if (end < 0) return null
  const count = view.getUint16(end + 10, true)
  let at = view.getUint32(end + 16, true)
  if (count === 0xffff || at === 0xffffffff) return null
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const members = []
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || view.getUint32(at, true) !== 0x02014b50) return null
    const method = view.getUint16(at + 10, true)
    const compressed = view.getUint32(at + 20, true), size = view.getUint32(at + 24, true)
    const nameLength = view.getUint16(at + 28, true), extra = view.getUint16(at + 30, true), comment = view.getUint16(at + 32, true)
    const offset = view.getUint32(at + 42, true)
    let name
    try { name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength)) } catch { return null }
    at += 46 + nameLength + extra + comment
    if (name.endsWith('/')) continue
    if ((method !== 0 && method !== 8) || compressed === 0xffffffff || size === 0xffffffff || offset === 0xffffffff) return null
    if (name.startsWith('/') || name.split('/').some(part => part === '' || part === '.' || part === '..')) return null
    members.push({ name, method, compressed, size, offset })
  }
  return members
}

/** A member's bytes, or null when they do not fit its sizes. */
async function zipMemberBytes(/** @type {Uint8Array} */ bytes, /** @type {ZipMember} */ { method, compressed, size, offset }, /** @type {InflateRaw} */ inflateRaw = null) {
  if (offset + 30 > bytes.length) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(offset, true) !== 0x04034b50) return null
  const start = offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true)
  if (start + compressed > bytes.length) return null
  const raw = bytes.subarray(start, start + compressed)
  if (method === 0) return compressed === size ? raw.slice() : null
  try {
    if (typeof inflateRaw === 'function') {
      const out = inflateRaw(raw, size)
      const u8 = out instanceof Uint8Array ? new Uint8Array(out.buffer, out.byteOffset, out.byteLength) : new Uint8Array(out)
      return u8.length === size ? u8 : null
    }
    const stream = new Blob([/** @type {Uint8Array<ArrayBuffer>} */ (raw)]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
    const out = new Uint8Array(await new Response(stream).arrayBuffer())
    return out.length === size ? out : null
  } catch {
    return null
  }
}
