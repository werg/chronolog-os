// SPDX-License-Identifier: MIT
// Browser-safe unified Wasm admission & lowering pipeline (`wasi-proc-v3`).
// Every build check, package converter, VFS installer and prebuilder routes through this module
// so lowering runs ONCE, ABI rules match the runtime, and structured error codes + causes are kept.
import { instrumentWasmModule, wasiProcV3Build } from '@chronolog/peer-session/kernel'
import { validateWasiAbi, WASI_ABI } from './wasi-abi.mjs'
import { loweredProgram, POSIX_IMPORTS, runtimeProvides } from './wasi-ext.mjs'

export { validateWasiAbi, WASI_ABI, loweredProgram, POSIX_IMPORTS, runtimeProvides }

/** Default admission memory cap (1 GiB, matching `COMMAND_MEMORY_BYTES`). */
export const DEFAULT_ADMIT_MEMORY_BYTES = 1024 ** 3

/** @typedef {'wasi' | 'posix' | 'runtime'} AdmitProfile */
/** @typedef {Pick<readonly string[], 'includes'>} ImportAllowList */
/**
 * @typedef {object} AdmitWasmOptions
 * @property {AdmitProfile | ImportAllowList} [profile] `'wasi'` (Preview 1 only), `'posix'` (Preview 1 + runtime `wasi_ext.*`), `'runtime'` (Preview 1 + runtime `wasi_ext.*` & `chronolog_proc.*`), or a custom allow-list. Defaults to `'posix'`.
 * @property {ImportAllowList} [allow] explicit allow-list overriding `profile`
 * @property {{ maxMemoryBytes?: number, memoryMaxBytes?: number }} [limits]
 * @property {boolean} [instrument] run kernel metering/instrumentation admission check
 * @property {boolean} [prebuild] also produce prebuilt `wasiProcV3Build` bytes
 * @property {import('@chronolog/peer-session/kernel').WasiProcV3Lowering} [lowering] lowering mode for `prebuild` (default `'stopping'`)
 */
/**
 * @typedef {object} AdmittedWasmProgram
 * @property {Uint8Array<ArrayBuffer>} lowered
 * @property {WebAssembly.Module} module
 * @property {string[]} imports
 * @property {string[]} extensionImports
 * @property {Uint8Array | null} instrumented
 * @property {Uint8Array | null} built
 */

/** @param {string} code @param {string} message @param {unknown} cause */
function admitError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code })
}

/** @param {Uint8Array | BufferSource} bytes @returns {Uint8Array<ArrayBuffer>} */
function toUint8Array(bytes) {
  if (bytes instanceof Uint8Array) {
    return bytes.buffer instanceof ArrayBuffer
      ? /** @type {Uint8Array<ArrayBuffer>} */ (bytes)
      : new Uint8Array(bytes)
  }
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
  return new Uint8Array(bytes)
}

/**
 * The `module.name` of every import of a Wasm module, read via `WebAssembly.Module.imports`.
 * @param {Uint8Array | BufferSource} bytes
 * @returns {string[]}
 */
export function wasmImportNames(bytes) {
  try {
    const mod = new WebAssembly.Module(toUint8Array(bytes))
    return WebAssembly.Module.imports(mod).map(({ module, name }) => `${module}.${name}`)
  } catch (cause) {
    throw admitError('WASM_MODULE_REJECTED', `WASM_MODULE_REJECTED: ${/** @type {{ message?: string } | null} */ (cause)?.message ?? cause}`, cause)
  }
}

/**
 * Resolve `profile` / `allow` into `{ allowList, allowProcImports }`.
 * @param {AdmitProfile | ImportAllowList} profile
 * @param {ImportAllowList | undefined} allow
 * @returns {{ allowList: ImportAllowList, allowProcImports: boolean }}
 */
function resolveProfile(profile, allow) {
  if (allow !== undefined) {
    return { allowList: allow, allowProcImports: true }
  }
  if (typeof profile === 'string') {
    if (profile === 'wasi') return { allowList: [], allowProcImports: false }
    if (profile === 'posix') return { allowList: POSIX_IMPORTS, allowProcImports: true }
    if (profile === 'runtime') return { allowList: { includes: runtimeProvides }, allowProcImports: true }
    throw new Error(`WASM_ADMIT_PROFILE_INVALID:${profile}`)
  }
  return { allowList: profile, allowProcImports: true }
}

/**
 * Unified Wasm admission & lowering pipeline:
 * 1. Lowers exceptions & threads ONCE (`loweredProgram`)
 * 2. Validates `wasi-proc-v3` exports & imports (`validateWasiAbi`)
 * 3. Optionally verifies kernel instrumentation (`instrumentWasmModule`)
 * 4. Optionally produces a prebuilt module (`wasiProcV3Build`)
 *
 * Defaults to a 1 GiB memory cap (`DEFAULT_ADMIT_MEMORY_BYTES`) matching `COMMAND_MEMORY_BYTES`.
 * Preserves structured error `code` and `cause`.
 * @param {Uint8Array | BufferSource} bytes
 * @param {AdmitWasmOptions} [options]
 * @returns {AdmittedWasmProgram}
 */
export function admitWasmProgram(bytes, {
  profile = 'posix',
  allow = undefined,
  limits = undefined,
  instrument = false,
  prebuild = false,
  lowering = 'stopping',
} = {}) {
  const raw = toUint8Array(bytes)
  const { allowList, allowProcImports } = resolveProfile(profile, allow)
  const maxMemoryBytes = limits?.maxMemoryBytes ?? limits?.memoryMaxBytes ?? DEFAULT_ADMIT_MEMORY_BYTES

  /** @type {Uint8Array<ArrayBuffer>} */
  let lowered
  try {
    lowered = loweredProgram(raw)
  } catch (cause) {
    throw admitError('WASM_ADMIT_LOWER_FAILED', `WASM_ADMIT_LOWER_FAILED: ${/** @type {{ message?: string } | null} */ (cause)?.message ?? cause}`, cause)
  }

  /** @type {WebAssembly.Module} */
  let mod
  try {
    mod = validateWasiAbi(lowered, allowList)
  } catch (cause) {
    throw admitError('WASM_ADMIT_ABI_INVALID', /** @type {{ message?: string } | null} */ (cause)?.message ?? String(cause), cause)
  }

  const rawImports = WebAssembly.Module.imports(mod)
  const imports = rawImports.map(({ module, name }) => `${module}.${name}`)
  const extensionImports = [...new Set(
    rawImports.filter(({ module }) => module !== 'wasi_snapshot_preview1').map(({ module, name }) => `${module}.${name}`),
  )].sort()

  /** @type {Uint8Array | null} */
  let instrumented = null
  if (instrument) {
    try {
      const result = instrumentWasmModule(lowered, {
        allowWasiImports: true,
        allowProcImports,
        memoryMaxBytes: maxMemoryBytes,
      })
      instrumented = result instanceof Uint8Array ? result : /** @type {{ wasm?: Uint8Array } | null} */ (result)?.wasm ?? null
    } catch (cause) {
      throw admitError('WASM_ADMIT_INSTRUMENT_FAILED', /** @type {{ message?: string, code?: string } | null} */ (cause)?.message ?? /** @type {{ code?: string } | null} */ (cause)?.code ?? String(cause), cause)
    }
  }

  /** @type {Uint8Array | null} */
  let built = null
  if (prebuild) {
    try {
      built = wasiProcV3Build(raw, { maxMemoryBytes, lowering })
    } catch (cause) {
      throw admitError('WASM_ADMIT_PREBUILD_FAILED', /** @type {{ message?: string } | null} */ (cause)?.message ?? String(cause), cause)
    }
  }

  return { lowered, module: mod, imports, extensionImports, instrumented, built }
}
