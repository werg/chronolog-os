// SPDX-License-Identifier: MIT
// Browser-safe: content-addressed Verified UI Build & On-Log Publication Contract
// (`chronolog-verified-ui-build/v1`). Binds static UI/CSP/SRI audits, deterministic
// builder environments (`verifiable-env`), post-quantum ML-DSA-65 rebuild quorums,
// hardware TEE build attestations (`verifiable-tee`), Plonky3 `zk-seat` governance
// approvals, and double-entry ledger state anchors (`verifiable-circuits`) into one
// fail-closed verification boundary.

import {
  casRef,
  decodeTreeNode,
  parseCasRef,
  putBlobDag,
  putTreeDag,
  readBlobDag,
  tryParseCasRef,
  type CasPartition,
  type ContentAddressedStore,
} from '@chronolog/peer-session/kernel'
import { bytesToBase64 } from './base64.ts'
import { canonicalJson, sha256Hex } from './internal/util.ts'
import {
  createQuorumCertificate,
  quorumStatementDigest,
  verifyAnonymousExecutionRight,
  verifyLedgerTransition,
  verifyQuorumCertificate,
  type AnonymousExecutionProof,
  type AnonymousExecutionPurpose,
  type LedgerTransitionWitness,
  type QuorumCertificate,
  type QuorumSigner,
  type ZkSeatRuntime,
} from './verifiable-circuits.ts'
import {
  verifyVerifiableEnv,
  type VerifiableEnvManifest,
} from './verifiable-env.ts'
import {
  verifyTeeAttestation,
  type TeeQuoteEnvelope,
  type TeeReportBinding,
  type TeeTrustPolicy,
} from './verifiable-tee.ts'

export const VERIFIED_UI_BUILD_FORMAT = 'chronolog-verified-ui-build/v1' as const
export const VERIFIED_UI_BUILD_DIGEST_DOMAIN = 'chronolog/verified-ui-build/v1:' as const
export const VERIFIED_UI_QUORUM_DOMAIN = 'chronolog/verified-ui-build/v1' as const
export const VERIFIED_UI_CSP_DEFAULT =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"

export const VERIFIED_UI_MAX_FILES = 1024
export const VERIFIED_UI_MAX_TOTAL_BYTES = 32 * 1024 * 1024

const HEX_64_RE = /^[0-9a-f]{64}$/u
const SRI_SHA256_RE = /^sha256-[A-Za-z0-9+/]{43}=?$/u
const INTEGRITY_SHA256_TOKEN_RE = /(?:^|\s)sha256-[A-Za-z0-9+/]{43}=?(?:\s|$)/u
const HTML_FILE_RE = /\.(?:html?|xhtml|svg|xml)$/iu
const UNSAFE_PATH_CHAR_RE = /[\\%?#\u0000-\u001f\u007f]/u
const EXTERNAL_HTTP_RE = /^(?:https?:\/\/|\/\/)/iu
const ANY_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/iu
const INLINE_EVENT_ATTR_RE = /^on[a-z]+$/iu
const ACTIVE_PLUGIN_TAGS = new Set(['object', 'embed', 'applet'])
const ACTIVE_DATA_URI_ATTRS = new Set(['href', 'xlink:href', 'action', 'formaction'])
const ACTIVE_DATA_SRC_TAGS = new Set(['script', 'iframe', 'frame', 'embed'])

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const ASSURANCE_RANK: Readonly<Record<UiAssuranceTier, number>> = Object.freeze({
  unverified: 0,
  'build-quorum': 1,
  'tee-attested': 2,
  'zk-proven': 3,
})

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type UiPropertyVerdict = 'passed-bounded' | 'refuted' | 'inconclusive'
export type UiAssuranceTier = 'zk-proven' | 'tee-attested' | 'build-quorum' | 'unverified'

export type UiAuditViolationCode =
  | 'UI_BUNDLE_EMPTY'
  | 'UI_MISSING_INDEX_HTML'
  | 'UI_TOO_MANY_FILES'
  | 'UI_TOO_LARGE'
  | 'UI_PATH_UNSAFE'
  | 'UI_EXTERNAL_SCRIPT_UNPINNED'
  | 'UI_EXTERNAL_SCRIPT_DISALLOWED'
  | 'UI_INLINE_SCRIPT_DISALLOWED'
  | 'UI_INLINE_EVENT_HANDLER_DISALLOWED'
  | 'UI_IFRAME_SRCDOC_DISALLOWED'
  | 'UI_ACTIVE_PLUGIN_DISALLOWED'
  | 'UI_META_DIRECTIVE_DISALLOWED'
  | 'UI_JAVASCRIPT_URI_DISALLOWED'
  | 'UI_BASE_TAG_DISALLOWED'
  | 'UI_CSP_HEADER_UNSAFE'

export interface UiAuditViolation {
  readonly file: string
  readonly code: UiAuditViolationCode
  readonly detail: string
}

export interface UiBundleFileEntry {
  readonly bytes: number
  readonly sha256: string
  readonly sri: string
}

export interface AuditUiBundleOptions {
  /** Enforce strict CSP/static HTML safety checks. Defaults to `true`. */
  readonly strictCsp?: boolean
  /** Allow inline `<script>` blocks when `strictCsp` is true. Defaults to `false`. */
  readonly allowInlineScripts?: boolean
  /** Allowed external script origins (e.g. `['https://cdn.example']`). Empty by default (rejects all external scripts). */
  readonly allowExternalScripts?: readonly string[]
  /** Require `index.html` in the bundle. Defaults to `true`. */
  readonly requireIndexHtml?: boolean
  readonly maxFiles?: number
  readonly maxTotalBytes?: number
}

export interface AuditUiBundleResult {
  readonly ok: boolean
  readonly totalBytes: number
  readonly fileCount: number
  readonly files: Readonly<Record<string, UiBundleFileEntry>>
  readonly sriMap: Readonly<Record<string, string>>
  readonly violations: readonly UiAuditViolation[]
}

export interface UiLedgerAnchor {
  readonly ledgerTopic: string
  readonly stateRoot: string
  readonly transitionWitness?: LedgerTransitionWitness | null
}

export interface VerifiedUiBuildEvidence {
  readonly quorumCert?: QuorumCertificate | null
  readonly zkReceiptRef?: string | null
  readonly teeAttestation?: TeeQuoteEnvelope | null
  readonly zkSeatApproval?: AnonymousExecutionProof | null
}

export interface VerifiedUiBuildCore {
  readonly format: typeof VERIFIED_UI_BUILD_FORMAT
  readonly appName: string
  readonly version: string
  readonly branch: string
  readonly sourceRoot: string
  readonly envRoot: string
  readonly builderPackage: string
  readonly buildCommand: readonly string[]
  readonly uiTreeRoot: string
  readonly csp: string
  readonly files: Readonly<Record<string, UiBundleFileEntry>>
  readonly reducerRef?: string | null
  readonly propertyVerdictRef?: string | null
  readonly propertyVerdict?: UiPropertyVerdict | null
  readonly ledgerAnchor?: UiLedgerAnchor | null
}

export interface VerifiedUiBuildManifest extends VerifiedUiBuildCore {
  readonly uiBuildDigest?: string
  readonly evidence: VerifiedUiBuildEvidence
}

export interface CreateVerifiedUiBuildOptions {
  readonly appName: string
  readonly version: string
  readonly branch: string
  readonly sourceRoot: string
  readonly envRoot: string
  readonly builderPackage: string
  readonly buildCommand: readonly string[]
  readonly files: Readonly<Record<string, Uint8Array | string>>
  readonly csp?: string
  readonly strictCsp?: boolean
  readonly allowInlineScripts?: boolean
  readonly allowExternalScripts?: readonly string[]
  readonly reducerRef?: string | null
  readonly propertyVerdictRef?: string | null
  readonly propertyVerdict?: UiPropertyVerdict | null
  readonly ledgerAnchor?: UiLedgerAnchor | null
  readonly signers?: readonly QuorumSigner[]
  readonly quorumCert?: QuorumCertificate | null
  readonly zkReceiptRef?: string | null
  readonly teeAttestation?: TeeQuoteEnvelope | null
  readonly zkSeatApproval?: AnonymousExecutionProof | null
  readonly partition?: CasPartition
}

export interface CreatedVerifiedUiBuild {
  readonly manifestRef: string
  readonly uiBuildDigest: string
  readonly uiTreeRoot: string
  readonly manifest: VerifiedUiBuildManifest & { readonly uiBuildDigest: string }
  readonly sriMap: Readonly<Record<string, string>>
}

export interface UiZkSeatPolicy {
  readonly seatsRoot: Uint8Array | string
  readonly depth: number
  readonly mode?: 'changing' | 'lasting'
  readonly cohortsMask: bigint
  readonly validAtMinute: number
  readonly secretBeforeMinute?: number
  readonly memberSinceMaxMinute?: number
  /** Expected `zk-seat` purpose; `challengeNonce` defaults to `uiBuildDigest` when omitted. */
  readonly purpose: Omit<AnonymousExecutionPurpose, 'challengeNonce'> & { readonly challengeNonce?: string }
  readonly runtime?: ZkSeatRuntime
}

export interface VerifyUiPublicationPolicy {
  /** Minimum assurance tier required. Defaults to `'build-quorum'`. */
  readonly minAssurance?: UiAssuranceTier
  /** Enforce strict CSP/static HTML verification. Defaults to `true`. */
  readonly strictCsp?: boolean
  readonly allowInlineScripts?: boolean
  readonly allowExternalScripts?: readonly string[]
  /** Require `propertyVerdict === 'passed-bounded'`. Defaults to `true` whenever `manifest.reducerRef` is set. */
  readonly requirePassingPropertyCheck?: boolean
  /** Re-verify `manifest.envRoot` in CAS via `verifyVerifiableEnv`. */
  readonly verifyEnv?: boolean
  /** Optional allowlist of trusted `envRoot` CAS refs. */
  readonly allowedEnvRoots?: readonly string[] | ReadonlySet<string>
  /** Optional expected `verifiable-env` manifest forwarded to `verifyVerifiableEnv`. */
  readonly expectedEnvManifest?: VerifiableEnvManifest
  /** Trusted builder principals (64-hex principal IDs or 3904-hex ML-DSA-65 public keys). */
  readonly trustedBuilders?: Iterable<string>
  /** Minimum distinct trusted builders required for `quorumCert` (defaults to 1 when `trustedBuilders` is set). */
  readonly builderQuorum?: number
  /** Optional TEE trust policy to verify `evidence.teeAttestation`. */
  readonly teePolicy?: TeeTrustPolicy
  /** Optional expected TEE binding overrides (defaults bind `envRoot`, `drvHash: uiBuildDigest`, `outputRoot: uiTreeRoot`). */
  readonly expectTeeBinding?: Partial<TeeReportBinding>
  /** Optional Plonky3 `zk-seat` governance approval policy (bound to `uiBuildDigest`). */
  readonly zkSeatPolicy?: UiZkSeatPolicy
  /** Require `evidence.zkSeatApproval` to be present & valid (automatically true when `zkSeatPolicy` is set). */
  readonly requireZkSeatApproval?: boolean
  /** Optional expected `ledgerAnchor.stateRoot`. */
  readonly expectLedgerStateRoot?: string
  /** Optional expected `ledgerAnchor.transitionWitness.preStateRoot`. */
  readonly expectLedgerPreStateRoot?: string
  readonly allowNegativeLedgerAccounts?: Iterable<string>
  /** Optional trusted ZK receipt CAS refs or custom verifier callback for `evidence.zkReceiptRef`. */
  readonly trustedZkReceiptRefs?: readonly string[] | ReadonlySet<string>
  readonly verifyZkReceipt?: (
    receiptBytes: Uint8Array,
    context: { readonly manifest: VerifiedUiBuildManifest, readonly uiBuildDigest: string },
  ) => boolean | Promise<boolean>
  readonly partition?: CasPartition | 'any'
}

export interface VerifyUiPublicationChecks {
  readonly manifestIntegrity: boolean
  readonly treeAndSri: boolean
  readonly cspAudit: boolean
  readonly env: boolean | null
  readonly propertyVerdict: boolean | null
  readonly ledgerAnchor: boolean | null
  readonly quorum: boolean | null
  readonly tee: boolean | null
  readonly zkReceipt: boolean | null
  readonly zkSeatApproval: boolean | null
}

export interface VerifyUiPublicationResult {
  readonly ok: boolean
  readonly code: string | null
  readonly reason: string | null
  readonly assurance: UiAssuranceTier
  readonly uiBuildDigest: string | null
  readonly uiTreeRoot: string | null
  readonly manifest: VerifiedUiBuildManifest | null
  readonly sriMap: Readonly<Record<string, string>>
  readonly violations: readonly UiAuditViolation[]
  readonly verifiedBuilders: readonly string[]
  readonly checks: VerifyUiPublicationChecks
}

export interface VerifiedUiError extends Error {
  readonly code: string
  readonly violations?: readonly UiAuditViolation[]
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function uiError(
  code: string,
  message: string,
  options?: { readonly cause?: unknown, readonly violations?: readonly UiAuditViolation[] },
): VerifiedUiError {
  const err = new Error(
    `${code}: ${message}`,
    options?.cause !== undefined ? { cause: options.cause } : undefined,
  ) as VerifiedUiError & { code: string, violations?: readonly UiAuditViolation[] }
  err.code = code
  if (options?.violations !== undefined) err.violations = options.violations
  return err
}

function toArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes as Uint8Array<ArrayBuffer>
  }
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength))
  copy.set(bytes)
  return copy
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    if (b === undefined) break
    out += b.toString(16).padStart(2, '0')
  }
  return out
}

async function hashAndSri(bytes: Uint8Array): Promise<UiBundleFileEntry> {
  const digestBuf = await globalThis.crypto.subtle.digest('SHA-256', toArrayBufferBytes(bytes))
  const digest = new Uint8Array(digestBuf)
  return {
    bytes: bytes.byteLength,
    sha256: bytesToHex(digest),
    sri: `sha256-${bytesToBase64(digest)}`,
  }
}

function compareUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isSafeRelativePath(path: string): boolean {
  if (typeof path !== 'string' || path.length === 0 || path.length > 512) return false
  if (UNSAFE_PATH_CHAR_RE.test(path)) return false
  if (path.startsWith('/') || path.endsWith('/')) return false
  const parts = path.split('/')
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.startsWith('.') || Object.hasOwn(Object.prototype, part)) {
      return false
    }
  }
  return true
}

function toStringSet(items: readonly string[] | ReadonlySet<string> | undefined): Set<string> {
  if (!items) return new Set()
  return items instanceof Set ? new Set(items) : new Set(items)
}

function normalizeOriginSet(origins: readonly string[] | undefined): Set<string> {
  const set = new Set<string>()
  if (!origins) return set
  for (const raw of origins) {
    if (typeof raw !== 'string' || raw.trim().length === 0) continue
    try {
      const parsed = new URL(raw.startsWith('//') ? `https:${raw}` : raw)
      if (parsed.origin && parsed.origin !== 'null') {
        set.add(parsed.origin.toLowerCase())
      }
    } catch {
      // Ignore malformed allowlist entries rather than crashing; fail closed.
    }
  }
  return set
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  colon: ':',
  tab: '\t',
  newline: '\n',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
})

function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:#x([0-9a-f]+);?|#([0-9]+);?|([a-z]+);)/giu,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16)
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
      }
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10)
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
      }
      if (named !== undefined) {
        const lower = named.toLowerCase()
        if (Object.hasOwn(NAMED_HTML_ENTITIES, lower)) {
          return NAMED_HTML_ENTITIES[lower]!
        }
      }
      return match
    },
  )
}

function normalizeDecodedUriValue(rawValue: string): string {
  return decodeHtmlEntities(rawValue).replace(/[\u0000-\u0020\u007f]+/gu, '')
}

function normalizeSchemeCheck(rawValue: string): string {
  return normalizeDecodedUriValue(rawValue).toLowerCase()
}

function validateStrictCspHeader(csp: string, allowInlineScripts: boolean): string | null {
  const directives = new Map<string, string[]>()
  for (const rawPart of csp.split(';')) {
    const trimmed = rawPart.trim()
    if (!trimmed) continue
    const tokens = trimmed.split(/\s+/u).map(t => t.toLowerCase())
    const name = tokens[0]
    if (!name) continue
    const sources = tokens.slice(1)
    const existing = directives.get(name)
    if (existing) {
      existing.push(...sources)
    } else {
      directives.set(name, sources)
    }
  }

  for (const [name, sources] of directives) {
    for (const token of sources) {
      const stripped = token.replace(/^['"]|['"]$/gu, '')
      if (stripped === 'unsafe-eval') {
        return `CSP directive "${name}" disallows 'unsafe-eval' under strictCsp`
      }
    }
  }

  for (const dirName of ['default-src', 'script-src', 'script-src-elem'] as const) {
    const sources = directives.get(dirName)
    if (!sources) continue
    for (const token of sources) {
      const stripped = token.replace(/^['"]|['"]$/gu, '')
      if (token === '*' || stripped === '*') {
        return `CSP directive "${dirName}" disallows wildcard "*" under strictCsp`
      }
      if (
        !allowInlineScripts &&
        stripped === 'unsafe-inline' &&
        (dirName === 'script-src' || dirName === 'script-src-elem' || !directives.has('script-src'))
      ) {
        return `CSP directive "${dirName}" disallows 'unsafe-inline' under strictCsp`
      }
    }
  }

  return null
}

interface ParsedHtmlAttribute {
  readonly name: string
  readonly value: string
}

interface ParsedHtmlStartTag {
  readonly name: string
  readonly attrs: readonly ParsedHtmlAttribute[]
  readonly selfClosing: boolean
  readonly body?: string
}

function isHtmlSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
}

/**
 * Real state-machine HTML/XML tokenizer.
 * Tracks `data`, `comment` (ONLY entered from `data`, never inside quoted attribute values),
 * `tagName`, `attrName`, `attrValue` (double/single/unquoted), and rawtext `<script>` bodies.
 */
function tokenizeHtmlStartTags(input: string): ParsedHtmlStartTag[] {
  const tags: ParsedHtmlStartTag[] = []
  const len = input.length

  const STATE_DATA = 0
  const STATE_COMMENT = 1
  const STATE_TAG_NAME = 2
  const STATE_BEFORE_ATTR_NAME = 3
  const STATE_ATTR_NAME = 4
  const STATE_AFTER_ATTR_NAME = 5
  const STATE_BEFORE_ATTR_VALUE = 6
  const STATE_ATTR_VALUE_DOUBLE = 7
  const STATE_ATTR_VALUE_SINGLE = 8
  const STATE_ATTR_VALUE_UNQUOTED = 9

  let state: number = STATE_DATA
  let i = 0
  let currentTag = ''
  let currentAttrs: ParsedHtmlAttribute[] = []
  let currentAttrName = ''
  let currentAttrValue = ''
  let selfClosing = false

  const emitTag = (): void => {
    const tagName = currentTag.toLowerCase()
    const attrs = currentAttrs
    const isSelfClosing = selfClosing
    currentTag = ''
    currentAttrs = []
    currentAttrName = ''
    currentAttrValue = ''
    selfClosing = false

    if (tagName === 'script' && !isSelfClosing) {
      // Rawtext scan until matching </script...> or EOF.
      const bodyStart = i
      let bodyEnd = len
      let cursor = i
      while (cursor < len) {
        const lt = input.indexOf('<', cursor)
        if (lt === -1) break
        if (
          input.charCodeAt(lt + 1) === 0x2f && // '/'
          input.slice(lt + 2, lt + 8).toLowerCase() === 'script'
        ) {
          const after = lt + 8
          const nextCh = after < len ? input.charCodeAt(after) : 0x3e
          if (nextCh === 0x3e || nextCh === 0x2f || isHtmlSpace(nextCh)) {
            bodyEnd = lt
            const closeGt = input.indexOf('>', after)
            i = closeGt === -1 ? len : closeGt + 1
            break
          }
        }
        cursor = lt + 1
      }
      if (bodyEnd === len) {
        i = len
      }
      tags.push({ name: tagName, attrs, selfClosing: false, body: input.slice(bodyStart, bodyEnd) })
      return
    }

    tags.push({ name: tagName, attrs, selfClosing: isSelfClosing })
  }

  while (i < len) {
    const ch = input.charCodeAt(i)

    if (state === STATE_DATA) {
      if (ch === 0x3c) { // '<'
        if (input.startsWith('<!--', i)) {
          state = STATE_COMMENT
          i += 4
          continue
        }
        if (input.startsWith('<![CDATA[', i)) {
          const end = input.indexOf(']]>', i + 9)
          i = end === -1 ? len : end + 3
          continue
        }
        const next = i + 1 < len ? input.charCodeAt(i + 1) : -1
        if (next === 0x2f) { // '</' closing tag
          const gt = input.indexOf('>', i + 2)
          i = gt === -1 ? len : gt + 1
          continue
        }
        if (next === 0x21 || next === 0x3f) { // '<!' or '<?'
          const gt = input.indexOf('>', i + 2)
          i = gt === -1 ? len : gt + 1
          continue
        }
        if (isAsciiAlpha(next)) {
          currentTag = ''
          currentAttrs = []
          selfClosing = false
          state = STATE_TAG_NAME
          i += 1
          continue
        }
      }
      i += 1
      continue
    }

    if (state === STATE_COMMENT) {
      const end = input.indexOf('-->', i)
      if (end === -1) {
        i = len
      } else {
        i = end + 3
        state = STATE_DATA
      }
      continue
    }

    if (state === STATE_TAG_NAME) {
      if (isHtmlSpace(ch)) {
        state = STATE_BEFORE_ATTR_NAME
        i += 1
      } else if (ch === 0x2f) { // '/'
        if (i + 1 < len && input.charCodeAt(i + 1) === 0x3e) {
          selfClosing = true
          i += 2
          state = STATE_DATA
          emitTag()
        } else {
          state = STATE_BEFORE_ATTR_NAME
          i += 1
        }
      } else if (ch === 0x3e) { // '>'
        i += 1
        state = STATE_DATA
        emitTag()
      } else {
        currentTag += input[i]!
        i += 1
      }
      continue
    }

    if (state === STATE_BEFORE_ATTR_NAME) {
      if (isHtmlSpace(ch)) {
        i += 1
      } else if (ch === 0x2f) { // '/'
        if (i + 1 < len && input.charCodeAt(i + 1) === 0x3e) {
          selfClosing = true
          i += 2
          state = STATE_DATA
          emitTag()
        } else {
          // '/' acts as an attribute separator in HTML5 (e.g. <svg/onload=...>).
          i += 1
        }
      } else if (ch === 0x3e) { // '>'
        i += 1
        state = STATE_DATA
        emitTag()
      } else {
        currentAttrName = input[i]!
        currentAttrValue = ''
        state = STATE_ATTR_NAME
        i += 1
      }
      continue
    }

    if (state === STATE_ATTR_NAME) {
      if (isHtmlSpace(ch)) {
        state = STATE_AFTER_ATTR_NAME
        i += 1
      } else if (ch === 0x3d) { // '='
        state = STATE_BEFORE_ATTR_VALUE
        i += 1
      } else if (ch === 0x2f) { // '/'
        currentAttrs.push({ name: currentAttrName.toLowerCase(), value: '' })
        currentAttrName = ''
        if (i + 1 < len && input.charCodeAt(i + 1) === 0x3e) {
          selfClosing = true
          i += 2
          state = STATE_DATA
          emitTag()
        } else {
          state = STATE_BEFORE_ATTR_NAME
          i += 1
        }
      } else if (ch === 0x3e) { // '>'
        currentAttrs.push({ name: currentAttrName.toLowerCase(), value: '' })
        currentAttrName = ''
        i += 1
        state = STATE_DATA
        emitTag()
      } else {
        currentAttrName += input[i]!
        i += 1
      }
      continue
    }

    if (state === STATE_AFTER_ATTR_NAME) {
      if (isHtmlSpace(ch)) {
        i += 1
      } else if (ch === 0x3d) { // '='
        state = STATE_BEFORE_ATTR_VALUE
        i += 1
      } else if (ch === 0x2f) { // '/'
        currentAttrs.push({ name: currentAttrName.toLowerCase(), value: '' })
        currentAttrName = ''
        if (i + 1 < len && input.charCodeAt(i + 1) === 0x3e) {
          selfClosing = true
          i += 2
          state = STATE_DATA
          emitTag()
        } else {
          state = STATE_BEFORE_ATTR_NAME
          i += 1
        }
      } else if (ch === 0x3e) { // '>'
        currentAttrs.push({ name: currentAttrName.toLowerCase(), value: '' })
        currentAttrName = ''
        i += 1
        state = STATE_DATA
        emitTag()
      } else {
        currentAttrs.push({ name: currentAttrName.toLowerCase(), value: '' })
        currentAttrName = input[i]!
        currentAttrValue = ''
        state = STATE_ATTR_NAME
        i += 1
      }
      continue
    }

    if (state === STATE_BEFORE_ATTR_VALUE) {
      if (isHtmlSpace(ch)) {
        i += 1
      } else if (ch === 0x22) { // '"'
        currentAttrValue = ''
        state = STATE_ATTR_VALUE_DOUBLE
        i += 1
      } else if (ch === 0x27) { // "'"
        currentAttrValue = ''
        state = STATE_ATTR_VALUE_SINGLE
        i += 1
      } else if (ch === 0x3e) { // '>'
        currentAttrs.push({ name: currentAttrName.toLowerCase(), value: '' })
        currentAttrName = ''
        i += 1
        state = STATE_DATA
        emitTag()
      } else {
        currentAttrValue = input[i]!
        state = STATE_ATTR_VALUE_UNQUOTED
        i += 1
      }
      continue
    }

    if (state === STATE_ATTR_VALUE_DOUBLE) {
      if (ch === 0x22) { // '"'
        currentAttrs.push({ name: currentAttrName.toLowerCase(), value: currentAttrValue })
        currentAttrName = ''
        currentAttrValue = ''
        state = STATE_BEFORE_ATTR_NAME
        i += 1
      } else {
        currentAttrValue += input[i]!
        i += 1
      }
      continue
    }

    if (state === STATE_ATTR_VALUE_SINGLE) {
      if (ch === 0x27) { // "'"
        currentAttrs.push({ name: currentAttrName.toLowerCase(), value: currentAttrValue })
        currentAttrName = ''
        currentAttrValue = ''
        state = STATE_BEFORE_ATTR_NAME
        i += 1
      } else {
        currentAttrValue += input[i]!
        i += 1
      }
      continue
    }

    // STATE_ATTR_VALUE_UNQUOTED
    if (isHtmlSpace(ch)) {
      currentAttrs.push({ name: currentAttrName.toLowerCase(), value: currentAttrValue })
      currentAttrName = ''
      currentAttrValue = ''
      state = STATE_BEFORE_ATTR_NAME
      i += 1
    } else if (ch === 0x3e) { // '>'
      currentAttrs.push({ name: currentAttrName.toLowerCase(), value: currentAttrValue })
      currentAttrName = ''
      currentAttrValue = ''
      i += 1
      state = STATE_DATA
      emitTag()
    } else {
      currentAttrValue += input[i]!
      i += 1
    }
  }

  // Flush any unclosed tag at EOF so truncated payloads cannot evade inspection.
  if (state !== STATE_DATA && state !== STATE_COMMENT && currentTag.length > 0) {
    if (currentAttrName.length > 0) {
      currentAttrs.push({ name: currentAttrName.toLowerCase(), value: currentAttrValue })
    }
    emitTag()
  }

  return tags
}

function scanHtmlStrictCsp(
  file: string,
  html: string,
  options: {
    readonly allowInlineScripts: boolean
    readonly allowedExternalOrigins: ReadonlySet<string>
  },
  violations: UiAuditViolation[],
): void {
  const tags = tokenizeHtmlStartTags(html)

  for (const tag of tags) {
    const tagName = tag.name
    const attrs = tag.attrs

    // 1. Inspect <script> elements (using decoded, control-char-stripped src values).
    if (tagName === 'script') {
      const srcAttr = attrs.find(a => a.name === 'src')
      const integrityAttr = attrs.find(a => a.name === 'integrity')
      const body = tag.body ?? ''

      if (srcAttr !== undefined) {
        const cleanedSrc = normalizeDecodedUriValue(srcAttr.value)
        const normalizedSrc = cleanedSrc.toLowerCase()
        if (normalizedSrc.startsWith('javascript:') || normalizedSrc.startsWith('vbscript:')) {
          violations.push({
            file,
            code: 'UI_JAVASCRIPT_URI_DISALLOWED',
            detail: `script src uses disallowed script URI ("${srcAttr.value}")`,
          })
        } else if (normalizedSrc.startsWith('data:')) {
          violations.push({
            file,
            code: 'UI_EXTERNAL_SCRIPT_DISALLOWED',
            detail: `script src uses disallowed data: URI ("${srcAttr.value}")`,
          })
        } else if (EXTERNAL_HTTP_RE.test(cleanedSrc)) {
          let origin: string | null = null
          try {
            origin = new URL(cleanedSrc.startsWith('//') ? `https:${cleanedSrc}` : cleanedSrc).origin.toLowerCase()
          } catch {
            origin = null
          }
          const decodedIntegrity = integrityAttr !== undefined ? decodeHtmlEntities(integrityAttr.value) : ''
          const hasSha256Integrity =
            integrityAttr !== undefined && INTEGRITY_SHA256_TOKEN_RE.test(decodedIntegrity)
          if (!hasSha256Integrity) {
            violations.push({
              file,
              code: 'UI_EXTERNAL_SCRIPT_UNPINNED',
              detail: `external script "${cleanedSrc}" is missing a valid sha256 SRI integrity attribute`,
            })
          }
          if (options.allowedExternalOrigins.size === 0 || origin === null || !options.allowedExternalOrigins.has(origin)) {
            violations.push({
              file,
              code: 'UI_EXTERNAL_SCRIPT_DISALLOWED',
              detail: `external script origin "${origin ?? cleanedSrc}" is not permitted by allowExternalScripts`,
            })
          }
        } else if (ANY_SCHEME_RE.test(cleanedSrc)) {
          violations.push({
            file,
            code: 'UI_EXTERNAL_SCRIPT_DISALLOWED',
            detail: `script src "${cleanedSrc}" uses a disallowed URI scheme`,
          })
        }

        if (body.trim().length > 0 && !options.allowInlineScripts) {
          violations.push({
            file,
            code: 'UI_INLINE_SCRIPT_DISALLOWED',
            detail: 'script tag with src also contains inline script body',
          })
        }
      } else if (!options.allowInlineScripts) {
        violations.push({
          file,
          code: 'UI_INLINE_SCRIPT_DISALLOWED',
          detail: 'inline <script> block is disallowed under strict CSP',
        })
      }
    }

    // 2. Reject <base> tags (relative-URL hijacking).
    if (tagName === 'base') {
      const hrefAttr = attrs.find(a => a.name === 'href')
      violations.push({
        file,
        code: 'UI_BASE_TAG_DISALLOWED',
        detail: hrefAttr
          ? `<base href="${hrefAttr.value}"> is disallowed under strict CSP (base-uri 'none')`
          : "<base> tag is disallowed under strict CSP (base-uri 'none')",
      })
    }

    // 3. Reject active plugin elements (<object>, <embed>, <applet>).
    if (ACTIVE_PLUGIN_TAGS.has(tagName)) {
      violations.push({
        file,
        code: 'UI_ACTIVE_PLUGIN_DISALLOWED',
        detail: `<${tagName}> active plugin element is disallowed under strict CSP`,
      })
    }

    // 4. Reject <iframe srcdoc=...>.
    if (tagName === 'iframe' && attrs.some(a => a.name === 'srcdoc')) {
      violations.push({
        file,
        code: 'UI_IFRAME_SRCDOC_DISALLOWED',
        detail: '<iframe srcdoc=...> is disallowed under strict CSP',
      })
    }

    // 5. Reject <meta http-equiv="refresh"|"content-security-policy">.
    if (tagName === 'meta') {
      const httpEquivAttr = attrs.find(a => a.name === 'http-equiv')
      if (httpEquivAttr !== undefined) {
        const normalizedEquiv = normalizeSchemeCheck(httpEquivAttr.value)
        if (normalizedEquiv === 'refresh' || normalizedEquiv === 'content-security-policy') {
          violations.push({
            file,
            code: 'UI_META_DIRECTIVE_DISALLOWED',
            detail: `<meta http-equiv="${normalizedEquiv}"> is disallowed under strict CSP`,
          })
        }
      }
    }

    // 6. Inspect all attributes on every tag: inline event handlers and active URI schemes.
    for (const attr of attrs) {
      if (INLINE_EVENT_ATTR_RE.test(attr.name) && !options.allowInlineScripts) {
        violations.push({
          file,
          code: 'UI_INLINE_EVENT_HANDLER_DISALLOWED',
          detail: `<${tagName} ${attr.name}=...> inline event handler is disallowed under strict CSP`,
        })
      }

      // Avoid duplicate violation for <script src=...> already checked above.
      if (tagName === 'script' && attr.name === 'src') continue

      const normalized = normalizeSchemeCheck(attr.value)
      if (
        normalized.startsWith('javascript:') ||
        normalized.startsWith('vbscript:') ||
        normalized.includes('url(javascript:') ||
        normalized.includes('url(vbscript:') ||
        (tagName === 'meta' && attr.name === 'content' && (normalized.includes('javascript:') || normalized.includes('vbscript:') || normalized.includes('url=data:')))
      ) {
        violations.push({
          file,
          code: 'UI_JAVASCRIPT_URI_DISALLOWED',
          detail: `<${tagName} ${attr.name}="..."> contains a disallowed script URI`,
        })
        continue
      }

      const isActiveDataAttr =
        ACTIVE_DATA_URI_ATTRS.has(attr.name) ||
        (attr.name === 'src' && ACTIVE_DATA_SRC_TAGS.has(tagName)) ||
        (tagName === 'object' && attr.name === 'data')
      if (isActiveDataAttr && normalized.startsWith('data:')) {
        violations.push({
          file,
          code: 'UI_JAVASCRIPT_URI_DISALLOWED',
          detail: `<${tagName} ${attr.name}="..."> contains a disallowed data: URI in an active attribute`,
        })
      }
    }
  }
}

function assertRequiredCasRef(ref: unknown, field: string): string {
  if (typeof ref !== 'string' || tryParseCasRef(ref) === null) {
    throw uiError('UI_BUILD_INVALID_REF', `${field} must be a valid cas:sha256-<64-hex> reference`)
  }
  return ref
}

function assertOptionalCasRef(ref: string | null | undefined, field: string): string | null {
  if (ref === undefined || ref === null) return null
  return assertRequiredCasRef(ref, field)
}

function isValidPropertyVerdict(value: unknown): value is UiPropertyVerdict {
  return value === 'passed-bounded' || value === 'refuted' || value === 'inconclusive'
}

function normalizeCoreFields(core: VerifiedUiBuildCore): Record<string, unknown> {
  const sortedFiles: Record<string, UiBundleFileEntry> = {}
  for (const path of Object.keys(core.files).sort(compareUtf16)) {
    const entry = core.files[path]
    if (entry !== undefined) {
      sortedFiles[path] = {
        bytes: entry.bytes,
        sha256: entry.sha256,
        sri: entry.sri,
      }
    }
  }
  const ledgerAnchor = core.ledgerAnchor
    ? {
        ledgerTopic: core.ledgerAnchor.ledgerTopic,
        stateRoot: core.ledgerAnchor.stateRoot,
        ...(core.ledgerAnchor.transitionWitness !== undefined && core.ledgerAnchor.transitionWitness !== null
          ? { transitionWitness: core.ledgerAnchor.transitionWitness }
          : {}),
      }
    : null

  return {
    format: VERIFIED_UI_BUILD_FORMAT,
    appName: core.appName,
    version: core.version,
    branch: core.branch,
    sourceRoot: core.sourceRoot,
    envRoot: core.envRoot,
    builderPackage: core.builderPackage,
    buildCommand: [...core.buildCommand],
    uiTreeRoot: core.uiTreeRoot,
    csp: core.csp,
    files: sortedFiles,
    reducerRef: core.reducerRef ?? null,
    propertyVerdictRef: core.propertyVerdictRef ?? null,
    propertyVerdict: core.propertyVerdict ?? null,
    ledgerAnchor,
  }
}

// ---------------------------------------------------------------------------
// 1. Strict Static UI / CSP / SRI Bundle Audit
// ---------------------------------------------------------------------------

/**
 * Audit a UI bundle's paths, size limits, mandatory `index.html`, per-file WebCrypto SHA-256 /
 * SRI hashes, and (by default) strict CSP static HTML safety rules.
 */
export async function auditUiBundleFiles(
  inputFiles: Readonly<Record<string, Uint8Array | string>>,
  options: AuditUiBundleOptions = {},
): Promise<AuditUiBundleResult> {
  const strictCsp = options.strictCsp ?? true
  const allowInlineScripts = options.allowInlineScripts ?? false
  const allowedExternalOrigins = normalizeOriginSet(options.allowExternalScripts)
  const requireIndexHtml = options.requireIndexHtml ?? true
  const maxFiles = options.maxFiles ?? VERIFIED_UI_MAX_FILES
  const maxTotalBytes = options.maxTotalBytes ?? VERIFIED_UI_MAX_TOTAL_BYTES

  const violations: UiAuditViolation[] = []
  const files: Record<string, UiBundleFileEntry> = {}
  const sriMap: Record<string, string> = {}

  const paths = Object.keys(inputFiles).sort(compareUtf16)
  if (paths.length === 0) {
    violations.push({
      file: '',
      code: 'UI_BUNDLE_EMPTY',
      detail: 'UI bundle contains no files',
    })
  }
  if (paths.length > maxFiles) {
    violations.push({
      file: '',
      code: 'UI_TOO_MANY_FILES',
      detail: `UI bundle has ${paths.length} files, exceeding limit of ${maxFiles}`,
    })
  }
  if (requireIndexHtml && !Object.hasOwn(inputFiles, 'index.html')) {
    violations.push({
      file: 'index.html',
      code: 'UI_MISSING_INDEX_HTML',
      detail: 'UI bundle is missing mandatory index.html',
    })
  }

  let totalBytes = 0
  for (const path of paths) {
    if (!isSafeRelativePath(path)) {
      violations.push({
        file: path,
        code: 'UI_PATH_UNSAFE',
        detail: `unsafe relative bundle path "${path}"`,
      })
      continue
    }
    const raw = inputFiles[path]
    if (raw === undefined) continue
    const bytes = typeof raw === 'string' ? encoder.encode(raw) : raw
    totalBytes += bytes.byteLength
    if (totalBytes > maxTotalBytes) {
      violations.push({
        file: path,
        code: 'UI_TOO_LARGE',
        detail: `UI bundle total size ${totalBytes} exceeds limit of ${maxTotalBytes} bytes`,
      })
    }

    const entry = await hashAndSri(bytes)
    files[path] = entry
    sriMap[path] = entry.sri

    if (strictCsp && HTML_FILE_RE.test(path)) {
      const html = typeof raw === 'string' ? raw : decoder.decode(bytes)
      scanHtmlStrictCsp(
        path,
        html,
        { allowInlineScripts, allowedExternalOrigins },
        violations,
      )
    }
  }

  return {
    ok: violations.length === 0,
    totalBytes,
    fileCount: paths.length,
    files,
    sriMap,
    violations,
  }
}

// ---------------------------------------------------------------------------
// 2. Verified UI Build Digest & Creation (`chronolog-verified-ui-build/v1`)
// ---------------------------------------------------------------------------

/** Compute the canonical SHA-256 digest of a verified UI build's core fields (independent of evidence). */
export function computeUiBuildDigest(core: VerifiedUiBuildCore): Promise<string> {
  return sha256Hex(VERIFIED_UI_BUILD_DIGEST_DOMAIN + canonicalJson(normalizeCoreFields(core)))
}

/** Construct the canonical statement signed by ML-DSA-65 builder quorums for a verified UI build. */
export function verifiedUiQuorumStatement(params: {
  readonly uiBuildDigest: string
  readonly uiTreeRoot: string
  readonly sourceRoot: string
  readonly envRoot: string
}): {
  readonly format: typeof VERIFIED_UI_BUILD_FORMAT
  readonly uiBuildDigest: string
  readonly uiTreeRoot: string
  readonly sourceRoot: string
  readonly envRoot: string
} {
  return {
    format: VERIFIED_UI_BUILD_FORMAT,
    uiBuildDigest: params.uiBuildDigest,
    uiTreeRoot: params.uiTreeRoot,
    sourceRoot: params.sourceRoot,
    envRoot: params.envRoot,
  }
}

/**
 * Audit a UI bundle, store its file tree (`putTreeDag`) and canonical `chronolog-verified-ui-build/v1`
 * manifest (`putBlobDag`) in `cas`, optionally signing an ML-DSA-65 builder quorum certificate.
 * Throws `UI_BUILD_CSP_VIOLATION` on any static/CSP/path audit violation.
 */
export async function createVerifiedUiBuild(
  cas: ContentAddressedStore,
  options: CreateVerifiedUiBuildOptions,
): Promise<CreatedVerifiedUiBuild> {
  if (!isNonEmptyString(options.appName)) throw uiError('UI_BUILD_INVALID_FIELD', 'appName must be a non-empty string')
  if (!isNonEmptyString(options.version)) throw uiError('UI_BUILD_INVALID_FIELD', 'version must be a non-empty string')
  if (!isNonEmptyString(options.branch)) throw uiError('UI_BUILD_INVALID_FIELD', 'branch must be a non-empty string')
  if (!isNonEmptyString(options.builderPackage)) {
    throw uiError('UI_BUILD_INVALID_FIELD', 'builderPackage must be a non-empty string')
  }
  if (!Array.isArray(options.buildCommand) || !options.buildCommand.every(arg => typeof arg === 'string')) {
    throw uiError('UI_BUILD_INVALID_FIELD', 'buildCommand must be an array of strings')
  }

  const sourceRoot = assertRequiredCasRef(options.sourceRoot, 'sourceRoot')
  const envRoot = assertRequiredCasRef(options.envRoot, 'envRoot')
  const reducerRef = assertOptionalCasRef(options.reducerRef, 'reducerRef')
  const propertyVerdictRef = assertOptionalCasRef(options.propertyVerdictRef, 'propertyVerdictRef')
  const zkReceiptRef = assertOptionalCasRef(options.zkReceiptRef, 'zkReceiptRef')

  if (options.propertyVerdict !== undefined && options.propertyVerdict !== null && !isValidPropertyVerdict(options.propertyVerdict)) {
    throw uiError('UI_BUILD_INVALID_FIELD', `invalid propertyVerdict: ${String(options.propertyVerdict)}`)
  }

  const csp = options.csp ?? VERIFIED_UI_CSP_DEFAULT
  if (!isNonEmptyString(csp)) {
    throw uiError('UI_BUILD_INVALID_FIELD', 'csp must be a non-empty string')
  }

  const audit = await auditUiBundleFiles(options.files, {
    strictCsp: options.strictCsp ?? true,
    allowInlineScripts: options.allowInlineScripts,
    allowExternalScripts: options.allowExternalScripts,
  })
  if (!audit.ok) {
    const summary = audit.violations.map(v => `${v.code}(${v.file}): ${v.detail}`).join('; ')
    throw uiError('UI_BUILD_CSP_VIOLATION', summary, { violations: audit.violations })
  }

  const partition: CasPartition = options.partition ?? 'public'
  const byteFiles: Record<string, Uint8Array> = {}
  for (const path of Object.keys(audit.files).sort(compareUtf16)) {
    const raw = options.files[path]
    if (raw === undefined) continue
    byteFiles[path] = typeof raw === 'string' ? encoder.encode(raw) : raw
  }

  const tree = await putTreeDag(cas, byteFiles, partition)
  const uiTreeRoot = tree.ref

  const core: VerifiedUiBuildCore = {
    format: VERIFIED_UI_BUILD_FORMAT,
    appName: options.appName,
    version: options.version,
    branch: options.branch,
    sourceRoot,
    envRoot,
    builderPackage: options.builderPackage,
    buildCommand: [...options.buildCommand],
    uiTreeRoot,
    csp,
    files: audit.files,
    reducerRef,
    propertyVerdictRef,
    propertyVerdict: options.propertyVerdict ?? null,
    ledgerAnchor: options.ledgerAnchor ?? null,
  }

  const uiBuildDigest = await computeUiBuildDigest(core)

  let quorumCert: QuorumCertificate | null = options.quorumCert ?? null
  if (options.signers && options.signers.length > 0) {
    quorumCert = await createQuorumCertificate({
      domain: VERIFIED_UI_QUORUM_DOMAIN,
      statement: verifiedUiQuorumStatement({
        uiBuildDigest,
        uiTreeRoot,
        sourceRoot,
        envRoot,
      }),
      signers: options.signers,
    })
  }

  const manifest: VerifiedUiBuildManifest & { readonly uiBuildDigest: string } = {
    ...core,
    uiBuildDigest,
    evidence: {
      quorumCert,
      zkReceiptRef,
      teeAttestation: options.teeAttestation ?? null,
      zkSeatApproval: options.zkSeatApproval ?? null,
    },
  }

  const manifestBytes = encoder.encode(canonicalJson(manifest))
  const stored = await putBlobDag(cas, manifestBytes, partition)
  const manifestRef = casRef(stored.hash)

  return {
    manifestRef,
    uiBuildDigest,
    uiTreeRoot,
    manifest,
    sriMap: audit.sriMap,
  }
}

/**
 * Attach additional cryptographic evidence (e.g. a TEE quote or Plonky3 `zk-seat` governance proof
 * bound to `uiBuildDigest`) to an existing `VerifiedUiBuildManifest` without mutating core fields,
 * storing the updated canonical manifest in `cas`.
 */
export async function attachVerifiedUiEvidence(
  cas: ContentAddressedStore,
  manifest: VerifiedUiBuildManifest,
  evidencePatch: Partial<VerifiedUiBuildEvidence>,
  partition: CasPartition = 'public',
): Promise<{
  readonly manifestRef: string
  readonly uiBuildDigest: string
  readonly manifest: VerifiedUiBuildManifest & { readonly uiBuildDigest: string }
}> {
  const uiBuildDigest = await computeUiBuildDigest(manifest)
  if (manifest.uiBuildDigest !== undefined && manifest.uiBuildDigest !== uiBuildDigest) {
    throw uiError('UI_BUILD_DIGEST_MISMATCH', 'Existing manifest uiBuildDigest does not match core fields')
  }
  const updated: VerifiedUiBuildManifest & { readonly uiBuildDigest: string } = {
    ...manifest,
    uiBuildDigest,
    evidence: {
      quorumCert: evidencePatch.quorumCert !== undefined ? evidencePatch.quorumCert : (manifest.evidence?.quorumCert ?? null),
      zkReceiptRef: evidencePatch.zkReceiptRef !== undefined ? evidencePatch.zkReceiptRef : (manifest.evidence?.zkReceiptRef ?? null),
      teeAttestation: evidencePatch.teeAttestation !== undefined ? evidencePatch.teeAttestation : (manifest.evidence?.teeAttestation ?? null),
      zkSeatApproval: evidencePatch.zkSeatApproval !== undefined ? evidencePatch.zkSeatApproval : (manifest.evidence?.zkSeatApproval ?? null),
    },
  }
  const stored = await putBlobDag(cas, encoder.encode(canonicalJson(updated)), partition)
  return {
    manifestRef: casRef(stored.hash),
    uiBuildDigest,
    manifest: updated,
  }
}

// ---------------------------------------------------------------------------
// 3. Fail-Closed Publication Verification (`verifyUiPublication`)
// ---------------------------------------------------------------------------

function validateManifestShape(raw: unknown): { readonly ok: true, readonly manifest: VerifiedUiBuildManifest } | { readonly ok: false, readonly code: string, readonly reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'UI_MANIFEST_INVALID', reason: 'manifest must be a JSON object' }
  }
  const obj = raw as Record<string, unknown>
  if (obj.format !== VERIFIED_UI_BUILD_FORMAT) {
    return { ok: false, code: 'UI_MANIFEST_INVALID_FORMAT', reason: `unexpected manifest format: ${String(obj.format)}` }
  }
  if (!isNonEmptyString(obj.appName) || !isNonEmptyString(obj.version) || !isNonEmptyString(obj.branch)) {
    return { ok: false, code: 'UI_MANIFEST_INVALID', reason: 'appName, version, and branch must be non-empty strings' }
  }
  if (!isNonEmptyString(obj.builderPackage) || !isNonEmptyString(obj.csp)) {
    return { ok: false, code: 'UI_MANIFEST_INVALID', reason: 'builderPackage and csp must be non-empty strings' }
  }
  if (!Array.isArray(obj.buildCommand) || !obj.buildCommand.every(arg => typeof arg === 'string')) {
    return { ok: false, code: 'UI_MANIFEST_INVALID', reason: 'buildCommand must be an array of strings' }
  }
  for (const refField of ['sourceRoot', 'envRoot', 'uiTreeRoot'] as const) {
    const val = obj[refField]
    if (typeof val !== 'string' || tryParseCasRef(val) === null) {
      return { ok: false, code: 'UI_MANIFEST_INVALID_REF', reason: `${refField} must be a valid CAS ref` }
    }
  }
  for (const optRefField of ['reducerRef', 'propertyVerdictRef'] as const) {
    const val = obj[optRefField]
    if (val !== undefined && val !== null && (typeof val !== 'string' || tryParseCasRef(val) === null)) {
      return { ok: false, code: 'UI_MANIFEST_INVALID_REF', reason: `${optRefField} must be a valid CAS ref or null` }
    }
  }
  if (obj.propertyVerdict !== undefined && obj.propertyVerdict !== null && !isValidPropertyVerdict(obj.propertyVerdict)) {
    return { ok: false, code: 'UI_MANIFEST_INVALID', reason: `invalid propertyVerdict: ${JSON.stringify(obj.propertyVerdict)}` }
  }
  if (obj.uiBuildDigest !== undefined && (typeof obj.uiBuildDigest !== 'string' || !HEX_64_RE.test(obj.uiBuildDigest))) {
    return { ok: false, code: 'UI_MANIFEST_INVALID', reason: 'uiBuildDigest must be a 64-char lowercase hex SHA-256 digest' }
  }
  if (!obj.files || typeof obj.files !== 'object' || Array.isArray(obj.files)) {
    return { ok: false, code: 'UI_MANIFEST_INVALID', reason: 'manifest.files must be an object' }
  }
  for (const [path, info] of Object.entries(obj.files as Record<string, unknown>)) {
    if (!isSafeRelativePath(path)) {
      return { ok: false, code: 'UI_PATH_UNSAFE', reason: `unsafe file path in manifest: ${path}` }
    }
    if (!info || typeof info !== 'object' || Array.isArray(info)) {
      return { ok: false, code: 'UI_MANIFEST_INVALID', reason: `invalid file entry for "${path}"` }
    }
    const rec = info as Record<string, unknown>
    if (
      typeof rec.bytes !== 'number' ||
      !Number.isSafeInteger(rec.bytes) ||
      rec.bytes < 0 ||
      typeof rec.sha256 !== 'string' ||
      !HEX_64_RE.test(rec.sha256) ||
      typeof rec.sri !== 'string' ||
      !SRI_SHA256_RE.test(rec.sri)
    ) {
      return { ok: false, code: 'UI_MANIFEST_INVALID', reason: `invalid bytes/sha256/sri for "${path}"` }
    }
  }
  if (!obj.evidence || typeof obj.evidence !== 'object' || Array.isArray(obj.evidence)) {
    return { ok: false, code: 'UI_MANIFEST_INVALID', reason: 'manifest.evidence must be an object' }
  }
  const ev = obj.evidence as Record<string, unknown>
  if (ev.zkReceiptRef !== undefined && ev.zkReceiptRef !== null && (typeof ev.zkReceiptRef !== 'string' || tryParseCasRef(ev.zkReceiptRef) === null)) {
    return { ok: false, code: 'UI_MANIFEST_INVALID_REF', reason: 'evidence.zkReceiptRef must be a valid CAS ref or null' }
  }
  return { ok: true, manifest: raw as VerifiedUiBuildManifest }
}

/**
 * Verify a `chronolog-verified-ui-build/v1` publication (by CAS ref or manifest object) against a
 * mandatory-by-default trust policy:
 * 1. Manifest digest & CAS storage integrity
 * 2. Full CAS tree re-read (`decodeTreeNode` + `readBlobDag`), byte length, SHA-256, SRI, and `auditUiBundleFiles`
 * 3. Builder environment `envRoot` allowlist and optional `verifyVerifiableEnv`
 * 4. Reducer property check verdict gate (mandatory whenever `reducerRef` is set unless explicitly disabled)
 * 5. Optional double-entry ledger anchor (`verifyLedgerTransition` + state root binding)
 * 6. Cryptographic evidence verification (ML-DSA-65 quorum, TEE quote, ZK receipt, Plonky3 `zk-seat` approval)
 * 7. Achieved assurance tier enforcement (`minAssurance` defaults to `'build-quorum'`)
 */
export async function verifyUiPublication(
  cas: ContentAddressedStore,
  manifestOrRef: VerifiedUiBuildManifest | string,
  policy: VerifyUiPublicationPolicy = {},
): Promise<VerifyUiPublicationResult> {
  const partition = policy.partition ?? 'any'
  const minAssurance: UiAssuranceTier = policy.minAssurance ?? 'build-quorum'
  const strictCsp = policy.strictCsp ?? true

  let manifest: VerifiedUiBuildManifest | null = null
  let uiBuildDigest: string | null = null
  let sriMap: Readonly<Record<string, string>> = {}
  let verifiedBuilders: readonly string[] = []
  let violations: readonly UiAuditViolation[] = []

  const checks: {
    manifestIntegrity: boolean
    treeAndSri: boolean
    cspAudit: boolean
    env: boolean | null
    propertyVerdict: boolean | null
    ledgerAnchor: boolean | null
    quorum: boolean | null
    tee: boolean | null
    zkReceipt: boolean | null
    zkSeatApproval: boolean | null
  } = {
    manifestIntegrity: false,
    treeAndSri: false,
    cspAudit: false,
    env: null,
    propertyVerdict: null,
    ledgerAnchor: null,
    quorum: null,
    tee: null,
    zkReceipt: null,
    zkSeatApproval: null,
  }

  const computeAssurance = (): UiAssuranceTier => {
    if (checks.zkReceipt === true) return 'zk-proven'
    if (checks.tee === true) return 'tee-attested'
    if (checks.quorum === true) return 'build-quorum'
    return 'unverified'
  }

  const fail = (code: string, reason: string): VerifyUiPublicationResult => ({
    ok: false,
    code,
    reason,
    assurance: computeAssurance(),
    uiBuildDigest,
    uiTreeRoot: manifest?.uiTreeRoot ?? null,
    manifest,
    sriMap,
    violations,
    verifiedBuilders,
    checks: { ...checks },
  })

  if (typeof minAssurance !== 'string' || !Object.hasOwn(ASSURANCE_RANK, minAssurance)) {
    return fail('UI_POLICY_INVALID', `invalid minAssurance: ${String(minAssurance)}`)
  }

  // 1. Load & validate manifest + digest integrity
  let rawManifest: unknown = manifestOrRef
  if (typeof manifestOrRef === 'string') {
    const refHash = tryParseCasRef(manifestOrRef)
    if (refHash === null) {
      return fail('UI_MANIFEST_REF_INVALID', `invalid manifest CAS ref: ${manifestOrRef}`)
    }
    let manifestBytes: Uint8Array | null
    try {
      manifestBytes = await readBlobDag(cas, refHash, partition)
    } catch (err) {
      return fail('UI_MANIFEST_TAMPERED', `failed reading manifest from CAS: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (manifestBytes === null) {
      return fail('UI_MANIFEST_NOT_FOUND', `manifest ${manifestOrRef} not found in CAS`)
    }
    try {
      rawManifest = JSON.parse(decoder.decode(manifestBytes))
    } catch (err) {
      return fail('UI_MANIFEST_INVALID_JSON', `manifest is not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const shape = validateManifestShape(rawManifest)
  if (!shape.ok) {
    return fail(shape.code, shape.reason)
  }
  manifest = shape.manifest

  uiBuildDigest = await computeUiBuildDigest(manifest)
  if (manifest.uiBuildDigest !== undefined && manifest.uiBuildDigest !== uiBuildDigest) {
    return fail('UI_BUILD_DIGEST_MISMATCH', 'manifest uiBuildDigest does not match canonical core fields')
  }
  checks.manifestIntegrity = true

  // 2. Re-read every file from CAS under uiTreeRoot, verify bytes/SHA-256/SRI, and re-run auditUiBundleFiles
  const treeHash = parseCasRef(manifest.uiTreeRoot)
  let treeNode: Awaited<ReturnType<ContentAddressedStore['get']>>
  try {
    treeNode = await cas.get(treeHash, partition)
  } catch (err) {
    return fail('UI_TREE_TAMPERED', `failed reading UI tree node from CAS: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (treeNode === null) {
    return fail('UI_TREE_NOT_FOUND', `UI tree ${manifest.uiTreeRoot} not found in CAS`)
  }

  let decodedTree: ReturnType<typeof decodeTreeNode>
  try {
    decodedTree = decodeTreeNode(treeNode.bytes, treeNode.links)
  } catch (err) {
    return fail('UI_TREE_INVALID', `invalid UI tree node: ${err instanceof Error ? err.message : String(err)}`)
  }

  const treeEntries = decodedTree.entries
  const treePaths = Object.keys(treeEntries).sort(compareUtf16)
  const manifestPaths = Object.keys(manifest.files).sort(compareUtf16)
  if (
    treePaths.length !== manifestPaths.length ||
    treePaths.some((p, i) => manifestPaths[i] !== p)
  ) {
    return fail('UI_TREE_FILE_SET_MISMATCH', 'CAS tree file set does not match manifest.files')
  }

  const loadedFiles: Record<string, Uint8Array> = {}
  for (const path of treePaths) {
    const fileRef = treeEntries[path]
    const declared = manifest.files[path]
    if (fileRef === undefined || declared === undefined) {
      return fail('UI_TREE_FILE_SET_MISMATCH', `missing entry for "${path}"`)
    }
    const fileHash = tryParseCasRef(fileRef)
    if (fileHash === null) {
      return fail('UI_TREE_INVALID', `invalid blob ref "${fileRef}" for "${path}"`)
    }
    let bytes: Uint8Array | null
    try {
      bytes = await readBlobDag(cas, fileHash, partition)
    } catch (err) {
      return fail('UI_FILE_TAMPERED', `CAS read failed for "${path}": ${err instanceof Error ? err.message : String(err)}`)
    }
    if (bytes === null) {
      return fail('UI_FILE_MISSING', `file "${path}" (${fileRef}) missing from CAS`)
    }
    if (bytes.byteLength !== declared.bytes) {
      return fail('UI_FILE_SIZE_MISMATCH', `file "${path}" byte length ${bytes.byteLength} != manifest ${declared.bytes}`)
    }
    const actual = await hashAndSri(bytes)
    if (actual.sha256 !== declared.sha256 || actual.sri !== declared.sri) {
      return fail('UI_FILE_DIGEST_MISMATCH', `file "${path}" SHA-256/SRI does not match manifest`)
    }
    loadedFiles[path] = bytes
  }
  checks.treeAndSri = true

  const audit = await auditUiBundleFiles(loadedFiles, {
    strictCsp,
    allowInlineScripts: policy.allowInlineScripts,
    allowExternalScripts: policy.allowExternalScripts,
  })
  sriMap = audit.sriMap
  violations = audit.violations
  if (!audit.ok) {
    return fail(
      'UI_BUILD_CSP_VIOLATION',
      audit.violations.map(v => `${v.code}(${v.file}): ${v.detail}`).join('; '),
    )
  }
  if (strictCsp) {
    const cspError = validateStrictCspHeader(manifest.csp, policy.allowInlineScripts ?? false)
    if (cspError !== null) {
      violations = [{ file: '', code: 'UI_CSP_HEADER_UNSAFE', detail: cspError }]
      return fail('UI_CSP_HEADER_UNSAFE', cspError)
    }
  }
  checks.cspAudit = true

  // 3. Builder environment (`envRoot`) verification
  if (policy.allowedEnvRoots !== undefined) {
    const allowedEnvs = toStringSet(policy.allowedEnvRoots)
    if (!allowedEnvs.has(manifest.envRoot)) {
      checks.env = false
      return fail('UI_ENV_NOT_ALLOWED', `envRoot ${manifest.envRoot} is not in allowedEnvRoots`)
    }
    checks.env = true
  }
  if (policy.verifyEnv === true) {
    const envResult = await verifyVerifiableEnv(cas, manifest.envRoot, policy.expectedEnvManifest, { partition })
    if (!envResult.ok) {
      checks.env = false
      return fail('UI_ENV_VERIFICATION_FAILED', `verifyVerifiableEnv failed (${envResult.code}): ${envResult.reason ?? 'unknown'}`)
    }
    checks.env = true
  }

  // 4. Reducer property check gate
  const hasReducer = manifest.reducerRef !== undefined && manifest.reducerRef !== null
  const requirePassingPropertyCheck = policy.requirePassingPropertyCheck ?? hasReducer
  if (manifest.propertyVerdict === 'refuted') {
    checks.propertyVerdict = false
    return fail('UI_PROPERTY_VERDICT_REFUTED', 'bound reducer property check verdict is refuted')
  }
  if (manifest.propertyVerdictRef !== undefined && manifest.propertyVerdictRef !== null) {
    const verdictHash = parseCasRef(manifest.propertyVerdictRef)
    let verdictBytes: Uint8Array | null = null
    try {
      verdictBytes = await readBlobDag(cas, verdictHash, partition)
    } catch (err) {
      checks.propertyVerdict = false
      return fail('UI_PROPERTY_VERDICT_TAMPERED', `propertyVerdictRef CAS read failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (verdictBytes === null) {
      checks.propertyVerdict = false
      return fail('UI_PROPERTY_VERDICT_MISSING', `propertyVerdictRef ${manifest.propertyVerdictRef} not found in CAS`)
    }
    let parsedVerdict: unknown
    try {
      parsedVerdict = JSON.parse(decoder.decode(verdictBytes))
    } catch (err) {
      checks.propertyVerdict = false
      return fail('UI_PROPERTY_VERDICT_INVALID', `propertyVerdictRef blob is not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (
      !parsedVerdict ||
      typeof parsedVerdict !== 'object' ||
      Array.isArray(parsedVerdict) ||
      !isValidPropertyVerdict((parsedVerdict as { verdict?: unknown }).verdict)
    ) {
      checks.propertyVerdict = false
      return fail('UI_PROPERTY_VERDICT_INVALID', 'propertyVerdictRef JSON must contain a valid verdict field')
    }
    const blobVerdict = (parsedVerdict as { verdict: UiPropertyVerdict }).verdict
    if (blobVerdict === 'refuted') {
      checks.propertyVerdict = false
      return fail('UI_PROPERTY_VERDICT_REFUTED', 'propertyVerdictRef blob reports verdict "refuted"')
    }
    if (manifest.propertyVerdict !== null && manifest.propertyVerdict !== undefined && blobVerdict !== manifest.propertyVerdict) {
      checks.propertyVerdict = false
      return fail('UI_PROPERTY_VERDICT_MISMATCH', `propertyVerdictRef reports "${blobVerdict}", manifest claims "${manifest.propertyVerdict}"`)
    }
  }
  if (requirePassingPropertyCheck) {
    if (manifest.propertyVerdict !== 'passed-bounded') {
      checks.propertyVerdict = false
      return fail(
        'UI_PROPERTY_VERDICT_REQUIRED',
        `reducerRef requires propertyVerdict === "passed-bounded", got ${String(manifest.propertyVerdict ?? null)}`,
      )
    }
    checks.propertyVerdict = true
  } else if (manifest.propertyVerdict === 'passed-bounded') {
    checks.propertyVerdict = true
  }

  // 5. Ledger anchor & double-entry transition witness verification
  if (policy.expectLedgerStateRoot !== undefined) {
    if (!manifest.ledgerAnchor || manifest.ledgerAnchor.stateRoot !== policy.expectLedgerStateRoot) {
      checks.ledgerAnchor = false
      return fail(
        'UI_LEDGER_STATE_ROOT_MISMATCH',
        `expected ledger stateRoot ${policy.expectLedgerStateRoot}, got ${String(manifest.ledgerAnchor?.stateRoot ?? null)}`,
      )
    }
  }
  if (manifest.ledgerAnchor !== undefined && manifest.ledgerAnchor !== null) {
    if (!isNonEmptyString(manifest.ledgerAnchor.ledgerTopic) || !isNonEmptyString(manifest.ledgerAnchor.stateRoot)) {
      checks.ledgerAnchor = false
      return fail('UI_LEDGER_ANCHOR_INVALID', 'ledgerAnchor requires non-empty ledgerTopic and stateRoot')
    }
    if (manifest.ledgerAnchor.transitionWitness !== undefined && manifest.ledgerAnchor.transitionWitness !== null) {
      const witness = manifest.ledgerAnchor.transitionWitness
      const ledgerRes = await verifyLedgerTransition(witness, {
        expectPreStateRoot: policy.expectLedgerPreStateRoot,
        allowNegativeAccounts: policy.allowNegativeLedgerAccounts,
      })
      if (!ledgerRes.ok) {
        checks.ledgerAnchor = false
        return fail('UI_LEDGER_TRANSITION_INVALID', `ledger transition witness invalid: ${ledgerRes.reason ?? 'unknown'}`)
      }
      if (witness.postStateRoot !== manifest.ledgerAnchor.stateRoot) {
        checks.ledgerAnchor = false
        return fail(
          'UI_LEDGER_STATE_ROOT_MISMATCH',
          `transitionWitness.postStateRoot (${witness.postStateRoot}) does not match ledgerAnchor.stateRoot (${manifest.ledgerAnchor.stateRoot})`,
        )
      }
      checks.ledgerAnchor = true
    } else if (policy.expectLedgerStateRoot !== undefined) {
      checks.ledgerAnchor = true
    }
  }

  // 6. Cryptographic evidence verification
  const expectedQuorumStatement = verifiedUiQuorumStatement({
    uiBuildDigest,
    uiTreeRoot: manifest.uiTreeRoot,
    sourceRoot: manifest.sourceRoot,
    envRoot: manifest.envRoot,
  })

  // 6a. ML-DSA-65 builder quorum certificate
  const quorumCert = manifest.evidence.quorumCert ?? null
  if (quorumCert !== null) {
    if (policy.trustedBuilders !== undefined) {
      const threshold = policy.builderQuorum ?? 1
      let quorumRes: Awaited<ReturnType<typeof verifyQuorumCertificate>>
      try {
        quorumRes = await verifyQuorumCertificate(quorumCert, {
          expectedDomain: VERIFIED_UI_QUORUM_DOMAIN,
          expectedStatement: expectedQuorumStatement,
          trustedPrincipals: policy.trustedBuilders,
          threshold,
        })
      } catch (err) {
        checks.quorum = false
        return fail('UI_QUORUM_INVALID', err instanceof Error ? err.message : String(err))
      }
      verifiedBuilders = quorumRes.validSigners
      if (!quorumRes.ok) {
        checks.quorum = false
        return fail('UI_QUORUM_INVALID', `ML-DSA-65 builder quorum rejected: ${quorumRes.reason ?? 'unknown'}`)
      }
      checks.quorum = true
    } else {
      // Without trustedBuilders, still reject visibly tampered statement digests, and do NOT grant 'build-quorum'.
      const expectedDigest = await quorumStatementDigest(VERIFIED_UI_QUORUM_DOMAIN, expectedQuorumStatement)
      if (quorumCert.domain !== VERIFIED_UI_QUORUM_DOMAIN || quorumCert.statementDigest !== expectedDigest) {
        checks.quorum = false
        return fail('UI_QUORUM_INVALID', 'quorumCert domain or statementDigest does not match manifest')
      }
      checks.quorum = false
    }
  } else if (policy.builderQuorum !== undefined && policy.builderQuorum > 0) {
    checks.quorum = false
    return fail('UI_QUORUM_MISSING', `builderQuorum=${policy.builderQuorum} required, but evidence.quorumCert is absent`)
  }

  // 6b. Hardware TEE build attestation
  const teeAttestation = manifest.evidence.teeAttestation ?? null
  if (teeAttestation !== null && policy.teePolicy !== undefined) {
    const expectedBinding: Partial<TeeReportBinding> = {
      envRoot: manifest.envRoot,
      drvHash: uiBuildDigest,
      outputRoot: manifest.uiTreeRoot,
      ...policy.expectTeeBinding,
    }
    const teeRes = await verifyTeeAttestation(teeAttestation, policy.teePolicy, expectedBinding)
    if (!teeRes.ok) {
      checks.tee = false
      return fail('UI_TEE_ATTESTATION_INVALID', `TEE attestation failed (${teeRes.code}): ${teeRes.reason}`)
    }
    checks.tee = true
  }

  // 6c. ZK build/execution receipt CAS presence & trust
  const zkReceiptRef = manifest.evidence.zkReceiptRef ?? null
  if (zkReceiptRef !== null) {
    const zkHash = parseCasRef(zkReceiptRef)
    let zkBytes: Uint8Array | null
    try {
      zkBytes = await readBlobDag(cas, zkHash, partition)
    } catch (err) {
      checks.zkReceipt = false
      return fail('UI_ZK_RECEIPT_TAMPERED', `ZK receipt CAS read failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (zkBytes === null) {
      checks.zkReceipt = false
      return fail('UI_ZK_RECEIPT_MISSING', `ZK receipt ${zkReceiptRef} not found in CAS`)
    }
    if (policy.verifyZkReceipt !== undefined) {
      let ok = false
      try {
        ok = Boolean(await policy.verifyZkReceipt(zkBytes, { manifest, uiBuildDigest }))
      } catch (err) {
        checks.zkReceipt = false
        return fail('UI_ZK_RECEIPT_INVALID', `verifyZkReceipt threw: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (!ok) {
        checks.zkReceipt = false
        return fail('UI_ZK_RECEIPT_INVALID', 'custom verifyZkReceipt rejected ZK receipt')
      }
      checks.zkReceipt = true
    } else if (policy.trustedZkReceiptRefs !== undefined) {
      const trustedZk = toStringSet(policy.trustedZkReceiptRefs)
      if (!trustedZk.has(zkReceiptRef)) {
        checks.zkReceipt = false
        return fail('UI_ZK_RECEIPT_UNTRUSTED', `ZK receipt ${zkReceiptRef} is not in trustedZkReceiptRefs`)
      }
      checks.zkReceipt = true
    } else {
      // Fail-closed: raw CAS presence without a verifier or trust list does not grant 'zk-proven'.
      checks.zkReceipt = false
    }
  }

  // 6d. Plonky3 `zk-seat` anonymous governance approval bound to uiBuildDigest
  const zkSeatApproval = manifest.evidence.zkSeatApproval ?? null
  const requireZkSeat = policy.requireZkSeatApproval ?? (policy.zkSeatPolicy !== undefined)
  if (requireZkSeat || (zkSeatApproval !== null && policy.zkSeatPolicy !== undefined)) {
    if (zkSeatApproval === null) {
      checks.zkSeatApproval = false
      return fail('UI_ZK_SEAT_APPROVAL_MISSING', 'zkSeatApproval is required by policy but absent')
    }
    if (policy.zkSeatPolicy === undefined) {
      checks.zkSeatApproval = false
      return fail('UI_ZK_SEAT_POLICY_MISSING', 'requireZkSeatApproval requires policy.zkSeatPolicy')
    }
    const expectedPurpose: AnonymousExecutionPurpose = {
      ...policy.zkSeatPolicy.purpose,
      challengeNonce: policy.zkSeatPolicy.purpose.challengeNonce ?? uiBuildDigest,
    }
    const seatRes = await verifyAnonymousExecutionRight(zkSeatApproval, {
      seatsRoot: policy.zkSeatPolicy.seatsRoot,
      depth: policy.zkSeatPolicy.depth,
      mode: policy.zkSeatPolicy.mode,
      cohortsMask: policy.zkSeatPolicy.cohortsMask,
      validAtMinute: policy.zkSeatPolicy.validAtMinute,
      secretBeforeMinute: policy.zkSeatPolicy.secretBeforeMinute,
      memberSinceMaxMinute: policy.zkSeatPolicy.memberSinceMaxMinute,
      purpose: expectedPurpose,
      runtime: policy.zkSeatPolicy.runtime,
    })
    if (!seatRes.ok) {
      checks.zkSeatApproval = false
      return fail('UI_ZK_SEAT_APPROVAL_INVALID', `zk-seat governance approval invalid: ${seatRes.reason ?? 'unknown'}`)
    }
    checks.zkSeatApproval = true
  }

  // 7. Enforce minimum assurance tier
  const assurance = computeAssurance()
  if (ASSURANCE_RANK[assurance] < ASSURANCE_RANK[minAssurance]) {
    return fail(
      'UI_ASSURANCE_INSUFFICIENT',
      `achieved assurance "${assurance}" is below required minimum "${minAssurance}"`,
    )
  }

  return {
    ok: true,
    code: null,
    reason: null,
    assurance,
    uiBuildDigest,
    uiTreeRoot: manifest.uiTreeRoot,
    manifest,
    sriMap,
    violations: [],
    verifiedBuilders,
    checks: { ...checks },
  }
}
