// SPDX-License-Identifier: MIT
// Browser-safe unified Wasm admission & lowering pipeline (`wasi-proc-v3`).
// Every build check, package converter, VFS installer and prebuilder routes through this module
// so lowering runs ONCE, ABI rules match the runtime, and structured error codes + causes are kept.
import { instrumentWasmModule, WASM_COMPILE_BUDGET, wasiProcV3Build, wasmCompileCost } from '@chronolog/peer-session/kernel'
import { validateWasiAbi, WASI_ABI } from './wasi-abi.ts'
import { loweredProgram, POSIX_IMPORTS, runtimeProvides } from './wasi-ext.ts'

export { validateWasiAbi, WASI_ABI, loweredProgram, POSIX_IMPORTS, runtimeProvides }

/** Default admission memory cap (1 GiB, matching `COMMAND_MEMORY_BYTES`). */
export const DEFAULT_ADMIT_MEMORY_BYTES = 1024 ** 3

/** What every C program's start code asks for (packages/nix-autoport/start-directory.c), also one that is otherwise plain WASI. */
const START_IMPORTS: readonly string[] = ['wasi_ext.proc_getcwd', 'wasi_ext.proc_ids', 'wasi_ext.proc_chdir']

export type AdmitProfile = 'wasi' | 'posix' | 'runtime'
export type ImportAllowList = Pick<readonly string[], 'includes'>
export interface AdmitWasmOptions {
  profile?: AdmitProfile | ImportAllowList // `'wasi'` (Preview 1, and what the start code asks for), `'posix'` (Preview 1 + runtime `wasi_ext.*`), `'runtime'` (Preview 1 + runtime `wasi_ext.*` & `chronolog_proc.*`), or a custom allow-list. Defaults to `'posix'`.
  allow?: ImportAllowList // explicit allow-list overriding `profile`
  limits?: { maxMemoryBytes?: number, memoryMaxBytes?: number }
  instrument?: boolean // run kernel metering/instrumentation admission check
  prebuild?: boolean // also produce prebuilt `wasiProcV3Build` bytes
  lowering?: import('@chronolog/peer-session/kernel').WasiProcV3Lowering // lowering mode for `prebuild` (default `'stopping'`)
}
export interface AdmittedWasmProgram {
  lowered: Uint8Array<ArrayBuffer>
  module: WebAssembly.Module
  imports: string[]
  extensionImports: string[]
  instrumented: Uint8Array | null
  built: Uint8Array | null
}

function admitError(code: string, message: string, cause?: unknown) {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code })
}

function toUint8Array(bytes: Uint8Array | BufferSource): Uint8Array<ArrayBuffer> {
  if (bytes instanceof Uint8Array) {
    return bytes.buffer instanceof ArrayBuffer
      ? (bytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(bytes)
  }
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
  return new Uint8Array(bytes)
}

/** Whether an error is a WebAssembly compile failure caused by missing `exnref` exception-handling support. */
export function isExnrefCompileError(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false
  const isCompile = cause instanceof WebAssembly.CompileError || cause.name === 'CompileError'
  if (!isCompile) return false
  return /\bexnref\b|value type ['"]?exn['"]?|try_table|throw_ref|exception handling/iu.test(cause.message)
}

/** Actionable guidance when an un-lowered `exnref` Wasm module cannot be compiled by the host engine. */
export const EXNREF_UNSUPPORTED_MESSAGE =
  'This program requires WebAssembly exception handling (exnref), which this browser or engine does not support. ' +
  'Open in Chrome/Edge 137+, Firefox 131+, Safari 18.4+, or Electron 37+, or in older Electron/Chromium pass ' +
  "app.commandLine.appendSwitch('js-flags', '--experimental-wasm-exnref')."

function exnrefOrRejectedError(cause: unknown) {
  if (isExnrefCompileError(cause)) {
    return admitError('WASM_EXNREF_UNSUPPORTED', `WASM_EXNREF_UNSUPPORTED: ${EXNREF_UNSUPPORTED_MESSAGE}`, cause)
  }
  return admitError('WASM_MODULE_REJECTED', `WASM_MODULE_REJECTED: ${(cause as { message?: string } | null)?.message ?? cause}`, cause)
}

/**
 * The `module.name` of every import of a Wasm module, read via `WebAssembly.Module.imports`.
 * On engines without native `exnref` support (e.g. Electron 33 / Chromium 130), falls back to
 * `loweredProgram(raw)` so raw `exnref` binaries can still be inspected and installed cleanly.
 */
export function wasmImportNames(bytes: Uint8Array | BufferSource): string[] {
  const raw = toUint8Array(bytes)
  try {
    const mod = new WebAssembly.Module(raw)
    return WebAssembly.Module.imports(mod).map(({ module, name }) => `${module}.${name}`)
  } catch (cause) {
    if (isExnrefCompileError(cause)) {
      try {
        const mod = new WebAssembly.Module(loweredProgram(raw))
        return WebAssembly.Module.imports(mod).map(({ module, name }) => `${module}.${name}`)
      } catch (lowerCause) {
        throw exnrefOrRejectedError(lowerCause)
      }
    }
    throw admitError('WASM_MODULE_REJECTED', `WASM_MODULE_REJECTED: ${(cause as { message?: string } | null)?.message ?? cause}`, cause)
  }
}

/** What a module may import beyond Preview 1. */
function allowedImports(profile: AdmitProfile | ImportAllowList, allow: ImportAllowList | undefined): ImportAllowList {
  if (allow !== undefined) return allow
  if (typeof profile !== 'string') return profile
  if (profile === 'wasi') return START_IMPORTS
  if (profile === 'posix') return POSIX_IMPORTS
  if (profile === 'runtime') return { includes: runtimeProvides }
  throw new Error(`WASM_ADMIT_PROFILE_INVALID:${profile}`)
}

/**
 * Unified Wasm admission & lowering pipeline:
 * 1. Lowers exceptions & threads ONCE (`loweredProgram`)
 * 2. Validates `wasi-proc-v3` exports & imports (`validateWasiAbi`)
 * 3. Refuses a function no engine compiles in reasonable time (`WASM_COMPILE_BUDGET`)
 * 4. Optionally verifies kernel instrumentation (`instrumentWasmModule`)
 * 5. Optionally produces a prebuilt module (`wasiProcV3Build`)
 *
 * Defaults to a 1 GiB memory cap (`DEFAULT_ADMIT_MEMORY_BYTES`) matching `COMMAND_MEMORY_BYTES`.
 * Preserves structured error `code` and `cause`.
 */
export function admitWasmProgram(bytes: Uint8Array | BufferSource, {
  profile = 'posix',
  allow = undefined,
  limits = undefined,
  instrument = false,
  prebuild = false,
  lowering = 'stopping',
}: AdmitWasmOptions = {}): AdmittedWasmProgram {
  const raw = toUint8Array(bytes)
  const maxMemoryBytes = limits?.maxMemoryBytes ?? limits?.memoryMaxBytes ?? DEFAULT_ADMIT_MEMORY_BYTES

  let lowered: Uint8Array<ArrayBuffer>
  try {
    lowered = loweredProgram(raw)
  } catch (cause) {
    throw admitError('WASM_ADMIT_LOWER_FAILED', `WASM_ADMIT_LOWER_FAILED: ${(cause as { message?: string } | null)?.message ?? cause}`, cause)
  }

  let mod: WebAssembly.Module
  try {
    mod = validateWasiAbi(lowered, allowedImports(profile, allow))
  } catch (cause) {
    if (isExnrefCompileError(cause)) throw exnrefOrRejectedError(cause)
    throw admitError('WASM_ADMIT_ABI_INVALID', (cause as { message?: string } | null)?.message ?? String(cause), cause)
  }

  // An engine takes minutes for such a function, or fails: refused here, before anybody installs it
  const over = wasmCompileCost(lowered)
  if (over !== null) {
    throw admitError('WASM_ADMIT_COMPILE_BUDGET_EXCEEDED',
      `WASM_ADMIT_COMPILE_BUDGET_EXCEEDED: function ${over.functionIndex} has ${over.locals} locals in ${over.blocks} blocks (at most ${WASM_COMPILE_BUDGET} together)`)
  }

  const rawImports = WebAssembly.Module.imports(mod)
  const imports = rawImports.map(({ module, name }) => `${module}.${name}`)
  const extensionImports = [...new Set(
    rawImports.filter(({ module }) => module !== 'wasi_snapshot_preview1').map(({ module, name }) => `${module}.${name}`),
  )].sort()

  let instrumented: Uint8Array | null = null
  if (instrument) {
    try {
      const result = instrumentWasmModule(lowered, {
        allowWasiImports: true,
        allowProcImports: true, // those let in above
        memoryMaxBytes: maxMemoryBytes,
      })
      instrumented = result instanceof Uint8Array ? result : result.bytes
    } catch (cause) {
      throw admitError('WASM_ADMIT_INSTRUMENT_FAILED', (cause as { message?: string, code?: string } | null)?.message ?? (cause as { code?: string } | null)?.code ?? String(cause), cause)
    }
  }

  let built: Uint8Array | null = null
  if (prebuild) {
    try {
      built = wasiProcV3Build(raw, { maxMemoryBytes, lowering })
    } catch (cause) {
      throw admitError('WASM_ADMIT_PREBUILD_FAILED', (cause as { message?: string } | null)?.message ?? String(cause), cause)
    }
  }

  return { lowered, module: mod, imports, extensionImports, instrumented, built }
}
