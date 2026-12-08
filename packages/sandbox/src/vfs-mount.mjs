//! Zero-VM Fast Paths over Chronolog Prolly `chronolog/vfs`:
//! 1. `mountVfsDirectory()` — bidirectional local directory mount/mirror (`tendril mount <id> ./dir`)
//!    so local IDEs, `rg`, and `git` edit files at native disk speed while syncing coherently with
//!    Chronolog Prolly VFS (and any running Linux 9P2000.L guest sees edits immediately!).
//! 2. `exportVfsGitSnapshot()` — zero-VM Git tree SHA-1 projection via `@chronolog/peer-session`.

import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, watch, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { exportVfsToGitTree } from '@chronolog/peer-session'
import { rangeBytes, toBase64 } from '../../os-runtime/src/bytes.mjs'

function toPosixPath(rel) {
  const norm = rel.split(sep).join('/').replace(/^\/+/, '')
  return norm ? `/${norm}` : '/'
}

async function listVfsRecursive(snap, vfsTopic, dir = '/', acc = []) {
  const vfsState = typeof snap.topic === 'function' ? await snap.topic(vfsTopic) : undefined
  if (vfsState === null) return acc
  const entries = (await snap.query(vfsTopic, { query: 'readdir', arguments: { path: dir } })) ?? []
  for (const e of entries) {
    acc.push(e)
    if (e.kind === 'dir') {
      await listVfsRecursive(snap, vfsTopic, e.path, acc)
    }
  }
  return acc
}

/**
 * Zero-VM Git Tree Export directly from Chronolog Prolly `chronolog/vfs` (no Linux boot needed!).
 */
export async function exportVfsGitSnapshot({ app, vfsTopic = 'vfs' }) {
  const snap = await app.readView()
  try {
    const treeRoot = await snap.query(vfsTopic, { query: 'treeRoot', arguments: {} })
    if (typeof treeRoot !== 'string') return { treeSha: null, objectCount: 0 }
    const exported = await exportVfsToGitTree(app.cas, treeRoot)
    return { treeSha: exported.treeSha, objectCount: exported.objects?.size ?? 0, treeRoot }
  } finally {
    snap.release()
  }
}

/**
 * Bidirectional Zero-VM Local Directory Mount (`tendril mount <id> ./dir`).
 * Materializes all Prolly VFS files into `mountDir`, watches local edits -> commits atomically to
 * `chronolog/vfs`, and listens to `app.onChange()` -> pulls remote/Linux 9P edits back to `mountDir`!
 */
export async function mountVfsDirectory({ app, vfsTopic = 'vfs', mountDir, watchLocal = true }) {
  mkdirSync(mountDir, { recursive: true })
  const lastWrittenHash = new Map() // vfsPath -> sha/len marker to avoid echo loops
  let syncingFromVfs = false

  const pullFromVfs = async () => {
    syncingFromVfs = true
    try {
      const snap = await app.readView()
      try {
        const entries = await listVfsRecursive(snap, vfsTopic, '/')
        const seenFiles = new Set()
        for (const e of entries) {
          const localPath = join(mountDir, e.path.replace(/^\/+/, ''))
          if (e.kind === 'dir') {
            mkdirSync(localPath, { recursive: true })
          } else if (e.kind === 'file') {
            seenFiles.add(e.path)
            const res = await snap.query(vfsTopic, {
              query: 'readRange',
              arguments: { path: e.path, offset: 0, length: Number(e.size ?? 0) },
            })
            const bytes = Buffer.from(rangeBytes(res))
            const key = `${bytes.length}:${res?.pageRoot ?? ''}`
            if (lastWrittenHash.get(e.path) !== key) {
              mkdirSync(dirname(localPath), { recursive: true })
              writeFileSync(localPath, bytes)
              lastWrittenHash.set(e.path, key)
            }
          }
        }
        return { pulledFiles: seenFiles.size }
      } finally {
        snap.release()
      }
    } finally {
      syncingFromVfs = false
    }
  }

  const pushLocalFile = async absPath => {
    if (syncingFromVfs) return
    const rel = relative(mountDir, absPath)
    if (!rel || rel.startsWith('..')) return
    const vfsPath = toPosixPath(rel)
    let st
    try {
      st = statSync(absPath)
    } catch {
      // File deleted locally -> delete in Prolly VFS
      lastWrittenHash.delete(vfsPath)
      const sub = await app.submit({
        updates: [{ topic: vfsTopic, input: { command: 'delete', arguments: { path: vfsPath } } }],
      })
      await app.sync()
      await sub.finalized()
      return
    }
    if (st.isDirectory()) {
      const sub = await app.submit({
        updates: [{ topic: vfsTopic, input: { command: 'mkdir', arguments: { path: vfsPath } } }],
      })
      await app.sync()
      await sub.finalized()
      return
    }
    if (st.isFile()) {
      const bytes = readFileSync(absPath)
      const sub = await app.submit({
        updates: [{
          topic: vfsTopic,
          input: { command: 'writeFile', arguments: { path: vfsPath, base64: toBase64(bytes) } },
        }],
      })
      await app.sync()
      await sub.finalized()
      const snap = await app.readView()
      try {
        const vst = await snap.query(vfsTopic, { query: 'stat', arguments: { path: vfsPath } })
        if (vst?.pageRoot) lastWrittenHash.set(vfsPath, `${bytes.length}:${vst.pageRoot}`)
      } finally {
        snap.release()
      }
    }
  }

  /** Push every file currently inside `mountDir` to Chronolog Prolly VFS. */
  const pushAllLocal = async () => {
    const walk = async dir => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const abs = join(dir, ent.name)
        if (ent.isDirectory()) {
          await pushLocalFile(abs)
          await walk(abs)
        } else if (ent.isFile()) {
          await pushLocalFile(abs)
        }
      }
    }
    await walk(mountDir)
  }

  const initial = await pullFromVfs()
  const stopAppChanges = app.onChange(() => { void pullFromVfs().catch(() => {}) })
  let watcher = null
  if (watchLocal) {
    try {
      watcher = watch(mountDir, { recursive: true }, (_event, filename) => {
        if (!filename) return
        void pushLocalFile(join(mountDir, String(filename))).catch(() => {})
      })
    } catch {
      // Fallback: caller may invoke `pushAllLocal()` explicitly on platforms without recursive fs.watch
    }
  }

  return {
    mountDir,
    initialPulled: initial.pulledFiles,
    pullFromVfs,
    pushLocalFile,
    pushAllLocal,
    unmount({ removeDir = false } = {}) {
      stopAppChanges?.()
      watcher?.close()
      if (removeDir) rmSync(mountDir, { recursive: true, force: true })
    },
  }
}
