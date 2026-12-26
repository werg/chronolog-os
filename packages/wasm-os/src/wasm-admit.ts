// SPDX-License-Identifier: MIT
// Browser-safe unified Wasm admission & lowering pipeline (`wasi-proc-v3`).
// Every build check, package converter, VFS installer and prebuilder routes through this module
// so lowering runs ONCE, ABI rules match the runtime, and structured error codes + causes are kept.
import {
  casRef,
  computeBlobDagHash,
  instrumentWasmModule,
  offersCall,
  WASM_COMPILE_BUDGET,
  wasmCompileCost,
  wasiProcV3Build,
} from '@chronolog/peer-session/kernel'
import { sha256Hex } from './internal/util.ts'
import { validateWasiAbi, WASI_ABI } from './wasi-abi.ts'
import { loweredProgram, POSIX_IMPORTS, runtimeProvides } from './wasi-ext.ts'

export { validateWasiAbi, WASI_ABI, loweredProgram, POSIX_IMPORTS, runtimeProvides }

/** Default admission memory cap (1 GiB, matching `COMMAND_MEMORY_BYTES`). */
export const DEFAULT_ADMIT_MEMORY_BYTES = 1024 ** 3

/** Default memory cap for verifiable profiles (64 MiB, caller-overridable up to `DEFAULT_ADMIT_MEMORY_BYTES`). */
export const VERIFIABLE_DEFAULT_MAX_MEMORY_BYTES = 64 * 1024 * 1024

/** Maximum stdout/stderr byte cap for verifiable execution (4 MiB, matching the runtime stream ceiling). */
export const VERIFIABLE_MAX_OUTPUT_BYTES = 4 * 1024 * 1024

/** One-shot `chronolog_proc.*` imports provable by both RISC Zero and SP1 `posix/v1` guests. */
export const RISC0_PROVABLE_PROC_IMPORTS: readonly string[] = Object.freeze([
  'chronolog_proc.log_query',
  'chronolog_proc.sql_query',
  'chronolog_proc.source_query',
  'chronolog_proc.topic_write',
  'chronolog_proc.spawn',
])

/** Additional `chronolog_proc.*` host imports provable by SP1 guests (not RISC Zero). */
export const SP1_EXTRA_PROC_IMPORTS: readonly string[] = Object.freeze([
  'chronolog_proc.zk_verify',
  'chronolog_proc.deflate_raw',
  'chronolog_proc.inflate_raw',
  'chronolog_proc.cas_get',
  'chronolog_proc.cas_put',
])

/** Default verifiable profile: SP1-first, covering RISC Zero + SP1 provable imports plus SP1 host extensions. */
export const DEFAULT_VERIFIABLE_PROFILE = 'verifiable-sp1' as const

/**
 * `wasi_ext.*` imports that are not provable by current ZK guests.
 * In Chronolog 0.7.0, `posix/v1` supports sockets, `map_shared`, `path_chmod`/`fd_chmod`, and
 * signals; only dynamic linking (`env.dl*`) and resident `chronolog_proc.*` calls remain unprovable.
 */
export const UNPROVABLE_WASI_EXT_IMPORTS: readonly string[] = Object.freeze([])

/** Alias of SP1-specific provable `chronolog_proc.*` host imports. */
export const SP1_PROVABLE_PROC_IMPORTS: readonly string[] = SP1_EXTRA_PROC_IMPORTS

const RISC0_PROVABLE_PROC_IMPORT_SET = new Set(RISC0_PROVABLE_PROC_IMPORTS)
const SP1_EXTRA_PROC_IMPORT_SET = new Set(SP1_EXTRA_PROC_IMPORTS)
const UNPROVABLE_WASI_EXT_IMPORT_SET = new Set(UNPROVABLE_WASI_EXT_IMPORTS)

const VERIFIABLE_IMPORTS: ImportAllowList = Object.freeze({
  includes: (name: string) =>
    (name.startsWith('wasi_ext.') && offersCall(name) && !UNPROVABLE_WASI_EXT_IMPORT_SET.has(name)) ||
    RISC0_PROVABLE_PROC_IMPORT_SET.has(name),
})

const VERIFIABLE_SP1_IMPORTS: ImportAllowList = Object.freeze({
  includes: (name: string) =>
    (name.startsWith('wasi_ext.') && offersCall(name) && !UNPROVABLE_WASI_EXT_IMPORT_SET.has(name)) ||
    RISC0_PROVABLE_PROC_IMPORT_SET.has(name) ||
    SP1_EXTRA_PROC_IMPORT_SET.has(name),
})

export type VerifiableAdmitProfile = 'verifiable' | 'verifiable-sp1'
export type VerifiableProver = 'risc0' | 'sp1'
export type AdmitProfile = 'wasi' | 'posix' | 'runtime' | VerifiableAdmitProfile
export type ImportAllowList = Pick<readonly string[], 'includes'>

export interface WasmCompileCostReport {
  cost: number
  budget: number
  withinBudget: boolean
  functionIndex?: number
  locals?: number
  blocks?: number
}

export interface VerifiableAdmissionReport {
  profile: VerifiableAdmitProfile
  provableBy: VerifiableProver[]
  compileCost: WasmCompileCostReport
  hasExportedMemory: boolean
  sp1HostImportsUsed: string[]
  maxMemoryBytes: number
  moduleBlobRef: string
  loweredSha256?: string
}

export interface AssessWasmVerifiabilityOptions {
  /** Target verifiable profile to check blockers against (defaults to `DEFAULT_VERIFIABLE_PROFILE` = `'verifiable-sp1'`). */
  profile?: VerifiableAdmitProfile
}

export interface WasmVerifiabilityAssessment {
  profile: VerifiableAdmitProfile
  provable: boolean
  provableBy: VerifiableProver[]
  compileCost: WasmCompileCostReport
  hasExportedMemory: boolean
  hasStartExport: boolean
  imports: string[]
  extensionImports: string[]
  unprovableImports: string[]
  sp1HostImportsUsed: string[]
  blockers: string[]
  loweredBytes: number | null
}

export interface AdmitWasmOptions {
  profile?: AdmitProfile | ImportAllowList // `'wasi'` (Preview 1 only), `'posix'` (Preview 1 + runtime `wasi_ext.*`), `'runtime'` (Preview 1 + runtime `wasi_ext.*` & `chronolog_proc.*`), `'verifiable'` (RISC Zero + SP1 provable subset), `'verifiable-sp1'` (adds SP1 host imports), or a custom allow-list. Defaults to `'posix'`.
  allow?: ImportAllowList // explicit allow-list overriding `profile`
  limits?: { maxMemoryBytes?: number, memoryMaxBytes?: number }
  instrument?: boolean // run kernel metering/instrumentation admission check
  prebuild?: boolean // also produce prebuilt `wasiProcV3Build` bytes
  lowering?: import('@chronolog/peer-session/kernel').WasiProcV3Lowering // lowering mode for `prebuild` (default `'stopping'`)
  /** Enforce `WASM_COMPILE_BUDGET` on every admission (defaults to `true`; pass `false` explicitly to bypass). */
  enforceCompileBudget?: boolean
}

export interface AdmitVerifiableOptions extends Omit<AdmitWasmOptions, 'profile' | 'allow' | 'enforceCompileBudget'> {
  profile?: VerifiableAdmitProfile
}

export interface AdmittedWasmProgram {
  lowered: Uint8Array<ArrayBuffer>
  module: WebAssembly.Module
  imports: string[]
  extensionImports: string[]
  compileCost: WasmCompileCostReport
  hasExportedMemory: boolean
  instrumented: Uint8Array | null
  built: Uint8Array | null
  verifiableReport: VerifiableAdmissionReport | null
}

export interface AdmittedVerifiableWasmProgram extends AdmittedWasmProgram {
  verifiableReport: VerifiableAdmissionReport & {
    loweredSha256: string
    moduleBlobRef: string
  }
}

function admitError(code: string, message: string, cause?: unknown) {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code })
}

function isVerifiableProfile(profile: AdmitProfile | ImportAllowList): profile is VerifiableAdmitProfile {
  return profile === 'verifiable' || profile === 'verifiable-sp1'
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

/** The `module.name` of every import of a Wasm module, read via `WebAssembly.Module.imports`. */
export function wasmImportNames(bytes: Uint8Array | BufferSource): string[] {
  try {
    const mod = new WebAssembly.Module(toUint8Array(bytes))
    return WebAssembly.Module.imports(mod).map(({ module, name }) => `${module}.${name}`)
  } catch (cause) {
    throw admitError('WASM_MODULE_REJECTED', `WASM_MODULE_REJECTED: ${(cause as { message?: string } | null)?.message ?? cause}`, cause)
  }
}

/** Resolve `profile` / `allow` into `{ allowList, allowProcImports, verifiableProfile }`. */
function resolveProfile(profile: AdmitProfile | ImportAllowList, allow: ImportAllowList | undefined): {
  allowList: ImportAllowList
  allowProcImports: boolean
  verifiableProfile: VerifiableAdmitProfile | null
} {
  const verifiableProfile = isVerifiableProfile(profile) ? profile : null
  if (allow !== undefined) {
    if (verifiableProfile !== null) {
      throw admitError(
        'WASM_ADMIT_ALLOW_INVALID',
        `WASM_ADMIT_ALLOW_INVALID: custom "allow" override cannot be used with verifiable profile "${verifiableProfile}"`,
      )
    }
    return { allowList: allow, allowProcImports: true, verifiableProfile: null }
  }
  if (typeof profile === 'string') {
    if (profile === 'wasi') return { allowList: [], allowProcImports: false, verifiableProfile: null }
    if (profile === 'posix') return { allowList: POSIX_IMPORTS, allowProcImports: true, verifiableProfile: null }
    if (profile === 'runtime') return { allowList: { includes: runtimeProvides }, allowProcImports: true, verifiableProfile: null }
    if (profile === 'verifiable') return { allowList: VERIFIABLE_IMPORTS, allowProcImports: true, verifiableProfile: 'verifiable' }
    if (profile === 'verifiable-sp1') return { allowList: VERIFIABLE_SP1_IMPORTS, allowProcImports: true, verifiableProfile: 'verifiable-sp1' }
    throw new Error(`WASM_ADMIT_PROFILE_INVALID:${profile}`)
  }
  return { allowList: profile, allowProcImports: true, verifiableProfile: null }
}

interface StartFunctionSignature {
  readonly params: readonly number[]
  readonly results: readonly number[]
}

const WASM_VALTYPE_F32 = 0x7d
const WASM_VALTYPE_F64 = 0x7c
const utf8Decoder = new TextDecoder()

/**
 * Inspect the binary Type/Import/Function/Export sections of a valid Wasm module to extract the
 * exact function signature of the exported `_start` function (or `null` if not exported).
 */
function inspectStartFunctionSignature(bytes: Uint8Array): StartFunctionSignature | null {
  if (bytes.byteLength < 8) return null
  let offset = 8
  const readUleb = (): number | null => {
    let result = 0
    let shift = 0
    while (offset < bytes.byteLength && shift < 35) {
      const byte = bytes[offset++]!
      result += (byte & 0x7f) * (2 ** shift)
      if ((byte & 0x80) === 0) return result
      shift += 7
    }
    return null
  }
  const skipLeb = (): boolean => {
    let count = 0
    while (offset < bytes.byteLength && count < 10) {
      const byte = bytes[offset++]!
      if ((byte & 0x80) === 0) return true
      count += 1
    }
    return false
  }
  const skipLimits = (): boolean => {
    if (offset >= bytes.byteLength) return false
    const flags = bytes[offset++]!
    if (!skipLeb()) return false
    if ((flags & 1) !== 0 && !skipLeb()) return false
    return true
  }

  const types: StartFunctionSignature[] = []
  const funcTypeIndices: number[] = []
  let startFuncIndex: number | null = null

  while (offset < bytes.byteLength) {
    const sectionId = bytes[offset++]!
    const sectionLen = readUleb()
    if (sectionLen === null || offset + sectionLen > bytes.byteLength) return null
    const sectionEnd = offset + sectionLen

    if (sectionId === 1) {
      const count = readUleb()
      if (count === null) return null
      for (let i = 0; i < count; i++) {
        if (offset >= sectionEnd) return null
        const form = bytes[offset++]!
        if (form !== 0x60) {
          offset = sectionEnd
          break
        }
        const paramCount = readUleb()
        if (paramCount === null || offset + paramCount > sectionEnd) return null
        const params: number[] = []
        for (let p = 0; p < paramCount; p++) params.push(bytes[offset++]!)
        const resultCount = readUleb()
        if (resultCount === null || offset + resultCount > sectionEnd) return null
        const results: number[] = []
        for (let r = 0; r < resultCount; r++) results.push(bytes[offset++]!)
        types.push({ params, results })
      }
    } else if (sectionId === 2) {
      const count = readUleb()
      if (count === null) return null
      for (let i = 0; i < count; i++) {
        const modLen = readUleb()
        if (modLen === null || offset + modLen > sectionEnd) return null
        offset += modLen
        const nameLen = readUleb()
        if (nameLen === null || offset + nameLen > sectionEnd) return null
        offset += nameLen
        if (offset >= sectionEnd) return null
        const kind = bytes[offset++]!
        if (kind === 0x00) {
          const typeIdx = readUleb()
          if (typeIdx === null) return null
          funcTypeIndices.push(typeIdx)
        } else if (kind === 0x01) {
          if (offset >= sectionEnd) return null
          offset += 1 // elemType
          if (!skipLimits()) return null
        } else if (kind === 0x02) {
          if (!skipLimits()) return null
        } else if (kind === 0x03) {
          if (offset + 2 > sectionEnd) return null
          offset += 2 // valType + mutability
        } else if (kind === 0x04) {
          if (offset >= sectionEnd) return null
          offset += 1 // attribute
          if (readUleb() === null) return null
        } else {
          offset = sectionEnd
          break
        }
      }
    } else if (sectionId === 3) {
      const count = readUleb()
      if (count === null) return null
      for (let i = 0; i < count; i++) {
        const typeIdx = readUleb()
        if (typeIdx === null) return null
        funcTypeIndices.push(typeIdx)
      }
    } else if (sectionId === 7) {
      const count = readUleb()
      if (count === null) return null
      for (let i = 0; i < count; i++) {
        const nameLen = readUleb()
        if (nameLen === null || offset + nameLen > sectionEnd) return null
        const name = utf8Decoder.decode(bytes.subarray(offset, offset + nameLen))
        offset += nameLen
        if (offset >= sectionEnd) return null
        const kind = bytes[offset++]!
        const index = readUleb()
        if (index === null) return null
        if (kind === 0x00 && name === '_start') {
          startFuncIndex = index
        }
      }
    }

    offset = sectionEnd
  }

  if (startFuncIndex === null) return null
  const typeIdx = funcTypeIndices[startFuncIndex]
  if (typeIdx === undefined) return null
  return types[typeIdx] ?? null
}

function describeInvalidStartSignature(sig: StartFunctionSignature | null): string | null {
  if (sig === null) return null
  if (sig.params.length === 0 && sig.results.length === 0) return null
  const hasFloatParam = sig.params.some(t => t === WASM_VALTYPE_F32 || t === WASM_VALTYPE_F64)
  const hasFloatResult = sig.results.some(t => t === WASM_VALTYPE_F32 || t === WASM_VALTYPE_F64)
  if (hasFloatParam || hasFloatResult) {
    return `exported "_start" function must have signature () -> () and cannot use float parameters/results (params=${sig.params.length}, results=${sig.results.length})`
  }
  return `exported "_start" function must have empty signature () -> () (got params=${sig.params.length}, results=${sig.results.length})`
}

function computeCompileCostReport(lowered: Uint8Array<ArrayBuffer>): WasmCompileCostReport {
  const overBudget = wasmCompileCost(lowered)
  if (overBudget === null) {
    return { cost: 0, budget: WASM_COMPILE_BUDGET, withinBudget: true }
  }
  return {
    cost: overBudget.locals * overBudget.blocks,
    budget: WASM_COMPILE_BUDGET,
    withinBudget: false,
    functionIndex: overBudget.functionIndex,
    locals: overBudget.locals,
    blocks: overBudget.blocks,
  }
}

/**
 * Inspect any Wasm module and produce a complete, non-throwing verifiability diagnostic report:
 * which provers can prove it (`provableBy`), compile-budget status (`compileCost`), exported linear
 * memory presence (`hasExportedMemory`), unprovable imports, SP1 host extensions used, and human-
 * actionable `blockers` explaining why a module is or isn't provable.
 */
export function assessWasmVerifiability(
  bytes: Uint8Array | BufferSource,
  options: AssessWasmVerifiabilityOptions = {},
): WasmVerifiabilityAssessment {
  const profile = options.profile ?? DEFAULT_VERIFIABLE_PROFILE
  if (profile !== 'verifiable' && profile !== 'verifiable-sp1') {
    throw new Error(`WASM_ADMIT_PROFILE_INVALID:${String(profile)}`)
  }
  const raw = toUint8Array(bytes)

  let lowered: Uint8Array<ArrayBuffer>
  try {
    lowered = loweredProgram(raw)
  } catch (cause) {
    const detail = (cause as { message?: string } | null)?.message ?? String(cause)
    return {
      profile,
      provable: false,
      provableBy: [],
      compileCost: { cost: 0, budget: WASM_COMPILE_BUDGET, withinBudget: false },
      hasExportedMemory: false,
      hasStartExport: false,
      imports: [],
      extensionImports: [],
      unprovableImports: [],
      sp1HostImportsUsed: [],
      blockers: [`lowering failed: ${detail}`],
      loweredBytes: null,
    }
  }

  let mod: WebAssembly.Module
  try {
    mod = new WebAssembly.Module(lowered)
  } catch (cause) {
    const detail = (cause as { message?: string } | null)?.message ?? String(cause)
    return {
      profile,
      provable: false,
      provableBy: [],
      compileCost: { cost: 0, budget: WASM_COMPILE_BUDGET, withinBudget: false },
      hasExportedMemory: false,
      hasStartExport: false,
      imports: [],
      extensionImports: [],
      unprovableImports: [],
      sp1HostImportsUsed: [],
      blockers: [`invalid Wasm module: ${detail}`],
      loweredBytes: lowered.byteLength,
    }
  }

  const exports = WebAssembly.Module.exports(mod)
  const hasExportedMemory = exports.some(e => e.name === 'memory' && e.kind === 'memory')
  const hasStartExport = exports.some(e => e.name === '_start' && e.kind === 'function')
  const startSigBlocker = hasStartExport ? describeInvalidStartSignature(inspectStartFunctionSignature(lowered)) : null
  const blockers: string[] = []
  if (!hasExportedMemory) blockers.push('missing exported linear memory ("memory")')
  if (!hasStartExport) blockers.push('missing exported "_start" function')
  if (startSigBlocker !== null) blockers.push(startSigBlocker)

  let compileCost: WasmCompileCostReport
  try {
    compileCost = computeCompileCostReport(lowered)
  } catch (cause) {
    const detail = (cause as { message?: string } | null)?.message ?? String(cause)
    compileCost = { cost: WASM_COMPILE_BUDGET + 1, budget: WASM_COMPILE_BUDGET, withinBudget: false }
    blockers.push(`compile cost analysis failed: ${detail}`)
  }
  if (!compileCost.withinBudget && blockers.every(b => !b.startsWith('compile cost'))) {
    blockers.push(
      `function ${compileCost.functionIndex ?? 0} compile cost ${compileCost.cost} (${compileCost.locals ?? 0} locals * ${compileCost.blocks ?? 0} blocks) exceeds budget ${compileCost.budget}`,
    )
  }

  const rawImports = WebAssembly.Module.imports(mod)
  const imports = rawImports.map(({ module, name }) => `${module}.${name}`)
  const extensionImports = [...new Set(
    rawImports.filter(({ module }) => module !== 'wasi_snapshot_preview1').map(({ module, name }) => `${module}.${name}`),
  )].sort()

  const unprovableImportSet = new Set<string>()
  const globallyUnprovableSet = new Set<string>()
  const sp1HostImportSet = new Set<string>()

  for (const { module, name, kind } of rawImports) {
    const fullName = `${module}.${name}`
    if (kind !== 'function') {
      unprovableImportSet.add(fullName)
      globallyUnprovableSet.add(fullName)
      blockers.push(`non-function import "${fullName}" (${kind}) is not provable`)
      continue
    }
    if (module === 'wasi_snapshot_preview1') {
      continue
    }
    if (SP1_EXTRA_PROC_IMPORT_SET.has(fullName)) {
      sp1HostImportSet.add(fullName)
      if (profile === 'verifiable') {
        unprovableImportSet.add(fullName)
        blockers.push(`SP1-only host import "${fullName}" requires profile "verifiable-sp1"`)
      }
      continue
    }
    if (VERIFIABLE_IMPORTS.includes(fullName)) {
      continue
    }
    unprovableImportSet.add(fullName)
    globallyUnprovableSet.add(fullName)
    if (module === 'env' && name.startsWith('dl')) {
      blockers.push(`dynamic linking import "${fullName}" is not provable`)
    } else {
      blockers.push(`unprovable host import "${fullName}"`)
    }
  }

  // Catch any unsupported `wasi_snapshot_preview1.*` imports via `validateWasiAbi`.
  if (hasExportedMemory && hasStartExport && globallyUnprovableSet.size === 0) {
    try {
      validateWasiAbi(lowered, VERIFIABLE_SP1_IMPORTS)
    } catch (cause) {
      const detail = (cause as { message?: string } | null)?.message ?? String(cause)
      const match = /^Forbidden host import: (.+)$/u.exec(detail)
      if (match?.[1]) {
        unprovableImportSet.add(match[1])
        globallyUnprovableSet.add(match[1])
      }
      blockers.push(detail)
    }
  }

  const unprovableImports = [...unprovableImportSet].sort()
  const sp1HostImportsUsed = [...sp1HostImportSet].sort()
  const structurallyProvable =
    hasExportedMemory &&
    hasStartExport &&
    startSigBlocker === null &&
    compileCost.withinBudget &&
    globallyUnprovableSet.size === 0

  const provableBy: VerifiableProver[] = !structurallyProvable
    ? []
    : (sp1HostImportsUsed.length > 0 ? ['sp1'] : ['risc0', 'sp1'])

  const provable = blockers.length === 0 && provableBy.length > 0

  return {
    profile,
    provable,
    provableBy,
    compileCost,
    hasExportedMemory,
    hasStartExport,
    imports,
    extensionImports,
    unprovableImports,
    sp1HostImportsUsed,
    blockers,
    loweredBytes: lowered.byteLength,
  }
}

/**
 * Unified Wasm admission & lowering pipeline:
 * 1. Lowers exceptions & threads ONCE (`loweredProgram`)
 * 2. Always inspects exported linear memory and `wasmCompileCost` against `WASM_COMPILE_BUDGET`
 *    (enforced by default unless `enforceCompileBudget: false` is passed)
 * 3. When a verifiable profile (`'verifiable'` or `'verifiable-sp1'`) is selected, enforces exported
 *    linear memory and rejects unprovable dynamic-linking / host imports
 * 4. Validates `wasi-proc-v3` exports & imports (`validateWasiAbi`)
 * 5. Optionally verifies kernel instrumentation (`instrumentWasmModule`)
 * 6. Optionally produces a prebuilt module (`wasiProcV3Build`)
 *
 * Defaults to a 1 GiB memory cap (`DEFAULT_ADMIT_MEMORY_BYTES`) for non-verifiable profiles and
 * 64 MiB (`VERIFIABLE_DEFAULT_MAX_MEMORY_BYTES`) for verifiable profiles.
 * Preserves structured error `code` and `cause`.
 */
export function admitWasmProgram(bytes: Uint8Array | BufferSource, {
  profile = 'posix',
  allow = undefined,
  limits = undefined,
  instrument = false,
  prebuild = false,
  lowering = 'stopping',
  enforceCompileBudget = true,
}: AdmitWasmOptions = {}): AdmittedWasmProgram {
  const raw = toUint8Array(bytes)
  const { allowList, allowProcImports, verifiableProfile } = resolveProfile(profile, allow)
  const defaultMaxMemory = verifiableProfile !== null ? VERIFIABLE_DEFAULT_MAX_MEMORY_BYTES : DEFAULT_ADMIT_MEMORY_BYTES
  const maxMemoryBytes = limits?.maxMemoryBytes ?? limits?.memoryMaxBytes ?? defaultMaxMemory

  if (verifiableProfile !== null && (!Number.isSafeInteger(maxMemoryBytes) || maxMemoryBytes <= 0 || maxMemoryBytes > DEFAULT_ADMIT_MEMORY_BYTES)) {
    throw admitError(
      'WASM_ADMIT_MEMORY_LIMIT_INVALID',
      `WASM_ADMIT_MEMORY_LIMIT_INVALID: verifiable maxMemoryBytes (${maxMemoryBytes}) must be in (0, ${DEFAULT_ADMIT_MEMORY_BYTES}]`,
    )
  }

  let lowered: Uint8Array<ArrayBuffer>
  try {
    lowered = loweredProgram(raw)
  } catch (cause) {
    throw admitError('WASM_ADMIT_LOWER_FAILED', `WASM_ADMIT_LOWER_FAILED: ${(cause as { message?: string } | null)?.message ?? cause}`, cause)
  }

  let preMod: WebAssembly.Module
  try {
    preMod = new WebAssembly.Module(lowered)
  } catch (cause) {
    throw admitError('WASM_ADMIT_ABI_INVALID', (cause as { message?: string } | null)?.message ?? String(cause), cause)
  }

  const hasExportedMemory = WebAssembly.Module.exports(preMod).some(e => e.name === 'memory' && e.kind === 'memory')

  if (verifiableProfile !== null) {
    if (!hasExportedMemory) {
      throw admitError(
        'WASM_ADMIT_MISSING_MEMORY',
        'WASM_ADMIT_MISSING_MEMORY: verifiable modules must export a linear memory named "memory"',
      )
    }

    const startSigError = describeInvalidStartSignature(inspectStartFunctionSignature(lowered))
    if (startSigError !== null) {
      throw admitError('WASM_ADMIT_START_SIGNATURE_INVALID', `WASM_ADMIT_START_SIGNATURE_INVALID: ${startSigError}`)
    }

    for (const { module, name } of WebAssembly.Module.imports(preMod)) {
      const fullName = `${module}.${name}`
      if (module === 'env' && name.startsWith('dl')) {
        throw admitError(
          'WASM_ADMIT_UNPROVABLE_IMPORT',
          `WASM_ADMIT_UNPROVABLE_IMPORT: dynamic linking import "${fullName}" is not provable in ${verifiableProfile}`,
        )
      }
      if ((module === 'chronolog_proc' || module === 'wasi_ext') && !allowList.includes(fullName)) {
        throw admitError(
          'WASM_ADMIT_UNPROVABLE_IMPORT',
          `WASM_ADMIT_UNPROVABLE_IMPORT: host import "${fullName}" is not provable in ${verifiableProfile}`,
        )
      }
    }
  }

  let compileCost: WasmCompileCostReport
  try {
    compileCost = computeCompileCostReport(lowered)
  } catch (cause) {
    throw admitError(
      'WASM_ADMIT_COMPILE_BUDGET_EXCEEDED',
      `WASM_ADMIT_COMPILE_BUDGET_EXCEEDED: ${(cause as { message?: string } | null)?.message ?? String(cause)}`,
      cause,
    )
  }

  if (verifiableProfile !== null && enforceCompileBudget && !compileCost.withinBudget) {
    throw admitError(
      'WASM_ADMIT_COMPILE_BUDGET_EXCEEDED',
      `WASM_ADMIT_COMPILE_BUDGET_EXCEEDED: function ${compileCost.functionIndex ?? 0} compile cost ${compileCost.cost} (${compileCost.locals ?? 0} locals * ${compileCost.blocks ?? 0} blocks) exceeds budget ${WASM_COMPILE_BUDGET}`,
      compileCost,
    )
  }

  let mod: WebAssembly.Module
  try {
    mod = validateWasiAbi(lowered, allowList)
  } catch (cause) {
    throw admitError('WASM_ADMIT_ABI_INVALID', (cause as { message?: string } | null)?.message ?? String(cause), cause)
  }

  if (verifiableProfile === null && enforceCompileBudget && !compileCost.withinBudget) {
    throw admitError(
      'WASM_ADMIT_COMPILE_BUDGET_EXCEEDED',
      `WASM_ADMIT_COMPILE_BUDGET_EXCEEDED: function ${compileCost.functionIndex ?? 0} compile cost ${compileCost.cost} (${compileCost.locals ?? 0} locals * ${compileCost.blocks ?? 0} blocks) exceeds budget ${WASM_COMPILE_BUDGET}`,
      compileCost,
    )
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
        allowProcImports,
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

  let verifiableReport: VerifiableAdmissionReport | null = null
  if (verifiableProfile !== null) {
    const sp1HostImportsUsed = extensionImports.filter(name => SP1_EXTRA_PROC_IMPORT_SET.has(name))
    const provableBy: VerifiableProver[] = !compileCost.withinBudget
      ? []
      : (sp1HostImportsUsed.length > 0 ? ['sp1'] : ['risc0', 'sp1'])
    verifiableReport = {
      profile: verifiableProfile,
      provableBy,
      compileCost,
      hasExportedMemory,
      sp1HostImportsUsed,
      maxMemoryBytes,
      moduleBlobRef: casRef(computeBlobDagHash(lowered)),
    }
  }

  return { lowered, module: mod, imports, extensionImports, compileCost, hasExportedMemory, instrumented, built, verifiableReport }
}

/**
 * Async verifiable admission helper: admits `bytes` under a verifiable profile (`'verifiable'` or
 * `'verifiable-sp1'`), defaults `instrument` to `true`, and enriches `verifiableReport` with
 * `loweredSha256` (WebCrypto SHA-256 hex) and `moduleBlobRef` (`cas:sha256-...`).
 */
export async function admitVerifiableProgram(
  bytes: Uint8Array | BufferSource,
  options: AdmitVerifiableOptions = {},
): Promise<AdmittedVerifiableWasmProgram> {
  const rawOptions = options as AdmitWasmOptions
  const admitted = admitWasmProgram(bytes, {
    limits: options.limits,
    instrument: options.instrument ?? true,
    prebuild: options.prebuild,
    lowering: options.lowering,
    allow: rawOptions.allow,
    profile: options.profile ?? 'verifiable',
    enforceCompileBudget: true,
  })
  const report = admitted.verifiableReport
  if (report === null) {
    throw admitError('WASM_ADMIT_PROFILE_INVALID', 'WASM_ADMIT_PROFILE_INVALID: expected a verifiable profile')
  }
  const loweredSha256 = await sha256Hex(admitted.lowered)
  return {
    ...admitted,
    verifiableReport: {
      ...report,
      loweredSha256,
    },
  }
}

export const admitVerifiableWasmProgram = admitVerifiableProgram
