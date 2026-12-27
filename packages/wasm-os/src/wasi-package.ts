// SPDX-License-Identifier: MIT
// Browser-safe: the `chronolog-pkg/v1` form of one WASI command.
import { casRef, putBlobDag, putPackageDag, putTreeDag, wasiProcV3BuildKey, wasiProcV3BuildSource } from '@chronolog/peer-session/kernel'
import { sha256Hex } from './internal/util.ts'
import { START_FILES } from './start-files.generated.ts'
import { admitWasmProgram, wasmImportNames } from './wasm-admit.ts'

export { wasmImportNames }

import type { ContentAddressedStore } from '@chronolog/peer-session/kernel'
export type PackageTool = import('@chronolog/peer-session/kernel').ChronologPackageNode['tool']
export type ToolMeta = NonNullable<PackageTool>
export type ProgramLimits = import('./shapes.ts').ProgramLimits
/** one prebuilt program; hosts read `root` alone */
export type ToolBuild = { root: string, tool?: string, sourceHash?: string, maxMemoryBytes?: number, bytes?: number }
/** `tool-builds.json` */
export type ToolBuildsIndex = { format: string, dir: string, programs: Record<string, ToolBuild> }

const prebuildMemo: Map<string, { key: string, builtBytes: Uint8Array }> = new Map()

/**
 * The form tools are built in: it stops where the tool waits for another process, which one that others start has to, and
 * a run takes it wherever the tool runs.
 */
const TOOL_LOWERING = 'stopping'
const DLOPEN = [3, ...new TextEncoder().encode('env'), 6, ...new TextEncoder().encode('dlopen'), 0]

/** The form a run of this tool takes: one that loads libraries has only one, `main`. */
export function toolLowering(bytes: Uint8Array): 'main' | 'stopping' {
  let at = 8
  while (at < bytes.length) {
    const id = bytes[at++]
    let size = 0, shift = 0, byte
    do { byte = bytes[at++] ?? 0; size += (byte & 127) * 2 ** shift; shift += 7 } while (byte & 128)
    if (id === 2) {
      const dlopen0 = DLOPEN[0]!
      for (let from = at; (from = bytes.indexOf(dlopen0, from)) !== -1 && from < at + size; from++) {
        if (DLOPEN.every((b, i) => bytes[from + i] === b)) return 'main'
      }
    }
    if (id !== undefined && id >= 2) break
    at += size
  }
  return TOOL_LOWERING
}

/** The key a run asks for the build of a tool by. */
export function toolBuildKey(wasmBytes: Uint8Array, maxMemoryBytes: number) {
  const lowering = toolLowering(wasmBytes)
  return wasiProcV3BuildKey(wasiProcV3BuildSource(wasmBytes, lowering), { maxMemoryBytes, lowering })
}

/**
 * Pre-instrument a `wasm32-wasip1` binary with `wasiProcV3Build` and store its ready-to-run
 * build blobs in `cas`, returning a `{ [buildKey]: 'cas:sha256-...' }` map for `tool.builds`.
 * Pinned builds are lazy refs (never fetched unless executed) and eliminate cold JS lowering &
 * fuel-metering latency in browsers and workers. Throws `WASI_PREBUILD_FAILED:<sha256>` when it
 * cannot be built; returns `null` only for no bytes or bytes under `minBytes`.
 */
export async function prebuildWasiToolBuilds(cas: ContentAddressedStore, wasmBytes: Uint8Array | null | undefined, {
  maxMemoryBytes = 64 * 1024 * 1024,
  minBytes = 0,
}: { maxMemoryBytes?: number, minBytes?: number } = {}): Promise<Record<string, string> | null> {
  if (!(wasmBytes instanceof Uint8Array) || wasmBytes.byteLength < minBytes) return null
  const sourceHash = await sha256Hex(wasmBytes)
  const memoKey = `${sourceHash}:${maxMemoryBytes}`
  let entry = prebuildMemo.get(memoKey)
  if (!entry) {
    let builtBytes
    // A build the run would make the same way: a failure here is the program failing to run, so
    // it surfaces now instead of leaving the package's pins to depend on where it was built.
    try {
      builtBytes = (admitWasmProgram(wasmBytes, {
        profile: 'runtime',
        limits: { maxMemoryBytes },
        prebuild: true,
        lowering: toolLowering(wasmBytes),
      }).built as Uint8Array)
    } catch (cause) {
      throw new Error(`WASI_PREBUILD_FAILED:${sourceHash}: ${(cause as { message?: string } | null)?.message ?? cause}`, { cause })
    }
    entry = { key: toolBuildKey(wasmBytes, maxMemoryBytes), builtBytes }
    if (prebuildMemo.size >= 128) prebuildMemo.delete((prebuildMemo.keys().next().value as string))
    prebuildMemo.set(memoKey, entry)
  }
  const { hash } = await putBlobDag(cas, entry.builtBytes, 'public')
  return { [entry.key]: casRef(hash) }
}

/** The index of the tool builds made at pack time (tool-builds.json, scripts/build-tool-builds.ts). */
export const TOOL_BUILDS_FORMAT = 'chronolog-os-tool-builds/v1'
const HEX64 = /^[0-9a-f]{64}$/u

/** `index` checked as a tool-builds index (TOOL_BUILDS_INDEX_INVALID otherwise), or null for none. */
export function toolBuildsIndex(value: unknown): ToolBuildsIndex | null {
  const index = (value as ToolBuildsIndex | null | undefined) // every field is checked below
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
 */
export async function pinnedWasiToolBuilds(value: unknown, wasmBytes: Uint8Array, { maxMemoryBytes }: { maxMemoryBytes: number }): Promise<Record<string, string> | null> {
  const index = toolBuildsIndex(value)
  if (index === null) return null
  const key = toolBuildKey(wasmBytes, maxMemoryBytes)
  const program = Object.hasOwn(index.programs, key) ? index.programs[key] : undefined
  return program !== undefined ? { [key]: casRef(program.root) } : null
}

const PAGE = 65536
const MAX_MEMORY = 4 * 1024 * 1024 * 1024

/**
 * A package's `tool.limits` (`{ maxMemoryBytes?, maxFuel? }`), as Chronolog's kernel admits them:
 * memory a whole number of 64 KiB pages up to 4 GiB, fuel a positive safe integer, at least one of
 * the two and nothing else. Every run of the package's commands gets them, at any spawn depth,
 * within the descriptor's caps (Chronolog's docs/WASI_PROCESSES.md, "Program limits").
 */
export function toolLimits(limits: unknown): ProgramLimits {
  const { maxMemoryBytes, maxFuel, ...rest } = ((limits ?? {}) as ProgramLimits)
  const memoryOk = maxMemoryBytes === undefined ||
    (Number.isSafeInteger(maxMemoryBytes) && (maxMemoryBytes as number) >= PAGE && (maxMemoryBytes as number) <= MAX_MEMORY && (maxMemoryBytes as number) % PAGE === 0)
  const fuelOk = maxFuel === undefined || (Number.isSafeInteger(maxFuel) && (maxFuel as number) > 0)
  if (!limits || typeof limits !== 'object' || Array.isArray(limits) || Object.keys(rest).length > 0 || !memoryOk || !fuelOk ||
      (maxMemoryBytes === undefined && maxFuel === undefined)) {
    throw new Error('WASI_TOOL_LIMITS_INVALID')
  }
  return { ...(maxFuel !== undefined ? { maxFuel } : {}), ...(maxMemoryBytes !== undefined ? { maxMemoryBytes } : {}) }
}

export interface PutWasiToolPackageOptions {
  name: string
  version?: string
  wasmBytes?: Uint8Array | null
  wasmRef?: string | null
  binName?: string | null
  commands?: readonly string[] | null // the names it is started by, if they are others than `binName`: it is told which
  libFiles?: Record<string, string | Uint8Array> | null
  libRoot?: string | null
  env?: Readonly<Record<string, string>> | null
  description?: string | null
  schema?: import('./shapes.ts').JsonObject | null
  limits?: ProgramLimits | null
  builds?: Record<string, string> | null
  continuation?: string | null // the program that stops where it waits, for the processes of a job that start the command
  prebuild?: boolean
  startOf?: string | null // the package of the image whose `startFiles` it has
}
/** The file of package `name` of the image that names what its programs read of the library when they start, if that was noted. */
export function startFiles(name: string): Record<string, string> {
  const paths = Object.hasOwn(START_FILES, name) ? START_FILES[name]! : []
  return paths.length === 0 ? {} : { 'start-files': paths.join('\n') + '\n' }
}

/**
 * Package a `wasm32-wasip1` tool binary (and optional read-only library tree `libFiles` / `libRoot`)
 * as a canonical `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`) DAG in `cas`, with `limits`
 * (`toolLimits`) for every run of it, if given.
 */
export async function putWasiToolPackage(cas: ContentAddressedStore, {
  name,
  version = '1.0.0',
  wasmBytes = null,
  wasmRef = null,
  binName = null,
  commands = null,
  libFiles = null,
  libRoot = null,
  env = null,
  description = null,
  schema = null,
  limits = null,
  builds = null,
  continuation = null,
  prebuild = false,
  startOf = null,
}: PutWasiToolPackageOptions = ({} as PutWasiToolPackageOptions)) {
  const entryPath = `bin/${binName ?? name}.wasm`, names = commands ?? [binName ?? name]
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
    ...(startOf !== null && resolvedLibRoot !== null ? { files: startFiles(startOf) } : {}),
    wasm: { entry: entryPath, abi: 'wasi-proc-v3' },
    tool: {
      bin: Object.fromEntries(names.map(command => [command, entryPath])),
      ...(resolvedLibRoot !== null ? { libRoot: resolvedLibRoot } : {}),
      ...(env !== null && Object.keys(env).length > 0 ? { env } : {}),
      ...(schema !== null ? { schema } : {}),
      ...(description !== null ? { description } : {}),
      ...(cleanLimits !== null ? { limits: cleanLimits } : {}),
      ...(resolvedBuilds !== null && Object.keys(resolvedBuilds).length > 0 ? { builds: resolvedBuilds } : {}),
      ...(continuation !== null ? { continuation: Object.fromEntries(names.map(command => [command, continuation])) } : {}),
    },
  }, 'public')
}
