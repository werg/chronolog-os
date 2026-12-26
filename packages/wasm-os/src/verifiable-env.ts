// SPDX-License-Identifier: MIT
// Browser-safe: content-addressed Verifiable Environment manifests, ML-DSA-65 environment & SP1 VK
// attestations, verifiable reducer/contract upgrade gates, evidence-carrying artifact provenance
// DAGs, and SLSA v1.1 / in-toto Statement v1 export.

import {
  WASM_COMPILE_BUDGET,
  WASM_RULES_VERSION,
  casRef,
  computeCasHash,
  parseCasRef,
  putBlobDag,
  readBlobDag,
  tryParseCasRef,
  verifyClaim,
  verifyReducerPackage,
  type CasPartition,
  type ContentAddressedStore,
  type SignedClaim,
  type WasmCompileCost,
} from '@chronolog/peer-session/kernel'
import {
  isSignatureHex,
  isSigningPublicKeyHex,
  signMLDSA65,
  verifyMLDSA65,
  type SigningPrivateKey,
} from '@chronolog/peer-session/signing'
import { canonicalJson, sha256Hex } from './internal/util.ts'
import { principalOf } from './principal.ts'
import {
  releaseRevoked,
  verifyRelease,
  type RegistryEntry,
  type ReleaseTrust,
  type ReleaseVerdict,
} from './release-trust.ts'
import { admitWasmProgram } from './wasm-admit.ts'

export const VERIFIABLE_ENV_FORMAT = 'chronolog-verifiable-env/v1'
export const ENV_ATTESTATION_FORMAT = 'chronolog-verifiable-env-attestation/v1'
export const ENV_ATTESTATION_DOMAIN = 'chronolog/verifiable-env-attestation/v1:'
export const UPGRADE_CERTIFICATE_FORMAT = 'chronolog-verifiable-upgrade/v1'
export const UPGRADE_CERTIFICATE_DOMAIN = 'chronolog/verifiable-upgrade/v1:'
export const PROVENANCE_NODE_FORMAT = 'chronolog-artifact-provenance/v1'
export const PROVENANCE_RUN_DOMAIN = 'chronolog/provenance-run/v1:'
export const IN_TOTO_STATEMENT_TYPE = 'https://in-toto.io/Statement/v1'
export const SLSA_PROVENANCE_PREDICATE = 'https://slsa.dev/provenance/v1'

export const DEFAULT_VERIFIABLE_ENV_LIMITS: Readonly<VerifiableEnvLimits> = Object.freeze({
  maxMemoryBytes: 128 * 1024 * 1024,
  maxFuel: 100_000_000,
  maxOutputBytes: 16 * 1024 * 1024,
})

export const DEFAULT_VERIFIABLE_MOUNT_POLICY: Readonly<VerifiableEnvMountPolicy> = Object.freeze({
  allowDriveReads: true,
  allowDriveWrites: false,
  allowLogQueries: false,
  allowSp1HostImports: false,
  allowNetwork: false,
})

const HEX_64 = /^[0-9a-f]{64}$/u
const VK_HASH_RE = /^(?:0x)?[0-9a-f]{64}$/iu
const KEY_OR_ID = /^(?:[0-9a-f]{64}|[0-9a-f]{3904})$/u

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export interface VerifiableError extends Error {
  readonly code: string
  readonly cost?: WasmCompileCost
}

function verifiableError(code: string, message: string, options?: { cause?: unknown, cost?: WasmCompileCost }): VerifiableError {
  const err = new Error(`${code}: ${message}`, options?.cause !== undefined ? { cause: options.cause } : undefined) as VerifiableError & {
    code: string
    cost?: WasmCompileCost
  }
  err.code = code
  if (options?.cost !== undefined) err.cost = options.cost
  return err
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

function hexToBytes(hex: string): Uint8Array {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/u.test(hex)) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_HEX', 'Invalid hexadecimal encoding')
  }
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function toArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? (bytes as Uint8Array<ArrayBuffer>)
    : new Uint8Array(bytes)
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function assertPositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_LIMIT', `${field} must be a positive safe integer`)
  }
  return value
}

function assertOptionalCasRef(ref: string | null | undefined, field: string): string | null {
  if (ref === undefined || ref === null) return null
  if (typeof ref !== 'string' || tryParseCasRef(ref) === null) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_REF', `${field} must be a valid cas:sha256-<64-hex> reference`)
  }
  return ref
}

function assertRequiredCasRef(ref: unknown, field: string): string {
  if (typeof ref !== 'string' || tryParseCasRef(ref) === null) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_REF', `${field} must be a valid cas:sha256-<64-hex> reference`)
  }
  return ref
}

function assertOptionalVkHash(value: string | null | undefined, field: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !VK_HASH_RE.test(value)) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_VK_HASH', `${field} must be a 64-hex (optionally 0x-prefixed) hash`)
  }
  return value.toLowerCase()
}

function normalizeTrustedPrincipals(list: readonly string[]): Set<string> {
  const out = new Set<string>()
  for (const item of list) {
    if (typeof item !== 'string' || !KEY_OR_ID.test(item)) {
      throw verifiableError('VERIFIABLE_ENV_INVALID_SIGNER', 'Trusted signer must be a 64-hex principal id or 3904-hex ML-DSA-65 public key')
    }
    out.add(principalOf(item))
  }
  return out
}

// ============================================================================
// 1. Verifiable Environment Manifest (`chronolog-verifiable-env/v1`)
// ============================================================================

export interface VerifiablePackageLimits {
  readonly maxMemoryBytes?: number
  readonly maxFuel?: number
}

export interface VerifiableEnvLimits {
  readonly maxMemoryBytes: number
  readonly maxFuel: number
  readonly maxOutputBytes: number
}

export interface VerifiableEnvMountPolicy {
  readonly allowDriveReads: boolean
  readonly allowDriveWrites: boolean
  readonly allowLogQueries: boolean
  readonly allowSp1HostImports: boolean
  readonly allowNetwork: false
}

export interface VerifiablePackageSpec {
  readonly name: string
  readonly version?: string
  readonly wasmBytes?: Uint8Array
  readonly loweredRef?: string
  readonly moduleRef?: string
  readonly limits?: VerifiablePackageLimits
  readonly drvRef?: string | null
  readonly sp1VkHash?: string | null
  readonly compileProofRef?: string | null
  readonly buildAttestations?: readonly SignedClaim<'build'>[]
  readonly propertyVerdictRef?: string | null
}

export interface VerifiableEnvPackageCompileCost {
  readonly budget: number
  readonly withinBudget: true
  readonly byteLength: number
}

export interface VerifiableEnvPackageRecord {
  readonly version: string | null
  readonly moduleRef: string
  readonly loweredRef: string
  readonly compileCost: VerifiableEnvPackageCompileCost
  readonly limits: {
    readonly maxMemoryBytes: number
    readonly maxFuel: number
  }
  readonly drvRef: string | null
  readonly sp1VkHash: string | null
  readonly compileProofRef: string | null
  readonly propertyVerdictRef: string | null
  readonly buildAttestations?: readonly SignedClaim<'build'>[]
}

export interface VerifiableEnvManifest {
  readonly format: typeof VERIFIABLE_ENV_FORMAT
  readonly name: string
  readonly runtimeRules: string
  readonly baseHost: string | null
  readonly compiler: string | null
  readonly limits: VerifiableEnvLimits
  readonly mountPolicy: VerifiableEnvMountPolicy
  readonly initialVfsRoot: string | null
  readonly packages: Readonly<Record<string, VerifiableEnvPackageRecord>>
}

export interface VerifiableEnvSpec {
  readonly name: string
  readonly runtimeRules?: string
  readonly baseHost?: string | null
  readonly compiler?: string | null
  readonly limits?: Partial<VerifiableEnvLimits>
  readonly mountPolicy?: Partial<Omit<VerifiableEnvMountPolicy, 'allowNetwork'>> & { readonly allowNetwork?: false }
  readonly initialVfsRoot?: string | null
  readonly packages: readonly VerifiablePackageSpec[] | Readonly<Record<string, Omit<VerifiablePackageSpec, 'name'> & { readonly name?: string }>>
  readonly partition?: CasPartition
}

export interface VerifiableEnvArtifact {
  readonly envRoot: string
  readonly manifest: VerifiableEnvManifest
  readonly manifestBytes: Uint8Array
}

export interface VerifyVerifiableEnvResult {
  readonly ok: boolean
  readonly code: string | null
  readonly reason: string | null
  readonly envRoot: string
  readonly manifest: VerifiableEnvManifest | null
  readonly verifiedPackages: readonly string[]
}

function admitEnvPackageWasm(
  rawBytes: Uint8Array<ArrayBuffer>,
  pkgName: string,
  mountPolicy: VerifiableEnvMountPolicy,
  pkgLimits: { readonly maxMemoryBytes: number },
): { readonly lowered: Uint8Array<ArrayBuffer>, readonly compileCost: VerifiableEnvPackageCompileCost } {
  const profile = mountPolicy.allowSp1HostImports ? 'verifiable-sp1' : 'verifiable'
  try {
    const admitted = admitWasmProgram(rawBytes, {
      profile,
      instrument: true,
      limits: { maxMemoryBytes: pkgLimits.maxMemoryBytes },
    })
    return {
      lowered: admitted.lowered,
      compileCost: {
        budget: WASM_COMPILE_BUDGET,
        withinBudget: true,
        byteLength: admitted.lowered.byteLength,
      },
    }
  } catch (cause) {
    const code = (cause as { code?: string } | null)?.code
    const msg = cause instanceof Error ? cause.message : String(cause)
    if (code === 'WASM_ADMIT_LOWER_FAILED') {
      throw verifiableError('VERIFIABLE_ENV_LOWER_FAILED', `Package "${pkgName}" lowering failed: ${msg}`, { cause })
    }
    if (code === 'WASM_ADMIT_MISSING_MEMORY') {
      throw verifiableError('VERIFIABLE_ENV_MISSING_MEMORY', `Package "${pkgName}": ${msg}`, { cause })
    }
    if (code === 'WASM_ADMIT_UNPROVABLE_IMPORT') {
      throw verifiableError('VERIFIABLE_ENV_UNPROVABLE_IMPORT', `Package "${pkgName}": ${msg}`, { cause })
    }
    if (code === 'WASM_ADMIT_COMPILE_BUDGET_EXCEEDED') {
      const inner = (cause as { cause?: { functionIndex?: number, locals?: number, blocks?: number } } | null)?.cause
      const cost: WasmCompileCost | undefined =
        inner && typeof inner.functionIndex === 'number' && typeof inner.locals === 'number' && typeof inner.blocks === 'number'
          ? { functionIndex: inner.functionIndex, locals: inner.locals, blocks: inner.blocks }
          : undefined
      throw verifiableError('VERIFIABLE_ENV_COMPILE_BUDGET_EXCEEDED', `Package "${pkgName}": ${msg}`, { cause, cost })
    }
    if (code === 'WASM_ADMIT_MEMORY_LIMIT_INVALID') {
      throw verifiableError('VERIFIABLE_ENV_INVALID_LIMIT', `Package "${pkgName}": ${msg}`, { cause })
    }
    if (code === 'WASM_ADMIT_INSTRUMENT_FAILED') {
      throw verifiableError('VERIFIABLE_ENV_INSTRUMENT_FAILED', `Package "${pkgName}": ${msg}`, { cause })
    }
    if (code === 'WASM_ADMIT_START_SIGNATURE_INVALID') {
      throw verifiableError('VERIFIABLE_ENV_ABI_INVALID', `Package "${pkgName}": ${msg}`, { cause })
    }
    if (msg.startsWith('Forbidden host import:')) {
      throw verifiableError('VERIFIABLE_ENV_UNPROVABLE_IMPORT', `Package "${pkgName}": ${msg}`, { cause })
    }
    if (msg.includes('memory')) {
      throw verifiableError('VERIFIABLE_ENV_MISSING_MEMORY', `Package "${pkgName}": ${msg}`, { cause })
    }
    throw verifiableError('VERIFIABLE_ENV_ABI_INVALID', `Package "${pkgName}": ${msg}`, { cause })
  }
}

function validatePackageBuildAttestations(
  pkgName: string,
  attestations: readonly SignedClaim<'build'>[] | undefined,
  moduleRef: string,
  loweredRef: string,
  drvRef: string | null,
): void {
  if (attestations === undefined) return
  if (!Array.isArray(attestations)) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_BUILD_CLAIM', `Package "${pkgName}" buildAttestations must be an array`)
  }
  for (const claim of attestations) {
    if (!claim || typeof claim !== 'object' || Array.isArray(claim) || !verifyClaim(claim, 'build')) {
      throw verifiableError('VERIFIABLE_ENV_INVALID_BUILD_CLAIM', `Package "${pkgName}" has an invalid build attestation`)
    }
    if (claim.payload.outputRef !== moduleRef && claim.payload.outputRef !== loweredRef) {
      throw verifiableError(
        'VERIFIABLE_ENV_BUILD_CLAIM_MISMATCH',
        `Package "${pkgName}" build attestation outputRef does not match moduleRef or loweredRef`,
      )
    }
    if (drvRef === null || claim.payload.drvRef !== drvRef) {
      throw verifiableError(
        'VERIFIABLE_ENV_BUILD_CLAIM_MISMATCH',
        `Package "${pkgName}" build attestation drvRef does not match package drvRef`,
      )
    }
  }
}

/** Collect deterministic sorted unique CAS hashes referenced by a verifiable environment manifest. */
export function collectManifestLinks(manifest: VerifiableEnvManifest): string[] {
  const links = new Set<string>()
  const addRef = (ref: string | null | undefined) => {
    if (typeof ref === 'string') {
      const hash = tryParseCasRef(ref)
      if (hash !== null) links.add(hash)
    }
  }
  addRef(manifest.initialVfsRoot)
  for (const name of Object.keys(manifest.packages).sort()) {
    const pkg = manifest.packages[name]
    if (!pkg) continue
    addRef(pkg.moduleRef)
    addRef(pkg.loweredRef)
    addRef(pkg.drvRef)
    addRef(pkg.compileProofRef)
    addRef(pkg.propertyVerdictRef)
  }
  return [...links].sort()
}

/** Compute the canonical CAS `envRoot` and serialized bytes for a `VerifiableEnvManifest` without writing to CAS. */
export function computeVerifiableEnvRoot(manifest: VerifiableEnvManifest): { readonly envRoot: string, readonly manifestBytes: Uint8Array } {
  const manifestBytes = encoder.encode(canonicalJson(manifest))
  const links = collectManifestLinks(manifest)
  const envRoot = casRef(computeCasHash(manifestBytes, links))
  return { envRoot, manifestBytes }
}

function normalizePackageSpecs(raw: VerifiableEnvSpec['packages']): VerifiablePackageSpec[] {
  const list: VerifiablePackageSpec[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) list.push(item)
  } else {
    for (const [key, item] of Object.entries(raw)) {
      list.push({ ...item, name: item.name ?? key })
    }
  }
  list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const seen = new Set<string>()
  for (const pkg of list) {
    if (typeof pkg.name !== 'string' || pkg.name.trim().length === 0) {
      throw verifiableError('VERIFIABLE_ENV_INVALID_PACKAGE', 'Package name must be a non-empty string')
    }
    if (seen.has(pkg.name)) {
      throw verifiableError('VERIFIABLE_ENV_DUPLICATE_PACKAGE', `Duplicate package "${pkg.name}"`)
    }
    seen.add(pkg.name)
  }
  return list
}

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | readonly JsonValue[] | JsonObject
export interface JsonObject {
  readonly [key: string]: JsonValue | undefined
}

interface RawVerifiableEnvLimits {
  readonly maxMemoryBytes?: unknown
  readonly maxFuel?: unknown
  readonly maxOutputBytes?: unknown
}

interface RawVerifiableEnvMountPolicy {
  readonly allowDriveReads?: unknown
  readonly allowDriveWrites?: unknown
  readonly allowLogQueries?: unknown
  readonly allowSp1HostImports?: unknown
  readonly allowNetwork?: unknown
}

interface RawVerifiableCompileCost {
  readonly budget?: unknown
  readonly withinBudget?: unknown
  readonly byteLength?: unknown
}

interface RawVerifiablePackageLimits {
  readonly maxMemoryBytes?: unknown
  readonly maxFuel?: unknown
}

interface RawVerifiablePackageRecord {
  readonly version?: unknown
  readonly moduleRef?: unknown
  readonly loweredRef?: unknown
  readonly drvRef?: unknown
  readonly compileProofRef?: unknown
  readonly propertyVerdictRef?: unknown
  readonly sp1VkHash?: unknown
  readonly compileCost?: unknown
  readonly limits?: unknown
  readonly buildAttestations?: unknown
}

interface RawVerifiableEnvManifest {
  readonly format?: unknown
  readonly name?: unknown
  readonly runtimeRules?: unknown
  readonly baseHost?: unknown
  readonly compiler?: unknown
  readonly limits?: unknown
  readonly mountPolicy?: unknown
  readonly initialVfsRoot?: unknown
  readonly packages?: unknown
}

function assertValidManifestShape(raw: unknown): VerifiableEnvManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_MANIFEST', 'Manifest must be a JSON object')
  }
  const obj = raw as RawVerifiableEnvManifest
  if (obj.format !== VERIFIABLE_ENV_FORMAT) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_MANIFEST', `Unexpected manifest format: ${String(obj.format)}`)
  }
  if (typeof obj.name !== 'string' || obj.name.trim().length === 0) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_MANIFEST', 'Manifest name must be a non-empty string')
  }
  if (typeof obj.runtimeRules !== 'string' || obj.runtimeRules.length === 0) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_MANIFEST', 'Manifest runtimeRules must be a non-empty string')
  }
  if (obj.baseHost !== null && typeof obj.baseHost !== 'string') {
    throw verifiableError('VERIFIABLE_ENV_INVALID_MANIFEST', 'Manifest baseHost must be a string or null')
  }
  if (obj.compiler !== null && typeof obj.compiler !== 'string') {
    throw verifiableError('VERIFIABLE_ENV_INVALID_MANIFEST', 'Manifest compiler must be a string or null')
  }

  const limits = obj.limits as RawVerifiableEnvLimits | undefined
  if (!limits || typeof limits !== 'object') {
    throw verifiableError('VERIFIABLE_ENV_INVALID_MANIFEST', 'Manifest limits missing')
  }
  const envMaxMemoryBytes = assertPositiveInt(limits.maxMemoryBytes, 'limits.maxMemoryBytes')
  const envMaxFuel = assertPositiveInt(limits.maxFuel, 'limits.maxFuel')
  assertPositiveInt(limits.maxOutputBytes, 'limits.maxOutputBytes')

  const mountPolicy = obj.mountPolicy as RawVerifiableEnvMountPolicy | undefined
  if (!mountPolicy || typeof mountPolicy !== 'object') {
    throw verifiableError('VERIFIABLE_ENV_INVALID_MANIFEST', 'Manifest mountPolicy missing')
  }
  if (mountPolicy.allowNetwork !== false) {
    throw verifiableError('VERIFIABLE_ENV_NETWORK_FORBIDDEN', 'Deterministic verifiable environments cannot enable network access')
  }
  for (const flag of ['allowDriveReads', 'allowDriveWrites', 'allowLogQueries', 'allowSp1HostImports'] as const) {
    if (typeof mountPolicy[flag] !== 'boolean') {
      throw verifiableError('VERIFIABLE_ENV_INVALID_MANIFEST', `mountPolicy.${flag} must be a boolean`)
    }
  }

  assertOptionalCasRef(obj.initialVfsRoot as string | null | undefined, 'initialVfsRoot')

  const pkgs = obj.packages
  if (!pkgs || typeof pkgs !== 'object' || Array.isArray(pkgs)) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_MANIFEST', 'Manifest packages must be an object')
  }
  for (const [pkgName, entry] of Object.entries(pkgs as Readonly<Record<string, RawVerifiablePackageRecord | undefined>>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw verifiableError('VERIFIABLE_ENV_INVALID_MANIFEST', `Invalid package record for "${pkgName}"`)
    }
    const rec = entry
    if (rec.version !== null && typeof rec.version !== 'string') {
      throw verifiableError('VERIFIABLE_ENV_INVALID_MANIFEST', `packages.${pkgName}.version must be a string or null`)
    }
    if (rec.buildAttestations !== undefined && !Array.isArray(rec.buildAttestations)) {
      throw verifiableError('VERIFIABLE_ENV_INVALID_MANIFEST', `packages.${pkgName}.buildAttestations must be an array`)
    }
    assertRequiredCasRef(rec.moduleRef, `packages.${pkgName}.moduleRef`)
    assertRequiredCasRef(rec.loweredRef, `packages.${pkgName}.loweredRef`)
    assertOptionalCasRef(rec.drvRef as string | null | undefined, `packages.${pkgName}.drvRef`)
    assertOptionalCasRef(rec.compileProofRef as string | null | undefined, `packages.${pkgName}.compileProofRef`)
    assertOptionalCasRef(rec.propertyVerdictRef as string | null | undefined, `packages.${pkgName}.propertyVerdictRef`)
    assertOptionalVkHash(rec.sp1VkHash as string | null | undefined, `packages.${pkgName}.sp1VkHash`)
    const cc = rec.compileCost as RawVerifiableCompileCost | undefined
    if (!cc || typeof cc !== 'object' || cc.withinBudget !== true || typeof cc.budget !== 'number' || typeof cc.byteLength !== 'number') {
      throw verifiableError('VERIFIABLE_ENV_INVALID_MANIFEST', `Invalid compileCost for "${pkgName}"`)
    }
    const pkgLimits = rec.limits as RawVerifiablePackageLimits | undefined
    if (!pkgLimits || typeof pkgLimits !== 'object') {
      throw verifiableError('VERIFIABLE_ENV_INVALID_MANIFEST', `Missing limits for "${pkgName}"`)
    }
    const pkgMaxMemoryBytes = assertPositiveInt(pkgLimits.maxMemoryBytes, `packages.${pkgName}.limits.maxMemoryBytes`)
    const pkgMaxFuel = assertPositiveInt(pkgLimits.maxFuel, `packages.${pkgName}.limits.maxFuel`)
    if (pkgMaxMemoryBytes > envMaxMemoryBytes) {
      throw verifiableError(
        'VERIFIABLE_ENV_INVALID_LIMIT',
        `packages.${pkgName}.limits.maxMemoryBytes (${pkgMaxMemoryBytes}) exceeds manifest limits.maxMemoryBytes (${envMaxMemoryBytes})`,
      )
    }
    if (pkgMaxFuel > envMaxFuel) {
      throw verifiableError(
        'VERIFIABLE_ENV_INVALID_LIMIT',
        `packages.${pkgName}.limits.maxFuel (${pkgMaxFuel}) exceeds manifest limits.maxFuel (${envMaxFuel})`,
      )
    }
  }

  return raw as VerifiableEnvManifest
}

/**
 * Build, validate, and store a canonical content-addressed `chronolog-verifiable-env/v1` manifest
 * into `cas`. Every package is lowered once, checked against WASI/unprovable-import/memory/budget
 * admission rules, and stored by content address.
 */
export async function createVerifiableEnv(
  cas: ContentAddressedStore,
  spec: VerifiableEnvSpec,
): Promise<VerifiableEnvArtifact> {
  if (typeof spec.name !== 'string' || spec.name.trim().length === 0) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_NAME', 'Environment name must be a non-empty string')
  }
  const rawMount = spec.mountPolicy as (Partial<Omit<VerifiableEnvMountPolicy, 'allowNetwork'>> & { allowNetwork?: boolean }) | undefined
  if (rawMount?.allowNetwork === true) {
    throw verifiableError('VERIFIABLE_ENV_NETWORK_FORBIDDEN', 'Network access is forbidden inside deterministic verifiable environments')
  }

  const partition: CasPartition = spec.partition ?? 'public'
  const limits: VerifiableEnvLimits = {
    maxMemoryBytes: assertPositiveInt(spec.limits?.maxMemoryBytes ?? DEFAULT_VERIFIABLE_ENV_LIMITS.maxMemoryBytes, 'limits.maxMemoryBytes'),
    maxFuel: assertPositiveInt(spec.limits?.maxFuel ?? DEFAULT_VERIFIABLE_ENV_LIMITS.maxFuel, 'limits.maxFuel'),
    maxOutputBytes: assertPositiveInt(spec.limits?.maxOutputBytes ?? DEFAULT_VERIFIABLE_ENV_LIMITS.maxOutputBytes, 'limits.maxOutputBytes'),
  }
  const mountPolicy: VerifiableEnvMountPolicy = {
    allowDriveReads: rawMount?.allowDriveReads ?? DEFAULT_VERIFIABLE_MOUNT_POLICY.allowDriveReads,
    allowDriveWrites: rawMount?.allowDriveWrites ?? DEFAULT_VERIFIABLE_MOUNT_POLICY.allowDriveWrites,
    allowLogQueries: rawMount?.allowLogQueries ?? DEFAULT_VERIFIABLE_MOUNT_POLICY.allowLogQueries,
    allowSp1HostImports: rawMount?.allowSp1HostImports ?? DEFAULT_VERIFIABLE_MOUNT_POLICY.allowSp1HostImports,
    allowNetwork: false,
  }
  const initialVfsRoot = assertOptionalCasRef(spec.initialVfsRoot, 'initialVfsRoot')
  const packageSpecs = normalizePackageSpecs(spec.packages)

  const packages: Record<string, VerifiableEnvPackageRecord> = {}

  for (const pkg of packageSpecs) {
    const declaredModuleRef = assertOptionalCasRef(pkg.moduleRef, `packages.${pkg.name}.moduleRef`)
    const declaredLoweredRef = assertOptionalCasRef(pkg.loweredRef, `packages.${pkg.name}.loweredRef`)
    const drvRef = assertOptionalCasRef(pkg.drvRef, `packages.${pkg.name}.drvRef`)
    const compileProofRef = assertOptionalCasRef(pkg.compileProofRef, `packages.${pkg.name}.compileProofRef`)
    const propertyVerdictRef = assertOptionalCasRef(pkg.propertyVerdictRef, `packages.${pkg.name}.propertyVerdictRef`)
    const sp1VkHash = assertOptionalVkHash(pkg.sp1VkHash, `packages.${pkg.name}.sp1VkHash`)

    const pkgLimits = {
      maxMemoryBytes: assertPositiveInt(pkg.limits?.maxMemoryBytes ?? limits.maxMemoryBytes, `packages.${pkg.name}.limits.maxMemoryBytes`),
      maxFuel: assertPositiveInt(pkg.limits?.maxFuel ?? limits.maxFuel, `packages.${pkg.name}.limits.maxFuel`),
    }
    if (pkgLimits.maxMemoryBytes > limits.maxMemoryBytes) {
      throw verifiableError(
        'VERIFIABLE_ENV_INVALID_LIMIT',
        `packages.${pkg.name}.limits.maxMemoryBytes (${pkgLimits.maxMemoryBytes}) exceeds manifest limits.maxMemoryBytes (${limits.maxMemoryBytes})`,
      )
    }
    if (pkgLimits.maxFuel > limits.maxFuel) {
      throw verifiableError(
        'VERIFIABLE_ENV_INVALID_LIMIT',
        `packages.${pkg.name}.limits.maxFuel (${pkgLimits.maxFuel}) exceeds manifest limits.maxFuel (${limits.maxFuel})`,
      )
    }

    let moduleRef: string
    let rawBytes: Uint8Array<ArrayBuffer>

    if (pkg.wasmBytes !== undefined) {
      rawBytes = toArrayBufferBytes(pkg.wasmBytes)
      const storedRaw = await putBlobDag(cas, rawBytes, partition)
      const computedModuleRef = casRef(storedRaw.hash)
      if (declaredModuleRef !== null && declaredModuleRef !== computedModuleRef) {
        throw verifiableError('VERIFIABLE_ENV_MODULE_REF_MISMATCH', `Package "${pkg.name}" moduleRef does not match wasmBytes`)
      }
      moduleRef = computedModuleRef
    } else if (declaredModuleRef !== null) {
      const readRaw = await readBlobDag(cas, parseCasRef(declaredModuleRef), partition)
      if (readRaw === null) {
        throw verifiableError('VERIFIABLE_ENV_BLOB_MISSING', `Package "${pkg.name}" moduleRef ${declaredModuleRef} not found in CAS`)
      }
      moduleRef = declaredModuleRef
      rawBytes = toArrayBufferBytes(readRaw)
    } else if (declaredLoweredRef !== null) {
      const readLowered = await readBlobDag(cas, parseCasRef(declaredLoweredRef), partition)
      if (readLowered === null) {
        throw verifiableError('VERIFIABLE_ENV_BLOB_MISSING', `Package "${pkg.name}" loweredRef ${declaredLoweredRef} not found in CAS`)
      }
      moduleRef = declaredLoweredRef
      rawBytes = toArrayBufferBytes(readLowered)
    } else {
      throw verifiableError('VERIFIABLE_ENV_PACKAGE_EMPTY', `Package "${pkg.name}" must supply wasmBytes, moduleRef, or loweredRef`)
    }

    const { lowered, compileCost } = admitEnvPackageWasm(rawBytes, pkg.name, mountPolicy, pkgLimits)
    const storedLowered = await putBlobDag(cas, lowered, partition)
    const loweredRef = casRef(storedLowered.hash)
    if (declaredLoweredRef !== null && declaredLoweredRef !== loweredRef) {
      throw verifiableError('VERIFIABLE_ENV_LOWERED_REF_MISMATCH', `Package "${pkg.name}" loweredRef does not match lowered Wasm bytes`)
    }

    validatePackageBuildAttestations(pkg.name, pkg.buildAttestations, moduleRef, loweredRef, drvRef)

    packages[pkg.name] = {
      version: pkg.version ?? null,
      moduleRef,
      loweredRef,
      compileCost,
      limits: pkgLimits,
      drvRef,
      sp1VkHash,
      compileProofRef,
      propertyVerdictRef,
      ...(pkg.buildAttestations && pkg.buildAttestations.length > 0 ? { buildAttestations: [...pkg.buildAttestations] } : {}),
    }
  }

  const manifest: VerifiableEnvManifest = {
    format: VERIFIABLE_ENV_FORMAT,
    name: spec.name,
    runtimeRules: spec.runtimeRules ?? WASM_RULES_VERSION,
    baseHost: spec.baseHost ?? null,
    compiler: spec.compiler ?? null,
    limits,
    mountPolicy,
    initialVfsRoot,
    packages,
  }

  const manifestBytes = encoder.encode(canonicalJson(manifest))
  const links = collectManifestLinks(manifest)
  const hash = await cas.put(manifestBytes, links, partition)
  return { envRoot: casRef(hash), manifest, manifestBytes }
}

/** Read and canonical-digest-check a `chronolog-verifiable-env/v1` manifest from CAS. Returns null if absent. */
export async function readVerifiableEnv(
  cas: ContentAddressedStore,
  envRoot: string,
  partition: CasPartition | 'any' = 'any',
): Promise<VerifiableEnvArtifact | null> {
  const hash = tryParseCasRef(envRoot)
  if (hash === null) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_REF', `Invalid envRoot: ${envRoot}`)
  }
  const node = await cas.get(hash, partition)
  if (node === null) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(decoder.decode(node.bytes))
  } catch (cause) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_JSON', 'Environment manifest is not valid JSON', { cause })
  }
  const manifest = assertValidManifestShape(parsed)
  const expectedBytes = encoder.encode(canonicalJson(manifest))
  const expectedLinks = collectManifestLinks(manifest)
  const recomputedHash = computeCasHash(expectedBytes, expectedLinks)
  if (!bytesEqual(node.bytes, expectedBytes) || recomputedHash !== hash) {
    throw verifiableError('VERIFIABLE_ENV_DIGEST_MISMATCH', `Manifest bytes or links do not match canonical envRoot ${envRoot}`)
  }
  return { envRoot, manifest, manifestBytes: expectedBytes }
}

/**
 * Verify a stored verifiable environment: recomputes canonical digest byte-for-byte against
 * `envRoot`, checks optional `expectedManifest`, verifies every referenced package blob exists in
 * CAS, and re-runs Wasm admission checks (memory export, no dlopen/unprovable imports, compile budget).
 */
export async function verifyVerifiableEnv(
  cas: ContentAddressedStore,
  envRoot: string,
  expectedManifest?: VerifiableEnvManifest,
  options: { readonly partition?: CasPartition | 'any' } = {},
): Promise<VerifyVerifiableEnvResult> {
  const partition = options.partition ?? 'any'
  const fail = (code: string, reason: string, manifest: VerifiableEnvManifest | null = null, verifiedPackages: string[] = []): VerifyVerifiableEnvResult => ({
    ok: false,
    code,
    reason,
    envRoot,
    manifest,
    verifiedPackages,
  })

  if (typeof envRoot !== 'string' || tryParseCasRef(envRoot) === null) {
    return fail('VERIFIABLE_ENV_INVALID_REF', `Invalid envRoot: ${String(envRoot)}`)
  }

  let loaded: VerifiableEnvArtifact | null
  try {
    loaded = await readVerifiableEnv(cas, envRoot, partition)
  } catch (err) {
    const code = (err as { code?: string } | null)?.code ?? 'VERIFIABLE_ENV_TAMPERED'
    return fail(code, err instanceof Error ? err.message : String(err))
  }
  if (loaded === null) {
    return fail('VERIFIABLE_ENV_NOT_FOUND', `Verifiable environment ${envRoot} not found in CAS`)
  }

  const { manifest } = loaded
  if (expectedManifest !== undefined && canonicalJson(manifest) !== canonicalJson(expectedManifest)) {
    return fail('VERIFIABLE_ENV_MANIFEST_MISMATCH', 'Stored manifest does not match expectedManifest', manifest)
  }

  if (manifest.initialVfsRoot !== null) {
    const vfsNode = await cas.get(parseCasRef(manifest.initialVfsRoot), partition)
    if (vfsNode === null) {
      return fail('VERIFIABLE_ENV_VFS_MISSING', `Initial VFS root ${manifest.initialVfsRoot} not found in CAS`, manifest)
    }
  }

  const verifiedPackages: string[] = []
  for (const pkgName of Object.keys(manifest.packages).sort()) {
    const pkg = manifest.packages[pkgName]
    if (!pkg) continue

    let moduleBytes: Uint8Array | null
    let loweredBytes: Uint8Array | null
    try {
      moduleBytes = await readBlobDag(cas, parseCasRef(pkg.moduleRef), partition)
      loweredBytes = await readBlobDag(cas, parseCasRef(pkg.loweredRef), partition)
    } catch (err) {
      return fail('VERIFIABLE_ENV_TAMPERED', `Package "${pkgName}" blob read failed: ${err instanceof Error ? err.message : String(err)}`, manifest, verifiedPackages)
    }

    if (moduleBytes === null) {
      return fail('VERIFIABLE_ENV_BLOB_MISSING', `Package "${pkgName}" moduleRef ${pkg.moduleRef} missing from CAS`, manifest, verifiedPackages)
    }
    if (loweredBytes === null) {
      return fail('VERIFIABLE_ENV_BLOB_MISSING', `Package "${pkgName}" loweredRef ${pkg.loweredRef} missing from CAS`, manifest, verifiedPackages)
    }
    if (loweredBytes.byteLength !== pkg.compileCost.byteLength) {
      return fail('VERIFIABLE_ENV_BYTE_LENGTH_MISMATCH', `Package "${pkgName}" lowered byte length does not match manifest`, manifest, verifiedPackages)
    }

    try {
      const admitted = admitEnvPackageWasm(toArrayBufferBytes(moduleBytes), pkgName, manifest.mountPolicy, pkg.limits)
      if (!bytesEqual(admitted.lowered, loweredBytes)) {
        return fail('VERIFIABLE_ENV_LOWERED_MISMATCH', `Package "${pkgName}" loweredRef does not match lowered moduleRef`, manifest, verifiedPackages)
      }
    } catch (err) {
      const code = (err as { code?: string } | null)?.code ?? 'VERIFIABLE_ENV_PACKAGE_INVALID'
      return fail(code, err instanceof Error ? err.message : String(err), manifest, verifiedPackages)
    }

    try {
      validatePackageBuildAttestations(pkgName, pkg.buildAttestations, pkg.moduleRef, pkg.loweredRef, pkg.drvRef)
    } catch (err) {
      const code = (err as { code?: string } | null)?.code ?? 'VERIFIABLE_ENV_INVALID_BUILD_CLAIM'
      return fail(code, err instanceof Error ? err.message : String(err), manifest, verifiedPackages)
    }

    verifiedPackages.push(pkgName)
  }

  return { ok: true, code: null, reason: null, envRoot, manifest, verifiedPackages }
}

// ============================================================================
// 2. Signed Environment & SP1 VK Attestations (Browser-Safe ML-DSA-65)
// ============================================================================

export type VerifiableEnvAttestationKind = 'build' | 'vk' | 'audit'

export interface VerifiableEnvAttestationInput {
  readonly envRoot: string
  readonly manifest?: VerifiableEnvManifest
  readonly kind: VerifiableEnvAttestationKind
  readonly sp1VkHash?: string | null
  readonly drvRef?: string | null
  readonly verdict?: 'approved' | 'revoked'
  readonly propertyVerdictRef?: string | null
  readonly notes?: string
}

export interface VerifiableEnvAttestationPayload {
  readonly format: typeof ENV_ATTESTATION_FORMAT
  readonly kind: VerifiableEnvAttestationKind
  readonly envRoot: string
  readonly manifestDigest?: string
  readonly runtimeRules?: string
  readonly sp1VkHash?: string
  readonly drvRef?: string
  readonly verdict?: 'approved' | 'revoked'
  readonly propertyVerdictRef?: string
  readonly notes?: string
}

export interface SignedVerifiableEnvAttestation {
  readonly payload: VerifiableEnvAttestationPayload
  readonly signer: string
  readonly principal: string
  readonly signature: string
}

export interface VerifyEnvAttestationOptions {
  readonly trustedSigners?: readonly string[]
  readonly expectedEnvRoot?: string
  readonly expectedKind?: VerifiableEnvAttestationKind
  readonly expectedSp1VkHash?: string
}

export interface VerifiableEnvAttestationVerdict {
  readonly ok: boolean
  readonly reason: string | null
  readonly principal: string | null
  readonly signer: string | null
}

/** Domain-separated canonical signing bytes for a verifiable environment attestation. */
export function verifiableEnvAttestationMessage(payload: VerifiableEnvAttestationPayload): Uint8Array {
  return encoder.encode(ENV_ATTESTATION_DOMAIN + canonicalJson(payload))
}

/**
 * Sign a `chronolog-verifiable-env-attestation/v1` statement using browser-safe ML-DSA-65
 * (`signMLDSA65`) with domain separation `'chronolog/verifiable-env-attestation/v1:' + canonicalJson(payload)`.
 */
export async function signVerifiableEnvAttestation(
  input: VerifiableEnvAttestationInput,
  signerPublicKeyHex: string,
  privateKey: SigningPrivateKey,
): Promise<SignedVerifiableEnvAttestation> {
  const envRoot = assertRequiredCasRef(input.envRoot, 'envRoot')
  if (input.kind !== 'build' && input.kind !== 'vk' && input.kind !== 'audit') {
    throw verifiableError('VERIFIABLE_ENV_ATTESTATION_INVALID', `Unsupported attestation kind: ${String(input.kind)}`)
  }
  if (!isSigningPublicKeyHex(signerPublicKeyHex)) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_SIGNER', 'signerPublicKeyHex must be a 3904-hex ML-DSA-65 public key')
  }
  const actualPubHex = bytesToHex(privateKey.publicKey())
  if (actualPubHex !== signerPublicKeyHex) {
    throw verifiableError('VERIFIABLE_ENV_SIGNER_MISMATCH', 'signerPublicKeyHex does not match privateKey.publicKey()')
  }

  let manifestDigest: string | undefined
  let runtimeRules: string | undefined
  if (input.manifest !== undefined) {
    const computed = computeVerifiableEnvRoot(input.manifest)
    if (computed.envRoot !== envRoot) {
      throw verifiableError('VERIFIABLE_ENV_ROOT_MISMATCH', `Manifest computes envRoot ${computed.envRoot}, expected ${envRoot}`)
    }
    manifestDigest = await sha256Hex(computed.manifestBytes)
    runtimeRules = input.manifest.runtimeRules
  }

  const sp1VkHash = assertOptionalVkHash(input.sp1VkHash, 'sp1VkHash')
  if (input.kind === 'vk' && sp1VkHash === null) {
    throw verifiableError('VERIFIABLE_ENV_ATTESTATION_INVALID', 'vk attestation requires sp1VkHash')
  }
  if (input.kind === 'audit' && input.verdict !== 'approved' && input.verdict !== 'revoked') {
    throw verifiableError('VERIFIABLE_ENV_ATTESTATION_INVALID', 'audit attestation requires verdict "approved" or "revoked"')
  }
  const drvRef = assertOptionalCasRef(input.drvRef, 'drvRef')
  const propertyVerdictRef = assertOptionalCasRef(input.propertyVerdictRef, 'propertyVerdictRef')

  const payload: VerifiableEnvAttestationPayload = {
    format: ENV_ATTESTATION_FORMAT,
    kind: input.kind,
    envRoot,
    ...(manifestDigest !== undefined ? { manifestDigest } : {}),
    ...(runtimeRules !== undefined ? { runtimeRules } : {}),
    ...(sp1VkHash !== null ? { sp1VkHash } : {}),
    ...(drvRef !== null ? { drvRef } : {}),
    ...(input.verdict !== undefined ? { verdict: input.verdict } : {}),
    ...(propertyVerdictRef !== null ? { propertyVerdictRef } : {}),
    ...(input.notes !== undefined ? { notes: input.notes } : {}),
  }

  const message = verifiableEnvAttestationMessage(payload)
  const sigBytes = await signMLDSA65(privateKey, message)
  return {
    payload,
    signer: signerPublicKeyHex,
    principal: principalOf(signerPublicKeyHex),
    signature: bytesToHex(sigBytes),
  }
}

/**
 * Verify a signed `chronolog-verifiable-env-attestation/v1` statement: checks payload structure,
 * principal derivation (`principalOf`), ML-DSA-65 signature (`verifyMLDSA65`), trusted signer
 * membership, and optional expected `envRoot` / `kind` / `sp1VkHash`.
 */
export async function verifyVerifiableEnvAttestation(
  attestation: SignedVerifiableEnvAttestation | null | undefined,
  options: VerifyEnvAttestationOptions = {},
): Promise<VerifiableEnvAttestationVerdict> {
  const reject = (reason: string, principal: string | null = null, signer: string | null = null): VerifiableEnvAttestationVerdict => ({
    ok: false,
    reason,
    principal,
    signer,
  })

  if (!attestation || typeof attestation !== 'object' || Array.isArray(attestation)) return reject('attestation-missing')
  const { payload, signer, signature } = attestation
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.format !== ENV_ATTESTATION_FORMAT) {
    return reject('invalid-format')
  }
  if (payload.kind !== 'build' && payload.kind !== 'vk' && payload.kind !== 'audit') {
    return reject('invalid-kind')
  }
  if (typeof payload.envRoot !== 'string' || tryParseCasRef(payload.envRoot) === null) {
    return reject('invalid-env-root')
  }
  if (payload.kind === 'vk' && (typeof payload.sp1VkHash !== 'string' || !VK_HASH_RE.test(payload.sp1VkHash))) {
    return reject('invalid-sp1-vk')
  }
  if (payload.kind === 'audit' && payload.verdict !== 'approved' && payload.verdict !== 'revoked') {
    return reject('invalid-audit-verdict')
  }
  if (payload.drvRef !== undefined && (typeof payload.drvRef !== 'string' || tryParseCasRef(payload.drvRef) === null)) {
    return reject('invalid-drv-ref')
  }
  if (
    payload.propertyVerdictRef !== undefined &&
    (typeof payload.propertyVerdictRef !== 'string' || tryParseCasRef(payload.propertyVerdictRef) === null)
  ) {
    return reject('invalid-property-verdict-ref')
  }
  if (typeof signer !== 'string' || !isSigningPublicKeyHex(signer)) return reject('invalid-signer')
  if (typeof signature !== 'string' || !isSignatureHex(signature)) return reject('invalid-signature-format', null, signer)

  const derivedPrincipal = principalOf(signer)
  if (attestation.principal !== undefined && attestation.principal !== derivedPrincipal) {
    return reject('principal-mismatch', derivedPrincipal, signer)
  }

  const msg = verifiableEnvAttestationMessage(payload)
  const sigValid = await verifyMLDSA65(hexToBytes(signer), msg, hexToBytes(signature))
  if (!sigValid) {
    return reject('invalid-signature', derivedPrincipal, signer)
  }

  if (options.trustedSigners !== undefined) {
    const trusted = normalizeTrustedPrincipals(options.trustedSigners)
    if (!trusted.has(derivedPrincipal)) {
      return reject('untrusted-signer', derivedPrincipal, signer)
    }
  }

  if (options.expectedEnvRoot !== undefined && payload.envRoot !== options.expectedEnvRoot) {
    return reject('env-root-mismatch', derivedPrincipal, signer)
  }
  if (options.expectedKind !== undefined && payload.kind !== options.expectedKind) {
    return reject('kind-mismatch', derivedPrincipal, signer)
  }
  if (
    options.expectedSp1VkHash !== undefined &&
    (typeof payload.sp1VkHash !== 'string' || payload.sp1VkHash.toLowerCase() !== options.expectedSp1VkHash.toLowerCase())
  ) {
    return reject('sp1-vk-mismatch', derivedPrincipal, signer)
  }

  return { ok: true, reason: null, principal: derivedPrincipal, signer }
}

// ============================================================================
// 3. Verifiable Reducer / Contract Upgrade Gate
// ============================================================================

export type PropertyCheckVerdict = 'proved' | 'passed-bounded' | 'refuted' | 'inconclusive'

export interface PropertyVerificationRecord {
  readonly engineRef: string
  readonly drvRef: string
  readonly outputRef: string
  readonly targetRef: string
  readonly specRef: string
  readonly verdict: PropertyCheckVerdict
  readonly reason: string | null
  readonly obligations: readonly { readonly name: string, readonly status: string }[]
  readonly counterexampleRef: string | null
}

export interface VerifiableUpgradeCertificate {
  readonly format: typeof UPGRADE_CERTIFICATE_FORMAT
  readonly packageRef: string
  readonly envRoot: string
  readonly sourceRef: string | null
  readonly release: RegistryEntry | null
  readonly propertyCheck: PropertyVerificationRecord | null
  readonly envAttestations: readonly SignedVerifiableEnvAttestation[]
}

export type ReducerPropertyCheckOptions = Omit<Parameters<typeof verifyReducerPackage>[0], 'cas' | 'targetRef'>

export interface BuildVerifiableUpgradeCertificateOptions {
  readonly packageRef: string
  readonly envRoot: string
  readonly sourceRef?: string | null
  readonly release?: RegistryEntry | null
  readonly propertyCheck?: PropertyVerificationRecord | null
  readonly cas?: ContentAddressedStore
  readonly runPropertyCheck?: boolean | ReducerPropertyCheckOptions
  readonly envAttestations?: readonly SignedVerifiableEnvAttestation[]
  readonly partition?: CasPartition
}

export interface UpgradeGatePolicy {
  readonly expectedEnvRoot?: string
  readonly expectedPackageRef?: string
  readonly releaseTrust?: ReleaseTrust
  readonly requireRelease?: boolean
  readonly requirePropertyCheck?: boolean
  readonly allowedPropertyVerdicts?: readonly ('proved' | 'passed-bounded')[]
  readonly trustedEnvSigners?: readonly string[]
  readonly requiredEnvAttestationKinds?: readonly VerifiableEnvAttestationKind[]
  readonly minEnvAttestations?: number
  readonly expectedSp1VkHash?: string
}

export interface UpgradeVerificationResult {
  readonly ok: boolean
  readonly reasons: readonly string[]
  readonly releaseVerdict: ReleaseVerdict | null
  readonly propertyVerdict: PropertyCheckVerdict | null
  readonly verifiedEnvSigners: readonly string[]
}

/**
 * Assemble a `chronolog-verifiable-upgrade/v1` certificate binding a reducer/contract package ref
 * and `envRoot` to optional deterministic `chronolog-prop-qjs` bounded property testing
 * (`verifyReducerPackage`), registry release rebuild attestations, and signed VK/build attestations.
 */
export async function buildVerifiableUpgradeCertificate(
  options: BuildVerifiableUpgradeCertificateOptions,
): Promise<VerifiableUpgradeCertificate> {
  const packageRef = assertRequiredCasRef(options.packageRef, 'packageRef')
  const envRoot = assertRequiredCasRef(options.envRoot, 'envRoot')
  const sourceRef = assertOptionalCasRef(options.sourceRef, 'sourceRef')

  let propertyCheck: PropertyVerificationRecord | null = options.propertyCheck ?? null
  if (options.runPropertyCheck) {
    if (!options.cas) {
      throw verifiableError('UPGRADE_CERT_CAS_REQUIRED', 'cas is required when runPropertyCheck is enabled')
    }
    const extra: ReducerPropertyCheckOptions = typeof options.runPropertyCheck === 'object' ? options.runPropertyCheck : {}
    const evaluated = await verifyReducerPackage({
      ...extra,
      cas: options.cas,
      targetRef: packageRef,
      partition: extra.partition ?? options.partition,
    })
    propertyCheck = {
      engineRef: evaluated.engineRef,
      drvRef: evaluated.drvRef,
      outputRef: evaluated.outputRef,
      targetRef: evaluated.result.targetRef,
      specRef: evaluated.result.specRef,
      verdict: evaluated.result.verdict,
      reason: evaluated.result.reason,
      obligations: evaluated.result.obligations.map(o => ({ name: o.name, status: o.status })),
      counterexampleRef: evaluated.result.counterexampleRef,
    }
  }

  return {
    format: UPGRADE_CERTIFICATE_FORMAT,
    packageRef,
    envRoot,
    sourceRef,
    release: options.release ?? null,
    propertyCheck,
    envAttestations: options.envAttestations ? [...options.envAttestations] : [],
  }
}

/** Compute the domain-separated canonical SHA-256 hex digest of a `VerifiableUpgradeCertificate`. */
export async function upgradeCertificateDigest(cert: VerifiableUpgradeCertificate): Promise<string> {
  return sha256Hex(UPGRADE_CERTIFICATE_DOMAIN + canonicalJson(cert))
}

/**
 * Deterministic upgrade gate checker: rejects refuted/inconclusive property checks, revoked
 * releases, insufficient builder rebuild quorum, mismatched `envRoot` or `packageRef`, and
 * invalid/missing signed environment or SP1 VK attestations.
 */
export async function verifyUpgradeCertificate(
  cert: VerifiableUpgradeCertificate | null | undefined,
  policy: UpgradeGatePolicy = {},
): Promise<UpgradeVerificationResult> {
  const reasons: string[] = []
  let releaseVerdict: ReleaseVerdict | null = null
  const verifiedSigners = new Set<string>()
  const verifiedKinds = new Set<VerifiableEnvAttestationKind>()
  let verifiedMatchingVk = false

  if (!cert || typeof cert !== 'object' || Array.isArray(cert) || cert.format !== UPGRADE_CERTIFICATE_FORMAT) {
    return {
      ok: false,
      reasons: ['certificate-invalid'],
      releaseVerdict: null,
      propertyVerdict: null,
      verifiedEnvSigners: [],
    }
  }

  if (typeof cert.packageRef !== 'string' || tryParseCasRef(cert.packageRef) === null) {
    reasons.push('invalid-package-ref')
  }
  if (typeof cert.envRoot !== 'string' || tryParseCasRef(cert.envRoot) === null) {
    reasons.push('invalid-env-root')
  }
  if (policy.expectedEnvRoot !== undefined && cert.envRoot !== policy.expectedEnvRoot) {
    reasons.push('env-root-mismatch')
  }
  if (policy.expectedPackageRef !== undefined && cert.packageRef !== policy.expectedPackageRef) {
    reasons.push('package-ref-mismatch')
  }

  // 1. Property verification check
  const allowedVerdicts = new Set<string>(policy.allowedPropertyVerdicts ?? ['proved', 'passed-bounded'])
  let propertyVerdict: PropertyCheckVerdict | null = null
  if (cert.propertyCheck != null) {
    if (typeof cert.propertyCheck !== 'object' || Array.isArray(cert.propertyCheck)) {
      reasons.push('property-check-invalid')
    } else {
      propertyVerdict = cert.propertyCheck.verdict ?? null
      if (cert.propertyCheck.targetRef !== cert.packageRef) {
        reasons.push('property-target-mismatch')
      }
      if (
        typeof cert.propertyCheck.drvRef !== 'string' || tryParseCasRef(cert.propertyCheck.drvRef) === null ||
        typeof cert.propertyCheck.outputRef !== 'string' || tryParseCasRef(cert.propertyCheck.outputRef) === null
      ) {
        reasons.push('property-refs-invalid')
      }
      if (cert.propertyCheck.verdict === 'refuted') {
        reasons.push('property-check-refuted')
      } else if (cert.propertyCheck.verdict === 'inconclusive') {
        reasons.push('property-check-inconclusive')
      } else if (!allowedVerdicts.has(cert.propertyCheck.verdict)) {
        reasons.push('property-verdict-disallowed')
      }
    }
  } else if (policy.requirePropertyCheck) {
    reasons.push('property-check-missing')
  }

  // 2. Release & rebuild quorum check
  const releaseNeeded = Boolean(
    policy.requireRelease ||
    (policy.releaseTrust && ((policy.releaseTrust.quorum ?? 0) > 0 || (policy.releaseTrust.publishers?.length ?? 0) > 0)),
  )
  if (cert.release != null) {
    if (typeof cert.release !== 'object' || Array.isArray(cert.release)) {
      releaseVerdict = { ok: false, reason: 'release-invalid', builders: [] }
      reasons.push('release:release-invalid')
    } else {
      if (cert.release.pkgRef !== cert.packageRef) {
        reasons.push('release-package-mismatch')
      }
      if (policy.releaseTrust !== undefined) {
        releaseVerdict = verifyRelease(cert.release, policy.releaseTrust)
        if (!releaseVerdict.ok) {
          reasons.push(`release:${releaseVerdict.reason ?? 'rejected'}`)
        }
      } else if (releaseRevoked(cert.release)) {
        releaseVerdict = { ok: false, reason: 'revoked', builders: [] }
        reasons.push('release:revoked')
      }
    }
  } else if (releaseNeeded) {
    releaseVerdict = { ok: false, reason: 'release-missing', builders: [] }
    reasons.push('release:release-missing')
  }

  // 3. Signed environment & VK attestations
  const envAttestationPolicyRequested =
    policy.expectedSp1VkHash !== undefined ||
    (policy.minEnvAttestations !== undefined && policy.minEnvAttestations > 0) ||
    (policy.requiredEnvAttestationKinds !== undefined && policy.requiredEnvAttestationKinds.length > 0)
  const hasTrustedEnvSigners = Array.isArray(policy.trustedEnvSigners) && policy.trustedEnvSigners.length > 0
  if (envAttestationPolicyRequested && !hasTrustedEnvSigners) {
    reasons.push('trusted-env-signers-required')
  }

  const targetEnvRoot = policy.expectedEnvRoot ?? cert.envRoot
  const attestations = Array.isArray(cert.envAttestations) ? cert.envAttestations : []
  const effectiveTrustedEnvSigners = envAttestationPolicyRequested
    ? (policy.trustedEnvSigners ?? [])
    : policy.trustedEnvSigners
  for (const att of attestations) {
    const verdict = await verifyVerifiableEnvAttestation(att, {
      trustedSigners: effectiveTrustedEnvSigners,
      expectedEnvRoot: targetEnvRoot,
    })
    if (!verdict.ok) {
      reasons.push(`env-attestation:${verdict.reason ?? 'invalid'}`)
      continue
    }
    if (att.payload.kind === 'audit' && att.payload.verdict === 'revoked') {
      reasons.push('env-attestation:revoked')
      continue
    }
    if (verdict.principal !== null) verifiedSigners.add(verdict.principal)
    verifiedKinds.add(att.payload.kind)
    if (
      policy.expectedSp1VkHash !== undefined &&
      att.payload.kind === 'vk' &&
      typeof att.payload.sp1VkHash === 'string' &&
      att.payload.sp1VkHash.toLowerCase() === policy.expectedSp1VkHash.toLowerCase()
    ) {
      verifiedMatchingVk = true
    }
  }

  if (policy.requiredEnvAttestationKinds !== undefined) {
    for (const kind of policy.requiredEnvAttestationKinds) {
      if (!verifiedKinds.has(kind)) reasons.push(`env-attestation-missing:${kind}`)
    }
  }
  if (policy.expectedSp1VkHash !== undefined && !verifiedMatchingVk) {
    reasons.push('sp1-vk-unattested')
  }
  if (policy.minEnvAttestations !== undefined && verifiedSigners.size < policy.minEnvAttestations) {
    reasons.push('env-attestation-quorum')
  }

  return {
    ok: reasons.length === 0,
    reasons,
    releaseVerdict,
    propertyVerdict,
    verifiedEnvSigners: [...verifiedSigners].sort(),
  }
}

// ============================================================================
// 4. Evidence-Carrying Artifact Provenance DAG
// ============================================================================

export type AssuranceTier = 'zk-proven' | 'tee-attested' | 'build-quorum' | 'signed' | 'unverified'

const ASSURANCE_RANK: Readonly<Record<AssuranceTier, number>> = Object.freeze({
  'unverified': 0,
  'signed': 1,
  'build-quorum': 2,
  'tee-attested': 3,
  'zk-proven': 4,
})

export function compareAssuranceTiers(a: AssuranceTier, b: AssuranceTier): number {
  return ASSURANCE_RANK[a] - ASSURANCE_RANK[b]
}

function minTier(a: AssuranceTier, b: AssuranceTier): AssuranceTier {
  return ASSURANCE_RANK[a] <= ASSURANCE_RANK[b] ? a : b
}

function maxTier(a: AssuranceTier, b: AssuranceTier): AssuranceTier {
  return ASSURANCE_RANK[a] >= ASSURANCE_RANK[b] ? a : b
}

export interface ArtifactProvenanceInput {
  readonly path: string
  readonly ref: string
  readonly parentProvenanceRef?: string
}

export interface ZkExecutionEvidence {
  readonly kind: 'zk-execution'
  readonly proofRef: string
  readonly vkHash: string
  readonly verifierRef?: string
  readonly publicValuesHash?: string
}

export interface ZkCompileEvidence {
  readonly kind: 'zk-compile'
  readonly proofRef: string
  readonly vkHash: string
  readonly sourceRef: string
  readonly loweredRef: string
}

export interface BuildQuorumEvidence {
  readonly kind: 'build-quorum'
  readonly drvRef: string
  readonly runtime: string
  readonly builders: readonly string[]
  readonly quorum: number
  readonly attestations?: readonly SignedClaim<'build'>[]
}

export interface PropertyCheckEvidence {
  readonly kind: 'property-check'
  readonly drvRef: string
  readonly outputRef: string
  readonly verdict: PropertyCheckVerdict
}

export interface TeeAttestationEvidence {
  readonly kind: 'tee-attestation'
  readonly provider: string
  readonly measurement: string
  readonly quoteRef: string
}

export interface ZkTlsOriginEvidence {
  readonly kind: 'zktls-origin'
  readonly origin: string
  readonly transcriptHash: string
  readonly proofRef: string
  readonly notaryId?: string
}

export interface SignedRunEvidence {
  readonly kind: 'signed-run'
  readonly signer: string
  readonly signature: string
  readonly opId?: string
  readonly factId?: string
}

export type ArtifactEvidence =
  | ZkExecutionEvidence
  | ZkCompileEvidence
  | BuildQuorumEvidence
  | PropertyCheckEvidence
  | TeeAttestationEvidence
  | ZkTlsOriginEvidence
  | SignedRunEvidence

export interface VerifiableArtifactProvenance {
  readonly format: typeof PROVENANCE_NODE_FORMAT
  readonly name?: string
  readonly artifactRef: string
  readonly envRoot: string
  readonly command?: string
  readonly inputs: readonly ArtifactProvenanceInput[]
  readonly evidence: readonly ArtifactEvidence[]
  readonly metadata?: JsonObject
}

export interface ProvenanceEvidenceVerifierContext {
  readonly cas: Pick<ContentAddressedStore, 'get'>
  readonly node: VerifiableArtifactProvenance
  readonly artifactRef: string
  readonly envRoot: string
  readonly partition: CasPartition | 'any'
}

export type ProvenanceEvidenceVerifierResult = boolean | { readonly ok: boolean, readonly reason?: string }

export interface ProvenancePolicy {
  readonly minTier?: AssuranceTier
  readonly trustedSigners?: readonly string[]
  readonly trustedBuilders?: readonly string[]
  readonly minBuildQuorum?: number
  readonly trustedVkHashes?: readonly string[]
  readonly trustedTeeMeasurements?: readonly string[]
  readonly allowedZktlsOrigins?: readonly string[]
  readonly verifyBlobs?: boolean
  readonly verifyEnvs?: boolean
  readonly verifyRunSignatures?: boolean
  readonly requirePropertyCheck?: boolean
  readonly maxDepth?: number
  readonly partition?: CasPartition | 'any'
  /** Cryptographic verifier for `zk-execution` and `zk-compile` evidence bound to `(node.artifactRef, node.envRoot)`. */
  readonly verifyZkEvidence?: (
    evidence: ZkExecutionEvidence | ZkCompileEvidence,
    context: ProvenanceEvidenceVerifierContext,
  ) => ProvenanceEvidenceVerifierResult | Promise<ProvenanceEvidenceVerifierResult>
  /** Cryptographic verifier for `tee-attestation` evidence bound to `(node.artifactRef, node.envRoot)`. */
  readonly verifyTeeEvidence?: (
    evidence: TeeAttestationEvidence,
    context: ProvenanceEvidenceVerifierContext,
  ) => ProvenanceEvidenceVerifierResult | Promise<ProvenanceEvidenceVerifierResult>
  /** Cryptographic verifier for `zktls-origin` evidence bound to `(node.artifactRef, node.envRoot)`. */
  readonly verifyZkTlsEvidence?: (
    evidence: ZkTlsOriginEvidence,
    context: ProvenanceEvidenceVerifierContext,
  ) => ProvenanceEvidenceVerifierResult | Promise<ProvenanceEvidenceVerifierResult>
}

export interface ProvenanceAuditIssue {
  readonly code: string
  readonly provenanceRef: string
  readonly message: string
}

export interface ProvenanceEvidenceAudit {
  readonly kind: ArtifactEvidence['kind']
  readonly ok: boolean
  readonly tier: AssuranceTier
  readonly reason: string | null
}

export interface ProvenanceAuditEntry {
  readonly provenanceRef: string
  readonly artifactRef: string
  readonly envRoot: string
  readonly depth: number
  readonly nodeTier: AssuranceTier
  readonly evidence: readonly ProvenanceEvidenceAudit[]
  readonly inputs: readonly ArtifactProvenanceInput[]
}

export interface ProvenanceVerificationResult {
  readonly ok: boolean
  readonly code: string | null
  readonly achievedTier: AssuranceTier
  readonly rootRef: string
  readonly issues: readonly ProvenanceAuditIssue[]
  readonly trace: readonly ProvenanceAuditEntry[]
}

/** Domain-separated canonical signing bytes for a `signed-run` provenance evidence entry. */
export function provenanceRunMessage(params: {
  readonly artifactRef: string
  readonly envRoot: string
  readonly opId?: string
  readonly factId?: string
}): Uint8Array {
  return encoder.encode(PROVENANCE_RUN_DOMAIN + canonicalJson({
    artifactRef: params.artifactRef,
    envRoot: params.envRoot,
    ...(params.opId !== undefined ? { opId: params.opId } : {}),
    ...(params.factId !== undefined ? { factId: params.factId } : {}),
  }))
}

/** Sign a `signed-run` evidence record with browser-safe ML-DSA-65 (`signMLDSA65`). */
export async function signProvenanceRunEvidence(
  params: {
    readonly artifactRef: string
    readonly envRoot: string
    readonly opId?: string
    readonly factId?: string
  },
  signerPublicKeyHex: string,
  privateKey: SigningPrivateKey,
): Promise<SignedRunEvidence> {
  assertRequiredCasRef(params.artifactRef, 'artifactRef')
  assertRequiredCasRef(params.envRoot, 'envRoot')
  if (!isSigningPublicKeyHex(signerPublicKeyHex)) {
    throw verifiableError('VERIFIABLE_ENV_INVALID_SIGNER', 'signerPublicKeyHex must be a 3904-hex ML-DSA-65 public key')
  }
  if (bytesToHex(privateKey.publicKey()) !== signerPublicKeyHex) {
    throw verifiableError('VERIFIABLE_ENV_SIGNER_MISMATCH', 'signerPublicKeyHex does not match privateKey.publicKey()')
  }
  const msg = provenanceRunMessage(params)
  const sig = await signMLDSA65(privateKey, msg)
  return {
    kind: 'signed-run',
    signer: signerPublicKeyHex,
    signature: bytesToHex(sig),
    ...(params.opId !== undefined ? { opId: params.opId } : {}),
    ...(params.factId !== undefined ? { factId: params.factId } : {}),
  }
}

function collectProvenanceLinks(node: VerifiableArtifactProvenance): string[] {
  const links = new Set<string>()
  const addRef = (ref: string | undefined) => {
    if (typeof ref === 'string') {
      const hash = tryParseCasRef(ref)
      if (hash !== null) links.add(hash)
    }
  }
  addRef(node.artifactRef)
  addRef(node.envRoot)
  for (const inp of node.inputs) {
    addRef(inp.ref)
    addRef(inp.parentProvenanceRef)
  }
  for (const ev of node.evidence) {
    switch (ev.kind) {
      case 'zk-execution':
        addRef(ev.proofRef)
        addRef(ev.verifierRef)
        break
      case 'zk-compile':
        addRef(ev.proofRef)
        addRef(ev.sourceRef)
        addRef(ev.loweredRef)
        break
      case 'build-quorum':
        addRef(ev.drvRef)
        break
      case 'property-check':
        addRef(ev.drvRef)
        addRef(ev.outputRef)
        break
      case 'tee-attestation':
        addRef(ev.quoteRef)
        break
      case 'zktls-origin':
        addRef(ev.proofRef)
        break
      case 'signed-run':
        break
    }
  }
  return [...links].sort()
}

interface RawArtifactProvenanceInput {
  readonly path?: unknown
  readonly ref?: unknown
  readonly parentProvenanceRef?: unknown
}

interface RawArtifactProvenance {
  readonly format?: unknown
  readonly artifactRef?: unknown
  readonly envRoot?: unknown
  readonly inputs?: unknown
  readonly evidence?: unknown
}

function assertValidProvenanceNode(raw: unknown): VerifiableArtifactProvenance {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw verifiableError('PROVENANCE_NODE_INVALID', 'Provenance node must be an object')
  }
  const obj = raw as RawArtifactProvenance
  if (obj.format !== PROVENANCE_NODE_FORMAT) {
    throw verifiableError('PROVENANCE_NODE_INVALID', `Unexpected provenance format: ${String(obj.format)}`)
  }
  assertRequiredCasRef(obj.artifactRef, 'artifactRef')
  assertRequiredCasRef(obj.envRoot, 'envRoot')
  if (!Array.isArray(obj.inputs)) {
    throw verifiableError('PROVENANCE_NODE_INVALID', 'Provenance inputs must be an array')
  }
  for (const inp of obj.inputs) {
    if (!inp || typeof inp !== 'object' || Array.isArray(inp)) {
      throw verifiableError('PROVENANCE_NODE_INVALID', 'Provenance input entry must be an object')
    }
    const rec = inp as RawArtifactProvenanceInput
    if (typeof rec.path !== 'string' || rec.path.length === 0) {
      throw verifiableError('PROVENANCE_NODE_INVALID', 'Provenance input path must be a non-empty string')
    }
    assertRequiredCasRef(rec.ref, `inputs[${rec.path}].ref`)
    if (rec.parentProvenanceRef !== undefined) {
      assertRequiredCasRef(rec.parentProvenanceRef, `inputs[${rec.path}].parentProvenanceRef`)
    }
  }
  if (!Array.isArray(obj.evidence)) {
    throw verifiableError('PROVENANCE_NODE_INVALID', 'Provenance evidence must be an array')
  }
  for (const ev of obj.evidence) {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev) || typeof (ev as { kind?: unknown }).kind !== 'string') {
      throw verifiableError('PROVENANCE_NODE_INVALID', 'Provenance evidence entry must be an object with a string kind')
    }
  }
  return raw as VerifiableArtifactProvenance
}

/** Canonicalize and store a `chronolog-artifact-provenance/v1` DAG node in CAS with explicit links. */
export async function putArtifactProvenance(
  cas: ContentAddressedStore,
  node: Omit<VerifiableArtifactProvenance, 'format'> & { readonly format?: typeof PROVENANCE_NODE_FORMAT },
  partition: CasPartition = 'public',
): Promise<{ readonly provenanceRef: string, readonly node: VerifiableArtifactProvenance, readonly bytes: Uint8Array }> {
  const sortedInputs = [...node.inputs].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0))
  const full: VerifiableArtifactProvenance = assertValidProvenanceNode({
    format: PROVENANCE_NODE_FORMAT,
    ...(node.name !== undefined ? { name: node.name } : {}),
    artifactRef: node.artifactRef,
    envRoot: node.envRoot,
    ...(node.command !== undefined ? { command: node.command } : {}),
    inputs: sortedInputs,
    evidence: [...node.evidence],
    ...(node.metadata !== undefined ? { metadata: node.metadata } : {}),
  })
  const bytes = encoder.encode(canonicalJson(full))
  const links = collectProvenanceLinks(full)
  const hash = await cas.put(bytes, links, partition)
  return { provenanceRef: casRef(hash), node: full, bytes }
}

async function evaluateEvidenceItem(
  cas: Pick<ContentAddressedStore, 'get'>,
  node: VerifiableArtifactProvenance,
  ev: ArtifactEvidence,
  policy: ProvenancePolicy,
  trustedSigners: Set<string> | null,
  trustedBuilders: Set<string> | null,
  trustedVks: Set<string> | null,
  trustedTees: Set<string> | null,
  allowedOrigins: Set<string> | null,
): Promise<{ readonly audit: ProvenanceEvidenceAudit, readonly fatalCode: string | null }> {
  const verifyBlobs = policy.verifyBlobs !== false
  const partition = policy.partition ?? 'any'

  const checkCasRefExists = async (ref: string): Promise<boolean> => {
    const hash = tryParseCasRef(ref)
    if (hash === null) return false
    if (!verifyBlobs) return true
    try {
      return (await cas.get(hash, partition)) !== null
    } catch {
      return false
    }
  }

  const verifierContext: ProvenanceEvidenceVerifierContext = {
    cas,
    node,
    artifactRef: node.artifactRef,
    envRoot: node.envRoot,
    partition,
  }

  const runCallbackVerifier = async <TEv>(
    verifier: ((ev: TEv, ctx: ProvenanceEvidenceVerifierContext) => ProvenanceEvidenceVerifierResult | Promise<ProvenanceEvidenceVerifierResult>) | undefined,
    evidence: TEv,
    missingReason: string,
  ): Promise<{ readonly ok: boolean, readonly reason: string | null }> => {
    if (verifier === undefined) {
      return { ok: false, reason: missingReason }
    }
    try {
      const result = await verifier(evidence, verifierContext)
      if (result === true) return { ok: true, reason: null }
      if (result === false) return { ok: false, reason: 'verifier-rejected' }
      if (result && typeof result === 'object' && result.ok === true) return { ok: true, reason: null }
      return { ok: false, reason: (result && typeof result === 'object' && typeof result.reason === 'string') ? result.reason : 'verifier-rejected' }
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) }
    }
  }

  switch (ev.kind) {
    case 'zk-execution': {
      if (
        typeof ev.proofRef !== 'string' || tryParseCasRef(ev.proofRef) === null ||
        typeof ev.vkHash !== 'string' || !VK_HASH_RE.test(ev.vkHash)
      ) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'malformed-zk-execution' }, fatalCode: 'PROVENANCE_EVIDENCE_INVALID' }
      }
      if (ev.verifierRef !== undefined && (typeof ev.verifierRef !== 'string' || tryParseCasRef(ev.verifierRef) === null)) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'invalid-verifier-ref' }, fatalCode: 'PROVENANCE_EVIDENCE_INVALID' }
      }
      if (!(await checkCasRefExists(ev.proofRef))) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'proof-blob-missing' }, fatalCode: 'PROVENANCE_EVIDENCE_BLOB_MISSING' }
      }
      if (trustedVks !== null && !trustedVks.has(ev.vkHash.toLowerCase())) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'untrusted-vk-hash' }, fatalCode: 'PROVENANCE_UNTRUSTED_VK' }
      }
      const verified = await runCallbackVerifier(policy.verifyZkEvidence, ev, 'zk-verifier-missing')
      if (!verified.ok) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: verified.reason }, fatalCode: 'PROVENANCE_EVIDENCE_UNVERIFIED' }
      }
      return { audit: { kind: ev.kind, ok: true, tier: 'zk-proven', reason: null }, fatalCode: null }
    }

    case 'zk-compile': {
      if (
        typeof ev.proofRef !== 'string' || tryParseCasRef(ev.proofRef) === null ||
        typeof ev.sourceRef !== 'string' || tryParseCasRef(ev.sourceRef) === null ||
        typeof ev.loweredRef !== 'string' || tryParseCasRef(ev.loweredRef) === null ||
        typeof ev.vkHash !== 'string' || !VK_HASH_RE.test(ev.vkHash)
      ) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'malformed-zk-compile' }, fatalCode: 'PROVENANCE_EVIDENCE_INVALID' }
      }
      if (!(await checkCasRefExists(ev.proofRef))) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'compile-proof-missing' }, fatalCode: 'PROVENANCE_EVIDENCE_BLOB_MISSING' }
      }
      if (trustedVks !== null && !trustedVks.has(ev.vkHash.toLowerCase())) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'untrusted-vk-hash' }, fatalCode: 'PROVENANCE_UNTRUSTED_VK' }
      }
      const verified = await runCallbackVerifier(policy.verifyZkEvidence, ev, 'zk-verifier-missing')
      if (!verified.ok) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: verified.reason }, fatalCode: 'PROVENANCE_EVIDENCE_UNVERIFIED' }
      }
      return { audit: { kind: ev.kind, ok: true, tier: 'zk-proven', reason: null }, fatalCode: null }
    }

    case 'zktls-origin': {
      if (
        typeof ev.proofRef !== 'string' || tryParseCasRef(ev.proofRef) === null ||
        typeof ev.origin !== 'string' || ev.origin.length === 0 ||
        typeof ev.transcriptHash !== 'string' || !HEX_64.test(ev.transcriptHash)
      ) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'malformed-zktls-origin' }, fatalCode: 'PROVENANCE_EVIDENCE_INVALID' }
      }
      if (!(await checkCasRefExists(ev.proofRef))) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'zktls-proof-missing' }, fatalCode: 'PROVENANCE_EVIDENCE_BLOB_MISSING' }
      }
      if (allowedOrigins !== null && !allowedOrigins.has(ev.origin)) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'disallowed-zktls-origin' }, fatalCode: 'PROVENANCE_DISALLOWED_ORIGIN' }
      }
      const verified = await runCallbackVerifier(policy.verifyZkTlsEvidence, ev, 'zktls-verifier-missing')
      if (!verified.ok) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: verified.reason }, fatalCode: 'PROVENANCE_EVIDENCE_UNVERIFIED' }
      }
      return { audit: { kind: ev.kind, ok: true, tier: 'zk-proven', reason: null }, fatalCode: null }
    }

    case 'tee-attestation': {
      if (
        typeof ev.quoteRef !== 'string' || tryParseCasRef(ev.quoteRef) === null ||
        typeof ev.provider !== 'string' || ev.provider.length === 0 ||
        typeof ev.measurement !== 'string' || ev.measurement.length === 0
      ) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'malformed-tee-attestation' }, fatalCode: 'PROVENANCE_EVIDENCE_INVALID' }
      }
      if (!(await checkCasRefExists(ev.quoteRef))) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'tee-quote-missing' }, fatalCode: 'PROVENANCE_EVIDENCE_BLOB_MISSING' }
      }
      if (trustedTees !== null && !trustedTees.has(ev.measurement)) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'untrusted-tee-measurement' }, fatalCode: 'PROVENANCE_UNTRUSTED_TEE' }
      }
      const verified = await runCallbackVerifier(policy.verifyTeeEvidence, ev, 'tee-verifier-missing')
      if (!verified.ok) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: verified.reason }, fatalCode: 'PROVENANCE_EVIDENCE_UNVERIFIED' }
      }
      return { audit: { kind: ev.kind, ok: true, tier: 'tee-attested', reason: null }, fatalCode: null }
    }

    case 'build-quorum': {
      if (
        typeof ev.drvRef !== 'string' || tryParseCasRef(ev.drvRef) === null ||
        typeof ev.runtime !== 'string' || ev.runtime.length === 0 ||
        !Number.isSafeInteger(ev.quorum) || ev.quorum < 1 ||
        !Array.isArray(ev.builders)
      ) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'malformed-build-quorum' }, fatalCode: 'PROVENANCE_EVIDENCE_INVALID' }
      }
      for (const b of ev.builders) {
        if (typeof b !== 'string' || !KEY_OR_ID.test(b)) {
          return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'invalid-builder-id' }, fatalCode: 'PROVENANCE_EVIDENCE_INVALID' }
        }
      }
      if (!Array.isArray(ev.attestations) || ev.attestations.length === 0) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'missing-build-attestations' }, fatalCode: 'PROVENANCE_EVIDENCE_UNVERIFIED' }
      }
      const verifiedPrincipals = new Set<string>()
      for (const claim of ev.attestations) {
        if (!claim || typeof claim !== 'object' || Array.isArray(claim) || !verifyClaim(claim, 'build')) {
          return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'invalid-build-claim' }, fatalCode: 'PROVENANCE_INVALID_SIGNATURE' }
        }
        if (
          claim.payload.drvRef !== ev.drvRef ||
          claim.payload.outputRef !== node.artifactRef ||
          claim.payload.runtime !== ev.runtime
        ) {
          return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'build-claim-mismatch' }, fatalCode: 'PROVENANCE_EVIDENCE_INVALID' }
        }
        const p = principalOf(claim.signer)
        if (trustedBuilders === null || trustedBuilders.has(p)) verifiedPrincipals.add(p)
      }
      const requiredQuorum = Math.max(ev.quorum, policy.minBuildQuorum ?? 1)
      if (verifiedPrincipals.size < requiredQuorum) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'insufficient-build-quorum' }, fatalCode: 'PROVENANCE_QUORUM_UNMET' }
      }
      return { audit: { kind: ev.kind, ok: true, tier: 'build-quorum', reason: null }, fatalCode: null }
    }

    case 'property-check': {
      if (
        typeof ev.drvRef !== 'string' || tryParseCasRef(ev.drvRef) === null ||
        typeof ev.outputRef !== 'string' || tryParseCasRef(ev.outputRef) === null
      ) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'malformed-property-check' }, fatalCode: 'PROVENANCE_EVIDENCE_INVALID' }
      }
      if (ev.verdict === 'refuted') {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'property-check-refuted' }, fatalCode: 'PROVENANCE_PROPERTY_REFUTED' }
      }
      if (ev.verdict === 'inconclusive') {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'property-check-inconclusive' }, fatalCode: 'PROVENANCE_PROPERTY_INCONCLUSIVE' }
      }
      if (ev.verdict !== 'proved' && ev.verdict !== 'passed-bounded') {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'property-check-unknown-verdict' }, fatalCode: 'PROVENANCE_EVIDENCE_INVALID' }
      }
      return { audit: { kind: ev.kind, ok: true, tier: 'unverified', reason: null }, fatalCode: null }
    }

    case 'signed-run': {
      if (typeof ev.signer !== 'string' || !isSigningPublicKeyHex(ev.signer) || typeof ev.signature !== 'string' || !isSignatureHex(ev.signature)) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'malformed-signed-run' }, fatalCode: 'PROVENANCE_INVALID_SIGNATURE' }
      }
      if (policy.verifyRunSignatures !== false) {
        const msg = provenanceRunMessage({
          artifactRef: node.artifactRef,
          envRoot: node.envRoot,
          opId: ev.opId,
          factId: ev.factId,
        })
        const valid = await verifyMLDSA65(hexToBytes(ev.signer), msg, hexToBytes(ev.signature))
        if (!valid) {
          return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'invalid-run-signature' }, fatalCode: 'PROVENANCE_INVALID_SIGNATURE' }
        }
      }
      const p = principalOf(ev.signer)
      if (trustedSigners !== null && !trustedSigners.has(p)) {
        return { audit: { kind: ev.kind, ok: false, tier: 'unverified', reason: 'untrusted-signer' }, fatalCode: 'PROVENANCE_UNTRUSTED_SIGNER' }
      }
      return { audit: { kind: ev.kind, ok: true, tier: 'signed', reason: null }, fatalCode: null }
    }

    default: {
      const unknownKind = (ev as { kind?: unknown }).kind
      return { audit: { kind: String(unknownKind) as ArtifactEvidence['kind'], ok: false, tier: 'unverified', reason: 'unknown-evidence-kind' }, fatalCode: 'PROVENANCE_EVIDENCE_INVALID' }
    }
  }
}

/**
 * Recursively verify an evidence-carrying artifact provenance DAG starting at `provenanceRef`.
 * Performs cycle detection (`PROVENANCE_CYCLE_DETECTED`), link integrity checks
 * (`PROVENANCE_LINK_MISMATCH`), CAS hash/blob validation, evidence verification against `policy`,
 * and weakest-link assurance tier calculation across the entire dependency graph.
 */
export async function verifyArtifactProvenance(
  cas: ContentAddressedStore,
  provenanceRef: string,
  policy: ProvenancePolicy = {},
): Promise<ProvenanceVerificationResult> {
  const issues: ProvenanceAuditIssue[] = []
  const trace: ProvenanceAuditEntry[] = []
  const visiting = new Set<string>()
  const visited = new Map<string, { readonly tier: AssuranceTier, readonly artifactRef: string }>()
  const partition = policy.partition ?? 'any'
  const verifyBlobs = policy.verifyBlobs !== false
  const maxDepth = policy.maxDepth ?? 64

  const trustedSigners = policy.trustedSigners !== undefined ? normalizeTrustedPrincipals(policy.trustedSigners) : null
  const trustedBuilders = policy.trustedBuilders !== undefined ? normalizeTrustedPrincipals(policy.trustedBuilders) : null
  const trustedVks = policy.trustedVkHashes !== undefined ? new Set(policy.trustedVkHashes.map(v => v.toLowerCase())) : null
  const trustedTees = policy.trustedTeeMeasurements !== undefined ? new Set(policy.trustedTeeMeasurements) : null
  const allowedOrigins = policy.allowedZktlsOrigins !== undefined ? new Set(policy.allowedZktlsOrigins) : null

  async function visit(ref: string, depth: number): Promise<{ readonly tier: AssuranceTier, readonly artifactRef: string | null }> {
    const hash = tryParseCasRef(ref)
    if (hash === null) {
      issues.push({ code: 'PROVENANCE_INVALID_REF', provenanceRef: ref, message: `Invalid provenance CAS ref: ${ref}` })
      return { tier: 'unverified', artifactRef: null }
    }
    if (visiting.has(ref)) {
      issues.push({ code: 'PROVENANCE_CYCLE_DETECTED', provenanceRef: ref, message: `Cycle detected at provenance node ${ref}` })
      return { tier: 'unverified', artifactRef: null }
    }
    const cached = visited.get(ref)
    if (cached !== undefined) {
      return cached
    }
    if (depth > maxDepth) {
      issues.push({ code: 'PROVENANCE_MAX_DEPTH_EXCEEDED', provenanceRef: ref, message: `Provenance DAG exceeded maxDepth=${maxDepth}` })
      return { tier: 'unverified', artifactRef: null }
    }

    visiting.add(ref)
    try {
      let casNode: { readonly bytes: Uint8Array, readonly links: readonly string[] } | null
      try {
        casNode = await cas.get(hash, partition)
      } catch (err) {
        issues.push({
          code: 'PROVENANCE_CAS_TAMPERED',
          provenanceRef: ref,
          message: `CAS integrity failure reading ${ref}: ${err instanceof Error ? err.message : String(err)}`,
        })
        return { tier: 'unverified', artifactRef: null }
      }

      if (casNode === null) {
        issues.push({ code: 'PROVENANCE_NODE_MISSING', provenanceRef: ref, message: `Provenance node ${ref} not found in CAS` })
        return { tier: 'unverified', artifactRef: null }
      }

      let parsed: VerifiableArtifactProvenance
      try {
        parsed = assertValidProvenanceNode(JSON.parse(decoder.decode(casNode.bytes)))
      } catch (err) {
        issues.push({
          code: 'PROVENANCE_NODE_INVALID',
          provenanceRef: ref,
          message: err instanceof Error ? err.message : String(err),
        })
        return { tier: 'unverified', artifactRef: null }
      }

      // Check back-edges into the active DFS stack first so cycles are always reported explicitly.
      for (const inp of parsed.inputs) {
        if (inp.parentProvenanceRef !== undefined && visiting.has(inp.parentProvenanceRef)) {
          issues.push({
            code: 'PROVENANCE_CYCLE_DETECTED',
            provenanceRef: inp.parentProvenanceRef,
            message: `Provenance cycle detected: ${ref} -> ${inp.parentProvenanceRef}`,
          })
          return { tier: 'unverified', artifactRef: parsed.artifactRef }
        }
      }

      const expectedBytes = encoder.encode(canonicalJson(parsed))
      const expectedLinks = collectProvenanceLinks(parsed)
      const recomputedHash = computeCasHash(expectedBytes, expectedLinks)
      if (!bytesEqual(casNode.bytes, expectedBytes) || recomputedHash !== hash) {
        issues.push({
          code: 'PROVENANCE_CAS_TAMPERED',
          provenanceRef: ref,
          message: `Provenance node ${ref} does not match canonical CAS digest`,
        })
        return { tier: 'unverified', artifactRef: parsed.artifactRef }
      }

      if (verifyBlobs) {
        const artifactHash = parseCasRef(parsed.artifactRef)
        let artifactExists = false
        try {
          artifactExists = (await cas.get(artifactHash, partition)) !== null
        } catch {
          issues.push({
            code: 'PROVENANCE_CAS_TAMPERED',
            provenanceRef: ref,
            message: `Artifact blob ${parsed.artifactRef} failed CAS integrity check`,
          })
          return { tier: 'unverified', artifactRef: parsed.artifactRef }
        }
        if (!artifactExists) {
          issues.push({
            code: 'PROVENANCE_ARTIFACT_MISSING',
            provenanceRef: ref,
            message: `Artifact blob ${parsed.artifactRef} missing from CAS`,
          })
        }
      }

      if (policy.verifyEnvs) {
        const envCheck = await verifyVerifiableEnv(cas, parsed.envRoot, undefined, { partition })
        if (!envCheck.ok) {
          issues.push({
            code: envCheck.code ?? 'PROVENANCE_ENV_INVALID',
            provenanceRef: ref,
            message: `Environment ${parsed.envRoot} failed verification: ${envCheck.reason ?? 'unknown'}`,
          })
        }
      }

      let nodeTier: AssuranceTier = 'unverified'
      let hasPassedPropertyCheck = false
      const evidenceAudits: ProvenanceEvidenceAudit[] = []
      for (const ev of parsed.evidence) {
        const { audit, fatalCode } = await evaluateEvidenceItem(
          cas,
          parsed,
          ev,
          policy,
          trustedSigners,
          trustedBuilders,
          trustedVks,
          trustedTees,
          allowedOrigins,
        )
        evidenceAudits.push(audit)
        if (fatalCode !== null) {
          issues.push({
            code: fatalCode,
            provenanceRef: ref,
            message: `Evidence "${ev.kind}" failed: ${audit.reason ?? fatalCode}`,
          })
        }
        if (audit.ok) {
          nodeTier = maxTier(nodeTier, audit.tier)
          if (ev.kind === 'property-check') hasPassedPropertyCheck = true
        }
      }
      if (policy.requirePropertyCheck && !hasPassedPropertyCheck) {
        issues.push({
          code: 'PROVENANCE_PROPERTY_CHECK_MISSING',
          provenanceRef: ref,
          message: `Node ${ref} lacks a passing property-check evidence record`,
        })
      }

      trace.push({
        provenanceRef: ref,
        artifactRef: parsed.artifactRef,
        envRoot: parsed.envRoot,
        depth,
        nodeTier,
        evidence: evidenceAudits,
        inputs: parsed.inputs,
      })

      let weakest = nodeTier
      for (const inp of parsed.inputs) {
        if (verifyBlobs) {
          const inpHash = parseCasRef(inp.ref)
          try {
            const inpNode = await cas.get(inpHash, partition)
            if (inpNode === null) {
              issues.push({
                code: 'PROVENANCE_INPUT_MISSING',
                provenanceRef: ref,
                message: `Input "${inp.path}" (${inp.ref}) missing from CAS`,
              })
            }
          } catch {
            issues.push({
              code: 'PROVENANCE_CAS_TAMPERED',
              provenanceRef: ref,
              message: `Input "${inp.path}" (${inp.ref}) failed CAS integrity check`,
            })
          }
        }
        if (inp.parentProvenanceRef !== undefined) {
          const parentRes = await visit(inp.parentProvenanceRef, depth + 1)
          if (parentRes.artifactRef !== null && parentRes.artifactRef !== inp.ref) {
            issues.push({
              code: 'PROVENANCE_LINK_MISMATCH',
              provenanceRef: ref,
              message: `Input "${inp.path}" ref ${inp.ref} does not match parent provenance artifactRef ${parentRes.artifactRef}`,
            })
          }
          weakest = minTier(weakest, parentRes.tier)
        }
      }

      const result = { tier: weakest, artifactRef: parsed.artifactRef }
      visited.set(ref, result)
      return result
    } finally {
      visiting.delete(ref)
    }
  }

  const rootRes = await visit(provenanceRef, 0)
  const rawTier: AssuranceTier = issues.length > 0 && rootRes.artifactRef === null ? 'unverified' : rootRes.tier

  if (policy.minTier !== undefined && compareAssuranceTiers(rawTier, policy.minTier) < 0) {
    issues.push({
      code: 'PROVENANCE_TIER_INSUFFICIENT',
      provenanceRef,
      message: `Achieved weakest-link assurance tier "${rawTier}" is below required "${policy.minTier}"`,
    })
  }

  const ok = issues.length === 0
  return {
    ok,
    code: issues[0]?.code ?? null,
    achievedTier: ok ? rawTier : 'unverified',
    rootRef: provenanceRef,
    issues,
    trace,
  }
}

// ============================================================================
// 5. SLSA v1.1 / in-toto Statement Export (`exportInTotoStatement`)
// ============================================================================

export interface InTotoResourceAnnotations {
  readonly moduleRef?: string
  readonly compileCost?: VerifiableEnvPackageCompileCost
  readonly limits?: { readonly maxMemoryBytes: number, readonly maxFuel: number }
  readonly version?: string
  readonly drvRef?: string
  readonly sp1VkHash?: string
  readonly parentProvenanceRef?: string
  readonly verdict?: PropertyCheckVerdict
}

export interface InTotoResourceDescriptor {
  readonly name?: string
  readonly uri?: string
  readonly digest: Readonly<Record<string, string>>
  readonly mediaType?: string
  readonly annotations?: InTotoResourceAnnotations
}

export interface SlsaExternalParameters {
  readonly name?: string
  readonly runtimeRules?: string
  readonly baseHost?: string | null
  readonly compiler?: string | null
  readonly limits?: VerifiableEnvLimits
  readonly mountPolicy?: VerifiableEnvMountPolicy
  readonly initialVfsRoot?: string | null
  readonly envRoot?: string
  readonly command?: string
  readonly metadata?: JsonObject
}

export interface SlsaInternalParameters {
  readonly format: typeof VERIFIABLE_ENV_FORMAT | typeof PROVENANCE_NODE_FORMAT
  readonly packageCount?: number
  readonly evidenceKinds?: readonly ArtifactEvidence['kind'][]
}

export interface SlsaProvenanceV1Predicate {
  readonly buildDefinition: {
    readonly buildType: string
    readonly externalParameters: SlsaExternalParameters
    readonly internalParameters?: SlsaInternalParameters
    readonly resolvedDependencies: readonly InTotoResourceDescriptor[]
  }
  readonly runDetails: {
    readonly builder: {
      readonly id: string
      readonly version?: Readonly<Record<string, string>>
    }
    readonly metadata?: {
      readonly invocationId?: string
      readonly startedOn?: string
      readonly finishedOn?: string
    }
    readonly byproducts?: readonly InTotoResourceDescriptor[]
  }
}

export interface InTotoStatementV1 {
  readonly _type: typeof IN_TOTO_STATEMENT_TYPE
  readonly subject: readonly InTotoResourceDescriptor[]
  readonly predicateType: typeof SLSA_PROVENANCE_PREDICATE
  readonly predicate: SlsaProvenanceV1Predicate
}

export interface ExportInTotoOptions {
  readonly subjectName?: string
  readonly artifactBytes?: Uint8Array
  readonly provenanceRef?: string
  readonly builderId?: string
  readonly startedOn?: string
  readonly finishedOn?: string
}

/**
 * Export either a `VerifiableEnvManifest` or a `VerifiableArtifactProvenance` node as a
 * standards-compliant `https://in-toto.io/Statement/v1` document with an
 * `https://slsa.dev/provenance/v1` (SLSA v1.1) predicate.
 */
export async function exportInTotoStatement(
  source: VerifiableEnvManifest | VerifiableArtifactProvenance,
  options: ExportInTotoOptions = {},
): Promise<InTotoStatementV1> {
  if (source.format === VERIFIABLE_ENV_FORMAT) {
    const { envRoot, manifestBytes } = computeVerifiableEnvRoot(source)
    const manifestSha256 = await sha256Hex(manifestBytes)
    const envHash = parseCasRef(envRoot)

    const resolvedDependencies: InTotoResourceDescriptor[] = []
    const byproducts: InTotoResourceDescriptor[] = []

    if (source.initialVfsRoot !== null) {
      resolvedDependencies.push({
        name: 'initial-vfs',
        uri: source.initialVfsRoot,
        digest: { chronologCasSha256: parseCasRef(source.initialVfsRoot) },
      })
    }

    for (const pkgName of Object.keys(source.packages).sort()) {
      const pkg = source.packages[pkgName]
      if (!pkg) continue
      const annotations: InTotoResourceAnnotations = {
        moduleRef: pkg.moduleRef,
        compileCost: pkg.compileCost,
        limits: pkg.limits,
        ...(pkg.version !== null ? { version: pkg.version } : {}),
        ...(pkg.drvRef !== null ? { drvRef: pkg.drvRef } : {}),
        ...(pkg.sp1VkHash !== null ? { sp1VkHash: pkg.sp1VkHash } : {}),
      }
      resolvedDependencies.push({
        name: pkgName,
        uri: pkg.loweredRef,
        digest: { chronologCasSha256: parseCasRef(pkg.loweredRef) },
        mediaType: 'application/wasm',
        annotations,
      })
      if (pkg.compileProofRef !== null) {
        byproducts.push({
          name: `${pkgName}.compile-proof`,
          uri: pkg.compileProofRef,
          digest: { chronologCasSha256: parseCasRef(pkg.compileProofRef) },
        })
      }
      if (pkg.propertyVerdictRef !== null) {
        byproducts.push({
          name: `${pkgName}.property-verdict`,
          uri: pkg.propertyVerdictRef,
          digest: { chronologCasSha256: parseCasRef(pkg.propertyVerdictRef) },
        })
      }
    }

    const builderVersion: Record<string, string> = {
      runtimeRules: source.runtimeRules,
      ...(source.compiler !== null ? { compiler: source.compiler } : {}),
      ...(source.baseHost !== null ? { baseHost: source.baseHost } : {}),
    }

    return {
      _type: IN_TOTO_STATEMENT_TYPE,
      subject: [
        {
          name: options.subjectName ?? source.name,
          uri: envRoot,
          digest: {
            sha256: manifestSha256,
            chronologCasSha256: envHash,
          },
          mediaType: 'application/json',
        },
      ],
      predicateType: SLSA_PROVENANCE_PREDICATE,
      predicate: {
        buildDefinition: {
          buildType: 'https://chronolog.dev/verifiable-env/v1',
          externalParameters: {
            name: source.name,
            runtimeRules: source.runtimeRules,
            baseHost: source.baseHost,
            compiler: source.compiler,
            limits: source.limits,
            mountPolicy: source.mountPolicy,
            initialVfsRoot: source.initialVfsRoot,
          },
          internalParameters: {
            format: source.format,
            packageCount: Object.keys(source.packages).length,
          },
          resolvedDependencies,
        },
        runDetails: {
          builder: {
            id: options.builderId ?? `chronolog://verifiable-env/${source.baseHost ?? source.runtimeRules}`,
            version: builderVersion,
          },
          metadata: {
            invocationId: envRoot,
            ...(options.startedOn !== undefined ? { startedOn: options.startedOn } : {}),
            ...(options.finishedOn !== undefined ? { finishedOn: options.finishedOn } : {}),
          },
          ...(byproducts.length > 0 ? { byproducts } : {}),
        },
      },
    }
  }

  // VerifiableArtifactProvenance
  const artifactCasHash = parseCasRef(source.artifactRef)
  const envHash = parseCasRef(source.envRoot)
  const subjectDigest: Record<string, string> = options.artifactBytes !== undefined
    ? { sha256: await sha256Hex(options.artifactBytes), chronologCasSha256: artifactCasHash }
    : { chronologCasSha256: artifactCasHash }

  const resolvedDependencies: InTotoResourceDescriptor[] = [
    {
      name: 'verifiable-env',
      uri: source.envRoot,
      digest: { chronologCasSha256: envHash },
      mediaType: 'application/json',
    },
  ]

  const sortedInputs = [...source.inputs].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  for (const inp of sortedInputs) {
    resolvedDependencies.push({
      name: inp.path,
      uri: inp.ref,
      digest: { chronologCasSha256: parseCasRef(inp.ref) },
      ...(inp.parentProvenanceRef !== undefined ? { annotations: { parentProvenanceRef: inp.parentProvenanceRef } } : {}),
    })
  }

  const byproducts: InTotoResourceDescriptor[] = []
  for (const ev of source.evidence) {
    if (ev.kind === 'zk-execution' || ev.kind === 'zk-compile' || ev.kind === 'zktls-origin') {
      byproducts.push({
        name: ev.kind,
        uri: ev.proofRef,
        digest: { chronologCasSha256: parseCasRef(ev.proofRef) },
      })
    } else if (ev.kind === 'tee-attestation') {
      byproducts.push({
        name: `tee-attestation:${ev.provider}`,
        uri: ev.quoteRef,
        digest: { chronologCasSha256: parseCasRef(ev.quoteRef) },
      })
    } else if (ev.kind === 'property-check') {
      byproducts.push({
        name: 'property-check',
        uri: ev.outputRef,
        digest: { chronologCasSha256: parseCasRef(ev.outputRef) },
        annotations: { verdict: ev.verdict, drvRef: ev.drvRef },
      })
    }
  }

  return {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [
      {
        name: options.subjectName ?? source.name ?? source.artifactRef,
        uri: source.artifactRef,
        digest: subjectDigest,
      },
    ],
    predicateType: SLSA_PROVENANCE_PREDICATE,
    predicate: {
      buildDefinition: {
        buildType: 'https://chronolog.dev/artifact-provenance/v1',
        externalParameters: {
          envRoot: source.envRoot,
          ...(source.command !== undefined ? { command: source.command } : {}),
          ...(source.metadata !== undefined ? { metadata: source.metadata } : {}),
        },
        internalParameters: {
          format: source.format,
          evidenceKinds: source.evidence.map(e => e.kind),
        },
        resolvedDependencies,
      },
      runDetails: {
        builder: {
          id: options.builderId ?? `chronolog://verifiable-env/${envHash}`,
        },
        metadata: {
          invocationId: options.provenanceRef ?? source.artifactRef,
          ...(options.startedOn !== undefined ? { startedOn: options.startedOn } : {}),
          ...(options.finishedOn !== undefined ? { finishedOn: options.finishedOn } : {}),
        },
        ...(byproducts.length > 0 ? { byproducts } : {}),
      },
    },
  }
}
