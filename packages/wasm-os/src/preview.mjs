// SPDX-License-Identifier: MIT
// Browser/Worker safe. A staged intent is not permission to publish.
import { ContentAddressedStore, MemoryBytesStore, putTreeDag } from '@chronolog/peer-session/kernel'
import { readDriveFile, readDriveRange } from './drive-read.mjs'

const maxManifest = 256 * 1024
const maxTotal = 32 * 1024 * 1024
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))

function toHex(/** @type {Uint8Array} */ bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i]]
  return out
}

/** @typedef {import('./shapes.mjs').OsApp & Partial<Pick<import('./shapes.mjs').Session, 'readView'>>} PreviewApp */
/** @typedef {(topic: string, input?: unknown) => Promise<unknown>} Query */
/**
 * `.chronolog/previews/<branch>.json`, as a build in the OS writes it.
 * @typedef {object} PreviewIntent
 * @property {'chronolog-preview/v1'} format
 * @property {string} branch
 * @property {'$publications'} topic
 * @property {string} outDir
 * @property {Record<string, { bytes: number, sha256: string }>} files
 */

/** Read only the named outputs and hash the actual bytes. A query-only client
 * builds a temporary DAG. Private outputs never enter a public session CAS.
 * The preview is this device's view of its own build output: it is read from
 * one snapshot of the local fold after a sync (no service-final view needed),
 * and every file must match the manifest's digest in that snapshot. * @param {PreviewApp} app
 */
export async function readPreviewTree(app, { osName = 'dev', branch = 'preview' } = {}) {
  if (typeof branch !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(branch) || branch === 'main') {
    throw new Error('PREVIEW_BRANCH_INVALID')
  }
  if (typeof osName !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(osName)) throw new Error('OS_NAME_INVALID')
  await app.sync?.()
  const view = typeof app.readView === 'function' ? await app.readView() : null
  try {
    return await readTree(app, view
      ? (topic, input) => view.query(topic, /** @type {Parameters<typeof view.query>[1]} */ (input))
      : (topic, input) => app.query(topic, input), osName, branch)
  } finally {
    view?.release()
  }
}

/** @param {PreviewApp} app @param {Query} query @param {string} osName @param {string} branch */
async function readTree(app, query, osName, branch) {
  const session = app.session
  const os = 'os/' + osName
  const { drive } = /** @type {{ drive: string }} */ (await query(os, { query: 'environment' }))
  const blobs = new Map()
  const read = (/** @type {import('./shapes.mjs').VfsRangeRequest} */ args) => readDriveRange(app, query, drive, args, blobs)
  const manifest = await read({ path: '/.chronolog/previews/' + branch + '.json', length: maxManifest, encoding: 'utf8' })
  if (!manifest?.text || manifest.size > maxManifest) throw new Error('PREVIEW_MANIFEST_MISSING')
  const intent = /** @type {PreviewIntent | null} */ (JSON.parse(manifest.text)) // checked below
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
  /** @type {Record<string, Uint8Array>} */
  const files = Object.create(null)
  await Promise.all(entries.map(async ([path, info]) => {
    const bytes = await readDriveFile(app, query, drive, root + '/' + path, { expect: { size: info.bytes }, blobs, changed: 'PREVIEW_FILE_CHANGED' })
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', /** @type {Uint8Array<ArrayBuffer>} */ (bytes))) // never a SharedArrayBuffer view
    if (toHex(hash) !== info.sha256) throw new Error('PREVIEW_FILE_CHANGED')
    files[path] = bytes
  }))
  const isPublic = (/** @type {string} */ topic) => session?.domains?.some(d => d.domain === session.domainOfTopic?.(topic) && d.privacy?.content === 'public')
  const cas = app.cas && isPublic(os) && isPublic(drive) ? app.cas : new ContentAddressedStore({ store: new MemoryBytesStore() })
  const { ref: treeRoot } = await putTreeDag(cas, files)
  return { branch, treeRoot, files, intent }
}
