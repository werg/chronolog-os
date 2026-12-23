// SPDX-License-Identifier: MIT
// Browser-safe: the `chronolog-pkg/v1` form of one WASI command.
import { casRef, putBlobDag, putPackageDag, putTreeDag, wasiProcV3Build, wasiProcV3BuildKey, wasiProcV3BuildSource } from '@chronolog/peer-session/kernel'

/** @import { ContentAddressedStore } from '@chronolog/peer-session/kernel' */
/** @typedef {import('@chronolog/peer-session/kernel').ChronologPackageNode['tool']} PackageTool */
/** @typedef {NonNullable<PackageTool>} ToolMeta */
/** @typedef {import('./shapes.mjs').ProgramLimits} ProgramLimits */
/** @typedef {'none' | 'static' | 'main' | 'side'} Lowering */
/** @typedef {{ root: string, tool?: string, sourceHash?: string, maxMemoryBytes?: number, lowering?: Lowering, bytes?: number }} ToolBuild one prebuilt program; hosts read `root` alone */
/** @typedef {{ format: string, dir: string, programs: Record<string, ToolBuild> }} ToolBuildsIndex `tool-builds.json` */

/** @type {Map<string, { key: string, builtBytes: Uint8Array }>} */
const prebuildMemo = new Map()

async function sha256Hex(/** @type {Uint8Array} */ bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', /** @type {Uint8Array<ArrayBuffer>} */ (bytes)) // never a SharedArrayBuffer view
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Pre-instrument a `wasm32-wasip1` binary with `wasiProcV3Build` and store its ready-to-run
 * build blobs in `cas`, returning a `{ [buildKey]: 'cas:sha256-...' }` map for `tool.builds`.
 * Pinned builds are lazy refs (never fetched unless executed) and eliminate cold JS lowering &
 * fuel-metering latency in browsers and workers. Throws `WASI_PREBUILD_FAILED:<lowering>:<sha256>`
 * when a lowering cannot be built; returns `null` only for no bytes, bytes under `minBytes` or no
 * lowerings.
 * @param {ContentAddressedStore} cas
 * @param {Uint8Array | null | undefined} wasmBytes
 * @param {{ maxMemoryBytes?: number, lowerings?: readonly Lowering[], minBytes?: number }} [options]
 * @returns {Promise<Record<string, string> | null>}
 */
export async function prebuildWasiToolBuilds(cas, wasmBytes, {
  maxMemoryBytes = 64 * 1024 * 1024,
  lowerings = ['none'],
  minBytes = 0,
} = {}) {
  if (!(wasmBytes instanceof Uint8Array) || wasmBytes.byteLength < minBytes) return null
  const sourceHash = await sha256Hex(wasmBytes)
  /** @type {Record<string, string>} */
  const out = {}
  for (const lowering of lowerings) {
    const memoKey = `${sourceHash}:${maxMemoryBytes}:${lowering}`
    let entry = prebuildMemo.get(memoKey)
    if (!entry) {
      let builtBytes
      // A build the run would make the same way: a failure here is the program failing to run, so
      // it surfaces now instead of leaving the package's pins to depend on where it was built.
      try { builtBytes = wasiProcV3Build(wasmBytes, { maxMemoryBytes, lowering }) }
      catch (cause) {
        throw new Error(`WASI_PREBUILD_FAILED:${lowering}:${sourceHash}: ${/** @type {{ message?: string } | null} */ (cause)?.message ?? cause}`, { cause })
      }
      entry = { key: wasiProcV3BuildKey(wasiProcV3BuildSource(wasmBytes, lowering), { maxMemoryBytes, lowering }), builtBytes }
      if (prebuildMemo.size >= 128) prebuildMemo.delete(/** @type {string} */ (prebuildMemo.keys().next().value))
      prebuildMemo.set(memoKey, entry)
    }
    const { hash } = await putBlobDag(cas, entry.builtBytes, 'public')
    out[entry.key] = casRef(hash)
  }
  return Object.keys(out).length > 0 ? out : null
}

/** The index of the tool builds made at pack time (tool-builds.json, scripts/build-tool-builds.mjs). */
export const TOOL_BUILDS_FORMAT = 'chronolog-os-tool-builds/v1'
const HEX64 = /^[0-9a-f]{64}$/u

/** `index` checked as a tool-builds index (TOOL_BUILDS_INDEX_INVALID otherwise), or null for none. */
/** @param {unknown} value @returns {ToolBuildsIndex | null} */
export function toolBuildsIndex(value) {
  const index = /** @type {ToolBuildsIndex | null | undefined} */ (value) // every field is checked below
  if (index === null || index === undefined) return null
  if (index?.format !== TOOL_BUILDS_FORMAT || !/^[a-z0-9-]+$/u.test(index.dir ?? '') || typeof index.programs !== 'object' ||
      index.programs === null || Array.isArray(index.programs) ||
      Object.entries(index.programs).some(([key, program]) => !HEX64.test(key) || !HEX64.test(program?.root ?? ''))) {
    throw new Error('TOOL_BUILDS_INDEX_INVALID')
  }
  return index
}

/**
 * The pins of the builds of `wasmBytes` that `index` (a tool-builds index) holds for these limits
 * and lowerings, as `tool.builds` takes them (`{ [buildKey]: 'cas:sha256-<root>' }`), or null for
 * none. Pins only: nothing is built or stored. A run takes its build by key and fetches only that
 * one (from the host or peers, which hold the image's builds); a key the index lacks, or a build
 * no one serves, is built on the device as before. A key names the source (`wasiProcV3BuildSource`), its memory
 * and its lowering, so an index made for other bytes or limits pins nothing.
 * @param {unknown} value
 * @param {Uint8Array} wasmBytes
 * @param {{ maxMemoryBytes: number, lowerings: readonly Lowering[] }} options
 * @returns {Promise<Record<string, string> | null>}
 */
export async function pinnedWasiToolBuilds(value, wasmBytes, { maxMemoryBytes, lowerings }) {
  const index = toolBuildsIndex(value)
  if (index === null) return null
  /** @type {Record<string, string>} */
  const out = {}
  for (const lowering of lowerings) {
    const key = wasiProcV3BuildKey(wasiProcV3BuildSource(wasmBytes, lowering), { maxMemoryBytes, lowering })
    if (Object.hasOwn(index.programs, key)) out[key] = casRef(index.programs[key].root)
  }
  return Object.keys(out).length > 0 ? out : null
}

const PAGE = 65536
const MAX_MEMORY = 4 * 1024 * 1024 * 1024

/**
 * A package's `tool.limits` (`{ maxMemoryBytes?, maxFuel? }`), as Chronolog's kernel admits them:
 * memory a whole number of 64 KiB pages up to 4 GiB, fuel a positive safe integer, at least one of
 * the two and nothing else. Every run of the package's commands gets them, at any spawn depth,
 * within the descriptor's caps (Chronolog's docs/WASI_PROCESSES.md, "Program limits").
 * @param {unknown} limits
 * @returns {ProgramLimits}
 */
export function toolLimits(limits) {
  const { maxMemoryBytes, maxFuel, ...rest } = /** @type {ProgramLimits} */ (limits ?? {})
  const memoryOk = maxMemoryBytes === undefined ||
    (Number.isSafeInteger(maxMemoryBytes) && /** @type {number} */ (maxMemoryBytes) >= PAGE && /** @type {number} */ (maxMemoryBytes) <= MAX_MEMORY && /** @type {number} */ (maxMemoryBytes) % PAGE === 0)
  const fuelOk = maxFuel === undefined || (Number.isSafeInteger(maxFuel) && /** @type {number} */ (maxFuel) > 0)
  if (!limits || typeof limits !== 'object' || Array.isArray(limits) || Object.keys(rest).length > 0 || !memoryOk || !fuelOk ||
      (maxMemoryBytes === undefined && maxFuel === undefined)) {
    throw new Error('WASI_TOOL_LIMITS_INVALID')
  }
  return { ...(maxFuel !== undefined ? { maxFuel } : {}), ...(maxMemoryBytes !== undefined ? { maxMemoryBytes } : {}) }
}

/** The `module.name` of every import of a Wasm module, read from its import section alone. */
export function wasmImportNames(/** @type {Uint8Array} */ bytes) {
  const leb = (/** @type {{ i: number }} */ at) => {
    let value = 0, shift = 0, byte
    do { byte = bytes[at.i++]; value += (byte & 0x7f) * 2 ** shift; shift += 7 } while (byte & 0x80)
    return value
  }
  const text = (/** @type {Uint8Array} */ part) => new TextDecoder().decode(part)
  const at = { i: 8 }
  while (at.i < bytes.length) {
    const id = bytes[at.i++]
    const size = leb(at)
    const end = at.i + size
    if (id === 2) {
      /** @type {string[]} */
      const names = []
      for (let n = leb(at); n > 0; n--) {
        const moduleLength = leb(at)
        const module = text(bytes.subarray(at.i, at.i += moduleLength))
        const nameLength = leb(at)
        const name = text(bytes.subarray(at.i, at.i += nameLength))
        const kind = bytes[at.i++]
        if (kind === 0) leb(at)
        else if (kind === 1) { at.i++; const flags = leb(at); leb(at); if (flags & 1) leb(at) }
        else if (kind === 2) { const flags = leb(at); leb(at); if (flags & 1) leb(at) }
        else if (kind === 3) at.i += 2
        else if (kind === 4) { at.i++; leb(at) }
        else throw new Error('WASM_MODULE_REJECTED') // an import kind this parser does not know
        names.push(`${module}.${name}`)
      }
      return names
    }
    at.i = end
  }
  return []
}

/**
 * @typedef {object} PutWasiToolPackageOptions
 * @property {string} name
 * @property {string} [version]
 * @property {Uint8Array | null} [wasmBytes]
 * @property {string | null} [wasmRef]
 * @property {string | null} [binName]
 * @property {Record<string, string | Uint8Array> | null} [libFiles]
 * @property {string | null} [libRoot]
 * @property {Readonly<Record<string, string>> | null} [env]
 * @property {string | null} [description]
 * @property {import('./shapes.mjs').JsonObject | null} [schema]
 * @property {ProgramLimits | null} [limits]
 * @property {Record<string, string> | null} [builds]
 * @property {boolean} [prebuild]
 * @property {readonly Lowering[] | null} [prebuildLowerings]
 */
/**
 * Package a `wasm32-wasip1` tool binary (and optional read-only library tree `libFiles` / `libRoot`)
 * as a canonical `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`) DAG in `cas`, with `limits`
 * (`toolLimits`) for every run of it, if given.
 */
export async function putWasiToolPackage(/** @type {ContentAddressedStore} */ cas, /** @type {PutWasiToolPackageOptions} */ {
  name,
  version = '1.0.0',
  wasmBytes = null,
  wasmRef = null,
  binName = null,
  libFiles = null,
  libRoot = null,
  env = null,
  description = null,
  schema = null,
  limits = null,
  builds = null,
  prebuild = false,
  prebuildLowerings = null,
} = /** @type {PutWasiToolPackageOptions} */ ({})) {
  const entryPath = `bin/${binName ?? name}.wasm`
  let binRef = wasmRef
  if (binRef === null) {
    if (!(wasmBytes instanceof Uint8Array)) throw new Error('WASI_TOOL_WASM_REQUIRED')
    const { hash } = await putBlobDag(cas, wasmBytes, 'public')
    binRef = casRef(hash)
  }
  let resolvedLibRoot = libRoot
  if (resolvedLibRoot === null && libFiles !== null && Object.keys(libFiles).length > 0) {
    const tree = await putTreeDag(cas, libFiles, 'public')
    resolvedLibRoot = tree.ref
  }
  const cleanLimits = limits !== null ? toolLimits(limits) : null
  let resolvedBuilds = builds
  if (resolvedBuilds === null && prebuild && wasmBytes instanceof Uint8Array) {
    resolvedBuilds = await prebuildWasiToolBuilds(cas, wasmBytes, {
      maxMemoryBytes: cleanLimits?.maxMemoryBytes ?? 64 * 1024 * 1024,
      lowerings: prebuildLowerings ?? ['none'],
    })
  }
  return putPackageDag(cas, {
    name,
    version,
    runtime: 'wasi-proc-v3',
    fileRefs: { [entryPath]: binRef },
    wasm: { entry: entryPath, abi: 'wasi-proc-v3' },
    tool: {
      bin: { [binName ?? name]: entryPath },
      ...(resolvedLibRoot !== null ? { libRoot: resolvedLibRoot } : {}),
      ...(env !== null && Object.keys(env).length > 0 ? { env } : {}),
      ...(schema !== null ? { schema } : {}),
      ...(description !== null ? { description } : {}),
      ...(cleanLimits !== null ? { limits: cleanLimits } : {}),
      ...(resolvedBuilds !== null && Object.keys(resolvedBuilds).length > 0 ? { builds: resolvedBuilds } : {}),
    },
  }, 'public')
}
