// SPDX-License-Identifier: MIT
// Browser/Worker safe. A staged intent is not permission to publish.
import { ContentAddressedStore, MemoryBytesStore, putTreeDag } from '@chronolog/peer-session/kernel'
import { base64ToBytes } from './os-browser.mjs'
import { readDriveRange } from './drive-read.mjs'

const maxManifest = 256 * 1024
const maxTotal = 32 * 1024 * 1024
const CHUNK_BYTES = 65536
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))

function toHex(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i]]
  return out
}

/** Read only the named outputs and hash the actual bytes. A query-only client
 * builds a temporary DAG. Private outputs never enter a public session CAS.
 * The preview is this device's view of its own build output: it is read from
 * one snapshot of the local fold after a sync (no service-final view needed),
 * and every file must match the manifest's digest in that snapshot. */
export async function readPreviewTree(app, { osName = 'dev', branch = 'preview' } = {}) {
  if (typeof branch !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(branch) || branch === 'main') {
    throw new Error('PREVIEW_BRANCH_INVALID')
  }
  if (typeof osName !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(osName)) throw new Error('OS_NAME_INVALID')
  await app.sync?.()
  const view = typeof app.readView === 'function' ? await app.readView() : null
  try {
    return await readTree(app, view ? (topic, input) => view.query(topic, input) : (topic, input) => app.query(topic, input), osName, branch)
  } finally {
    view?.release()
  }
}

async function readTree(app, query, osName, branch) {
  const session = app.session
  const os = 'os/' + osName
  const { drive } = await query(os, { query: 'environment' })
  const blobs = new Map()
  const read = args => readDriveRange(app, query, drive, args, blobs)
  const manifest = await read({ path: '/.chronolog/previews/' + branch + '.json', length: maxManifest, encoding: 'utf8' })
  if (!manifest?.text || manifest.size > maxManifest) throw new Error('PREVIEW_MANIFEST_MISSING')
  const intent = JSON.parse(manifest.text)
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
  const files = Object.create(null)
  await Promise.all(entries.map(async ([path, info]) => {
    const bytes = new Uint8Array(info.bytes)
    if (bytes.length <= CHUNK_BYTES) {
      const chunk = await read({ path: root + '/' + path, offset: 0, length: bytes.length })
      if (chunk?.size !== bytes.length || typeof chunk.base64 !== 'string') throw new Error('PREVIEW_FILE_CHANGED')
      const decoded = base64ToBytes(chunk.base64)
      if (decoded.length !== bytes.length) throw new Error('PREVIEW_FILE_CHANGED')
      bytes.set(decoded, 0)
    } else {
      const offsets = []
      for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) offsets.push(offset)
      await Promise.all(offsets.map(async offset => {
        const length = Math.min(CHUNK_BYTES, bytes.length - offset)
        const chunk = await read({ path: root + '/' + path, offset, length })
        if (chunk?.size !== bytes.length || typeof chunk.base64 !== 'string') throw new Error('PREVIEW_FILE_CHANGED')
        const decoded = base64ToBytes(chunk.base64)
        if (decoded.length !== length) throw new Error('PREVIEW_FILE_CHANGED')
        bytes.set(decoded, offset)
      }))
    }
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    if (toHex(hash) !== info.sha256) throw new Error('PREVIEW_FILE_CHANGED')
    files[path] = bytes
  }))
  const isPublic = topic => session?.domains?.some(d => d.domain === session.domainOfTopic(topic) && d.label === 'public')
  const cas = app.cas && isPublic(os) && isPublic(drive) ? app.cas : new ContentAddressedStore({ store: new MemoryBytesStore() })
  const { ref: treeRoot } = await putTreeDag(cas, files)
  return { branch, treeRoot, files, intent }
}
