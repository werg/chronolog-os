// SPDX-License-Identifier: MIT
// Browser/Worker safe. A staged intent is not permission to publish.
import { ContentAddressedStore, MemoryBytesStore, putTreeDag } from '@chronolog/peer-session/kernel'
import { readDriveFile, readDriveRange } from './drive-read.ts'
import {
  auditUiBundleFiles,
  verifyUiPublication,
  type AuditUiBundleResult,
  type VerifiedUiBuildManifest,
  type VerifyUiPublicationPolicy,
  type VerifyUiPublicationResult,
} from './verifiable-ui.ts'

const maxManifest = 256 * 1024
const maxVerifiedManifest = 4 * 1024 * 1024
const maxTotal = 32 * 1024 * 1024
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))
const textDecoder = new TextDecoder()

function toHex(bytes: Uint8Array) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i]!]!
  return out
}

export type PreviewApp = import('./shapes.ts').OsApp & Partial<Pick<import('./shapes.ts').Session, 'readView'>>
export type Query = (topic: string, input?: unknown) => Promise<unknown>
/** `.chronolog/previews/<branch>.json`, as a build in the OS writes it. */
export interface PreviewIntent {
  format: 'chronolog-preview/v1'
  branch: string
  topic: '$publications'
  outDir: string
  files: Record<string, { bytes: number, sha256: string }>
}

export interface ReadPreviewTreeOptions {
  readonly osName?: string
  readonly branch?: string
  /** Enforce strict CSP static HTML verification. Defaults to `false` in legacy `readPreviewTree`. */
  readonly strictCsp?: boolean
  readonly allowInlineScripts?: boolean
  readonly allowExternalScripts?: readonly string[]
}

export interface ReadVerifiedPreviewOptions {
  readonly osName?: string
  readonly branch?: string
  /** Enforce strict CSP static HTML verification. Defaults to `true` in `readVerifiedPreviewTree`. */
  readonly strictCsp?: boolean
  readonly allowInlineScripts?: boolean
  readonly allowExternalScripts?: readonly string[]
  /** Reject if `.chronolog/previews/<branch>.verified.json` is missing. Defaults to `options.policy !== undefined`. */
  readonly requireVerifiedManifest?: boolean
  /** Policy forwarded to `verifyUiPublication` when a verified manifest is present. */
  readonly policy?: VerifyUiPublicationPolicy
  /** Optional explicit `VerifiedUiBuildManifest` or CAS ref overriding drive lookup. */
  readonly manifest?: VerifiedUiBuildManifest | string
  /** Optional CAS store used to verify referenced environments/proofs when verifying a manifest. */
  readonly cas?: ContentAddressedStore
}

export interface VerifiedPreviewTree {
  readonly branch: string
  readonly treeRoot: string
  readonly files: Record<string, Uint8Array>
  readonly intent: PreviewIntent
  readonly audit: AuditUiBundleResult
  readonly sriMap: Readonly<Record<string, string>>
  readonly verifiedManifest: VerifiedUiBuildManifest | null
  readonly publicationVerdict: VerifyUiPublicationResult | null
}

function assertValidPreviewParams(osName: string, branch: string): void {
  if (typeof branch !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(branch) || branch === 'main') {
    throw new Error('PREVIEW_BRANCH_INVALID')
  }
  if (typeof osName !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(osName)) throw new Error('OS_NAME_INVALID')
}

/**
 * Read only the named outputs and hash the actual bytes. A query-only client
 * builds a temporary DAG. Private outputs never enter a public session CAS.
 * The preview is this device's view of its own build output: it is read from
 * one snapshot of the local fold after a sync (no service-final view needed),
 * and every file must match the manifest's digest in that snapshot. *
 */
export async function readPreviewTree(
  app: PreviewApp,
  { osName = 'dev', branch = 'preview', strictCsp = false, allowInlineScripts = false, allowExternalScripts }: ReadPreviewTreeOptions = {},
) {
  assertValidPreviewParams(osName, branch)
  await app.sync?.()
  const view = typeof app.readView === 'function' ? await app.readView() : null
  try {
    const result = await readTree(app, view
      ? (topic, input) => view.query(topic, (input as Parameters<typeof view.query>[1]))
      : (topic, input) => app.query(topic, input), osName, branch)
    if (strictCsp) {
      const audit = await auditUiBundleFiles(result.files, {
        strictCsp: true,
        allowInlineScripts,
        allowExternalScripts,
      })
      if (!audit.ok) {
        const detail = audit.violations.map(v => `${v.code}(${v.file}): ${v.detail}`).join('; ')
        const err = new Error(`UI_BUILD_CSP_VIOLATION: ${detail}`) as Error & { code?: string, violations?: typeof audit.violations }
        err.code = 'UI_BUILD_CSP_VIOLATION'
        err.violations = audit.violations
        throw err
      }
    }
    return { branch: result.branch, treeRoot: result.treeRoot, files: result.files, intent: result.intent }
  } finally {
    view?.release()
  }
}

/**
 * Read a staged preview tree, enforce strict SRI + CSP static asset verification via
 * `auditUiBundleFiles` (`strictCsp` defaults to `true`), check for an optional
 * `.chronolog/previews/<branch>.verified.json` `VerifiedUiBuildManifest`, and enforce
 * `verifyUiPublication` against the same snapshot's CAS tree.
 */
export async function readVerifiedPreviewTree(
  app: PreviewApp,
  options: ReadVerifiedPreviewOptions = {},
): Promise<VerifiedPreviewTree> {
  const osName = options.osName ?? 'dev'
  const branch = options.branch ?? 'preview'
  const strictCsp = options.strictCsp ?? true
  assertValidPreviewParams(osName, branch)

  await app.sync?.()
  const view = typeof app.readView === 'function' ? await app.readView() : null
  try {
    const query: Query = view
      ? (topic, input) => view.query(topic, (input as Parameters<typeof view.query>[1]))
      : (topic, input) => app.query(topic, input)
    const { treeRoot, files, intent, cas, drive, blobs } = await readTree(app, query, osName, branch, options.cas)

    const audit = await auditUiBundleFiles(files, {
      strictCsp,
      allowInlineScripts: options.allowInlineScripts,
      allowExternalScripts: options.allowExternalScripts,
    })
    if (!audit.ok) {
      const detail = audit.violations.map(v => `${v.code}(${v.file}): ${v.detail}`).join('; ')
      const err = new Error(`UI_BUILD_CSP_VIOLATION: ${detail}`) as Error & { code?: string, violations?: typeof audit.violations }
      err.code = 'UI_BUILD_CSP_VIOLATION'
      err.violations = audit.violations
      throw err
    }

    let manifestOrRef: VerifiedUiBuildManifest | string | null = options.manifest ?? null
    if (manifestOrRef === null) {
      const verifiedPath = '/.chronolog/previews/' + branch + '.verified.json'
      const verifiedStat = (await query(drive, { query: 'stat', arguments: { path: verifiedPath } })) as import('./shapes.ts').VfsEntry | null
      if (verifiedStat?.kind === 'file') {
        const verifiedSize = verifiedStat.size
        if (typeof verifiedSize !== 'number' || !Number.isSafeInteger(verifiedSize) || verifiedSize < 0 || verifiedSize > maxVerifiedManifest) {
          throw new Error('PREVIEW_VERIFIED_MANIFEST_TOO_LARGE')
        }
        const verifiedBytes = await readDriveFile(app, query, drive, verifiedPath, {
          expect: { ...verifiedStat, size: verifiedSize },
          blobs,
          changed: 'PREVIEW_VERIFIED_MANIFEST_CHANGED',
        })
        if (verifiedBytes.byteLength > maxVerifiedManifest) {
          throw new Error('PREVIEW_VERIFIED_MANIFEST_TOO_LARGE')
        }
        try {
          manifestOrRef = JSON.parse(textDecoder.decode(verifiedBytes)) as VerifiedUiBuildManifest
        } catch {
          throw new Error('PREVIEW_VERIFIED_MANIFEST_INVALID')
        }
      }
    }

    const requireVerifiedManifest = options.requireVerifiedManifest ?? (options.policy !== undefined)
    if (manifestOrRef === null) {
      if (requireVerifiedManifest) {
        throw new Error('PREVIEW_VERIFIED_MANIFEST_MISSING')
      }
      return {
        branch,
        treeRoot,
        files,
        intent,
        audit,
        sriMap: audit.sriMap,
        verifiedManifest: null,
        publicationVerdict: null,
      }
    }

    const effectivePolicy: VerifyUiPublicationPolicy = {
      ...options.policy,
      strictCsp: options.policy?.strictCsp ?? strictCsp,
      allowInlineScripts: options.policy?.allowInlineScripts ?? options.allowInlineScripts,
      allowExternalScripts: options.policy?.allowExternalScripts ?? options.allowExternalScripts,
    }
    const publicationVerdict = await verifyUiPublication(cas, manifestOrRef, effectivePolicy)
    if (!publicationVerdict.ok) {
      const err = new Error(
        `PREVIEW_VERIFICATION_FAILED: ${publicationVerdict.code ?? 'UNKNOWN'}: ${publicationVerdict.reason ?? 'verification failed'}`,
      ) as Error & { code?: string, verdict?: VerifyUiPublicationResult }
      err.code = publicationVerdict.code ?? 'PREVIEW_VERIFICATION_FAILED'
      err.verdict = publicationVerdict
      throw err
    }
    if (publicationVerdict.uiTreeRoot !== treeRoot) {
      throw new Error('PREVIEW_TREE_ROOT_MISMATCH')
    }

    return {
      branch,
      treeRoot,
      files,
      intent,
      audit,
      sriMap: publicationVerdict.sriMap,
      verifiedManifest: publicationVerdict.manifest,
      publicationVerdict,
    }
  } finally {
    view?.release()
  }
}

async function readTree(app: PreviewApp, query: Query, osName: string, branch: string, explicitCas?: ContentAddressedStore) {
  const session = app.session
  const os = 'os/' + osName
  const { drive } = (await query(os, { query: 'environment' }) as { drive: string })
  const blobs = new Map<import('./shapes.ts').CasRef, Uint8Array>()
  const read = (args: import('./shapes.ts').VfsRangeRequest) => readDriveRange(app, query, drive, args, blobs)
  const manifest = await read({ path: '/.chronolog/previews/' + branch + '.json', length: maxManifest, encoding: 'utf8' })
  if (!manifest?.text || manifest.size > maxManifest) throw new Error('PREVIEW_MANIFEST_MISSING')
  const intent = (JSON.parse(manifest.text) as PreviewIntent | null) // checked below
  const root = '/.chronolog/preview-output/' + branch
  if (intent?.format !== 'chronolog-preview/v1' || intent.branch !== branch || intent.topic !== '$publications' ||
      intent.outDir !== root || !intent.files || !Object.hasOwn(intent.files, 'index.html') ||
      Object.keys(intent.files).length > 1024) throw new Error('PREVIEW_MANIFEST_INVALID')
  const entries = Object.entries(intent.files)
  let total = 0
  for (const [path, info] of entries) {
    if (path.length > 512 || /[\\%?#\u0000-\u001f\u007f]/u.test(path) ||
        path.split('/').some(part => !part || part.startsWith('.') || Object.hasOwn(Object.prototype, part)) ||
        !Number.isSafeInteger(info?.bytes) || info.bytes < 0 || (total += info.bytes) > maxTotal ||
        typeof info.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(info.sha256)) throw new Error('PREVIEW_FILE_INVALID')
  }
  const files: Record<string, Uint8Array> = Object.create(null)
  await Promise.all(entries.map(async ([path, info]) => {
    const bytes = await readDriveFile(app, query, drive, root + '/' + path, { expect: { size: info.bytes }, blobs, changed: 'PREVIEW_FILE_CHANGED' })
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', (bytes as Uint8Array<ArrayBuffer>))) // never a SharedArrayBuffer view
    if (toHex(hash) !== info.sha256) throw new Error('PREVIEW_FILE_CHANGED')
    files[path] = bytes
  }))
  const isPublic = (topic: string) => Boolean(session?.domains?.some(d => d.domain === session.domainOfTopic?.(topic) && d.privacy?.content === 'public'))
  const cas = isPublic(os) && isPublic(drive)
    ? (explicitCas ?? app.cas ?? new ContentAddressedStore({ store: new MemoryBytesStore() }))
    : new ContentAddressedStore({ store: new MemoryBytesStore() })
  const { ref: treeRoot } = await putTreeDag(cas, files)
  return { branch, treeRoot, files, intent, cas, drive, blobs }
}
