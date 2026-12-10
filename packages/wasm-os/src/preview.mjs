// SPDX-License-Identifier: MIT
// Browser/Worker safe. A staged intent is not permission to publish.
import { ContentAddressedStore, MemoryBytesStore, putTreeDag } from '@chronolog/peer-session/kernel'

const maxManifest = 256 * 1024
const maxTotal = 32 * 1024 * 1024

/** Read only the named outputs and hash the actual bytes. A query-only client
 * builds a temporary DAG. Private outputs never enter a public session CAS. */
export async function readPreviewTree(app, { osName = 'dev', branch = 'preview' } = {}) {
  if (typeof branch !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(branch) || branch === 'main') {
    throw new Error('PREVIEW_BRANCH_INVALID')
  }
  if (typeof osName !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(osName)) throw new Error('OS_NAME_INVALID')
  await app.sync?.()
  const session = app.session
  const query = async (topic, input) => {
    if (!session?.queryFinal) return app.query(topic, input)
    const result = await session.queryFinal(session.domainOfTopic(topic), topic, input)
    if (result.kind !== 'final') throw new Error('PREVIEW_NOT_SETTLED')
    return result.value
  }
  const os = 'os/' + osName
  const { drive } = await query(os, { query: 'environment' })
  const read = args => query(drive, { query: 'readRange', arguments: args })
  const manifest = await read({ path: '/.chronolog/previews/' + branch + '.json', length: maxManifest, encoding: 'utf8' })
  if (!manifest?.text || manifest.size > maxManifest) throw new Error('PREVIEW_MANIFEST_MISSING')
  const intent = JSON.parse(manifest.text)
  const root = '/.chronolog/preview-output/' + branch
  if (intent?.format !== 'chronolog-preview/v1' || intent.branch !== branch || intent.topic !== '$publications' ||
      intent.outDir !== root || !intent.files || !Object.hasOwn(intent.files, 'index.html') ||
      Object.keys(intent.files).length > 1024) throw new Error('PREVIEW_MANIFEST_INVALID')
  const files = Object.create(null)
  let total = 0
  for (const [path, info] of Object.entries(intent.files)) {
    if (path.length > 512 || /[\\%?#\u0000-\u001f\u007f]/u.test(path) ||
        path.split('/').some(part => !part || part.startsWith('.') || Object.hasOwn(Object.prototype, part)) ||
        !Number.isSafeInteger(info?.bytes) || info.bytes < 0 || (total += info.bytes) > maxTotal ||
        typeof info.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(info.sha256)) throw new Error('PREVIEW_FILE_INVALID')
    const bytes = new Uint8Array(info.bytes)
    let offset = 0
    do {
      const length = Math.min(65536, bytes.length - offset)
      const chunk = await read({ path: root + '/' + path, offset, length })
      if (chunk?.size !== bytes.length || typeof chunk.base64 !== 'string') throw new Error('PREVIEW_FILE_CHANGED')
      const raw = atob(chunk.base64)
      if (raw.length !== length) throw new Error('PREVIEW_FILE_CHANGED')
      for (let j = 0; j < length; j++) bytes[offset++] = raw.charCodeAt(j)
    } while (offset < bytes.length)
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    if (Array.from(hash, n => n.toString(16).padStart(2, '0')).join('') !== info.sha256) throw new Error('PREVIEW_FILE_CHANGED')
    files[path] = bytes
  }
  const isPublic = topic => session?.domains?.some(d => d.domain === session.domainOfTopic(topic) && d.label === 'public')
  const cas = app.cas && isPublic(os) && isPublic(drive) ? app.cas : new ContentAddressedStore({ store: new MemoryBytesStore() })
  const { ref: treeRoot } = await putTreeDag(cas, files)
  return { branch, treeRoot, files, intent }
}
