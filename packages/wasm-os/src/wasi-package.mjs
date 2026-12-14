// SPDX-License-Identifier: MIT
// Browser-safe: the `chronolog-pkg/v1` form of one WASI command.
import { casRef, putBlobDag, putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'

const PAGE = 65536
const MAX_MEMORY = 4 * 1024 * 1024 * 1024

/**
 * A package's `tool.limits` (`{ maxMemoryBytes?, maxFuel? }`), as Chronolog's kernel admits them:
 * memory a whole number of 64 KiB pages up to 4 GiB, fuel a positive safe integer, at least one of
 * the two and nothing else. Every run of the package's commands gets them, at any spawn depth,
 * within the descriptor's caps (Chronolog's docs/WASI_PROCESSES.md, "Program limits").
 */
export function toolLimits(limits) {
  const { maxMemoryBytes, maxFuel, ...rest } = limits ?? {}
  const memoryOk = maxMemoryBytes === undefined ||
    (Number.isSafeInteger(maxMemoryBytes) && maxMemoryBytes >= PAGE && maxMemoryBytes <= MAX_MEMORY && maxMemoryBytes % PAGE === 0)
  const fuelOk = maxFuel === undefined || (Number.isSafeInteger(maxFuel) && maxFuel > 0)
  if (!limits || typeof limits !== 'object' || Array.isArray(limits) || Object.keys(rest).length > 0 || !memoryOk || !fuelOk ||
      (maxMemoryBytes === undefined && maxFuel === undefined)) {
    throw new Error('WASI_TOOL_LIMITS_INVALID')
  }
  return { ...(maxFuel !== undefined ? { maxFuel } : {}), ...(maxMemoryBytes !== undefined ? { maxMemoryBytes } : {}) }
}

/** The `module.name` of every import of a Wasm module, read from its import section alone. */
export function wasmImportNames(bytes) {
  const leb = at => {
    let value = 0, shift = 0, byte
    do { byte = bytes[at.i++]; value += (byte & 0x7f) * 2 ** shift; shift += 7 } while (byte & 0x80)
    return value
  }
  const text = part => new TextDecoder().decode(part)
  const at = { i: 8 }
  while (at.i < bytes.length) {
    const id = bytes[at.i++]
    const size = leb(at)
    const end = at.i + size
    if (id === 2) {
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
 * Package a `wasm32-wasip1` tool binary (and optional read-only library tree `libFiles` / `libRoot`)
 * as a canonical `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`) DAG in `cas`, with `limits`
 * (`toolLimits`) for every run of it, if given.
 */
export async function putWasiToolPackage(cas, {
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
} = {}) {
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
      ...(limits !== null ? { limits: toolLimits(limits) } : {}),
    },
  }, 'public')
}
