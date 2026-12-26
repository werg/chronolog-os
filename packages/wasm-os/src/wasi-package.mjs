// SPDX-License-Identifier: MIT
// Browser-safe: the `chronolog-pkg/v1` form of one WASI command.
import { casRef, putBlobDag, putPackageDag, putTreeDag, wasiProcV3BuildKey, wasiProcV3BuildSource } from '@chronolog/peer-session/kernel'
import { sha256Hex } from './internal/util.mjs'
import { admitWasmProgram, wasmImportNames } from './wasm-admit.mjs'

export { wasmImportNames }

/** @import { ContentAddressedStore } from '@chronolog/peer-session/kernel' */
/** @typedef {import('@chronolog/peer-session/kernel').ChronologPackageNode['tool']} PackageTool */
/** @typedef {NonNullable<PackageTool>} ToolMeta */
/** @typedef {import('./shapes.mjs').ProgramLimits} ProgramLimits */
/** @typedef {{ root: string, tool?: string, sourceHash?: string, maxMemoryBytes?: number, bytes?: number }} ToolBuild one prebuilt program; hosts read `root` alone */
/** @typedef {{ format: string, dir: string, programs: Record<string, ToolBuild> }} ToolBuildsIndex `tool-builds.json` */

/** @type {Map<string, { key: string, builtBytes: Uint8Array }>} */
const prebuildMemo = new Map()

/**
 * The form tools are built in: it stops where the tool waits for another process, which one that others start has to, and
 * a run takes it wherever the tool runs.
 */
const TOOL_LOWERING = 'stopping'
const DLOPEN = [3, ...new TextEncoder().encode('env'), 6, ...new TextEncoder().encode('dlopen'), 0]

/** The form a run of this tool takes: one that loads libraries has only one, `main`. @returns {'main' | 'stopping'} */
export function toolLowering(/** @type {Uint8Array} */ bytes) {
  let at = 8
  while (at < bytes.length) {
    const id = bytes[at++]
    let size = 0, shift = 0, byte
    do { byte = bytes[at++] ?? 0; size += (byte & 127) * 2 ** shift; shift += 7 } while (byte & 128)
    if (id === 2) {
      for (let from = at; (from = bytes.indexOf(DLOPEN[0], from)) !== -1 && from < at + size; from++) {
        if (DLOPEN.every((b, i) => bytes[from + i] === b)) return 'main'
      }
    }
    if (id >= 2) break
    at += size
  }
  return TOOL_LOWERING
}

/** The key a run asks for the build of a tool by. */
export function toolBuildKey(/** @type {Uint8Array} */ wasmBytes, /** @type {number} */ maxMemoryBytes) {
  const lowering = toolLowering(wasmBytes)
  return wasiProcV3BuildKey(wasiProcV3BuildSource(wasmBytes, lowering), { maxMemoryBytes, lowering })
}

/**
 * Pre-instrument a `wasm32-wasip1` binary with `wasiProcV3Build` and store its ready-to-run
 * build blobs in `cas`, returning a `{ [buildKey]: 'cas:sha256-...' }` map for `tool.builds`.
 * Pinned builds are lazy refs (never fetched unless executed) and eliminate cold JS lowering &
 * fuel-metering latency in browsers and workers. Throws `WASI_PREBUILD_FAILED:<sha256>` when it
 * cannot be built; returns `null` only for no bytes or bytes under `minBytes`.
 * @param {ContentAddressedStore} cas
 * @param {Uint8Array | null | undefined} wasmBytes
 * @param {{ maxMemoryBytes?: number, minBytes?: number }} [options]
 * @returns {Promise<Record<string, string> | null>}
 */
export async function prebuildWasiToolBuilds(cas, wasmBytes, {
  maxMemoryBytes = 64 * 1024 * 1024,
  minBytes = 0,
} = {}) {
  if (!(wasmBytes instanceof Uint8Array) || wasmBytes.byteLength < minBytes) return null
  const sourceHash = await sha256Hex(wasmBytes)
  const memoKey = `${sourceHash}:${maxMemoryBytes}`
  let entry = prebuildMemo.get(memoKey)
  if (!entry) {
    let builtBytes
    // A build the run would make the same way: a failure here is the program failing to run, so
    // it surfaces now instead of leaving the package's pins to depend on where it was built.
    try {
      builtBytes = /** @type {Uint8Array} */ (admitWasmProgram(wasmBytes, {
        profile: 'runtime',
        limits: { maxMemoryBytes },
        prebuild: true,
        lowering: toolLowering(wasmBytes),
      }).built)
    } catch (cause) {
      throw new Error(`WASI_PREBUILD_FAILED:${sourceHash}: ${/** @type {{ message?: string } | null} */ (cause)?.message ?? cause}`, { cause })
    }
    entry = { key: toolBuildKey(wasmBytes, maxMemoryBytes), builtBytes }
    if (prebuildMemo.size >= 128) prebuildMemo.delete(/** @type {string} */ (prebuildMemo.keys().next().value))
    prebuildMemo.set(memoKey, entry)
  }
  const { hash } = await putBlobDag(cas, entry.builtBytes, 'public')
  return { [entry.key]: casRef(hash) }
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
 * The pin of the build of `wasmBytes` that `index` (a tool-builds index) holds for this memory, as
 * `tool.builds` takes it (`{ [buildKey]: 'cas:sha256-<root>' }`), or null for none. A pin only:
 * nothing is built or stored. A run takes its build by key and fetches only that one (from the host
 * or peers, which hold the image's builds); a key the index lacks, or a build no one serves, is
 * built on the device. A key names the source (`wasiProcV3BuildSource`) and its memory, so an index
 * made for other bytes or limits pins nothing.
 * @param {unknown} value
 * @param {Uint8Array} wasmBytes
 * @param {{ maxMemoryBytes: number }} options
 * @returns {Promise<Record<string, string> | null>}
 */
export async function pinnedWasiToolBuilds(value, wasmBytes, { maxMemoryBytes }) {
  const index = toolBuildsIndex(value)
  if (index === null) return null
  const key = toolBuildKey(wasmBytes, maxMemoryBytes)
  return Object.hasOwn(index.programs, key) ? { [key]: casRef(index.programs[key].root) } : null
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
 * @property {string | null} [continuation] the program that stops where it waits, for the processes of a job that start the command
 * @property {boolean} [prebuild]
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
  continuation = null,
  prebuild = false,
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
      ...(continuation !== null ? { continuation: { [binName ?? name]: continuation } } : {}),
    },
  }, 'public')
}
