//! Unlock 1 — Fork the Entire Computer (`forkComputer`).
//!
//! Forks VFS (`vfs`), SQL (`db`), Git (`source`), installed `/pkg/` tools, and live suspended
//! `chronolog/proc-tree` continuations atomically in O(1) via `app.branch({ domain, shared })`.
//! Run speculative commands, inspect the exact diff against the parent computer, then either
//! `publish()` atomically or `discard()` with zero side effects.

import { readDriveRange } from './drive-read.mjs'
import { base64ToUtf8, runOnOs } from './os-browser.mjs'

const vfsInfo = st => st.kind === 'dir'
  ? { kind: 'dir', mode: st.mode ?? 0o755 }
  : { kind: st.kind ?? 'file', size: st.size ?? 0, contentRef: st.contentRef ?? st.pageRoot ?? st.ref ?? st.target ?? null, version: st.version ?? 0 }

/**
 * Every entry of `drive` on `target`, by path. One `tree` query reads the drive's index; a drive
 * without it is walked with `readdir` and `stat`, one query per entry.
 */
export async function snapshotVfsEntries(target, drive) {
  const tree = await target.query(drive, { query: 'tree', arguments: {} }).catch(() => null)
  if (Array.isArray(tree?.entries)) {
    const out = new Map()
    for (const entry of tree.entries) {
      if (typeof entry?.path === 'string' && entry.path !== '/') out.set(entry.path, vfsInfo(entry))
    }
    return out
  }
  return walkVfsEntries(target, drive)
}

async function walkVfsEntries(target, drive) {
  const out = new Map()
  const walk = async (dir) => {
    const res = await target.query(drive, { query: 'readdir', arguments: { path: dir } }).catch(() => null)
    const entries = Array.isArray(res?.entries) ? res.entries : Array.isArray(res) ? res : []
    const items = []
    for (const entry of entries) {
      const full = typeof entry === 'string'
        ? (entry.startsWith('/') ? entry : (dir === '/' ? `/${entry}` : `${dir}/${entry}`))
        : typeof entry?.path === 'string'
          ? entry.path
          : entry?.name
            ? (dir === '/' ? `/${entry.name}` : `${dir}/${entry.name}`)
            : null
      if (full) items.push({ full, entry })
    }
    const stats = await Promise.all(items.map(({ full, entry }) => (
      entry && typeof entry === 'object' && typeof entry.kind === 'string'
        ? entry
        : target.query(drive, { query: 'stat', arguments: { path: full } }).catch(() => null)
    )))
    const subdirs = []
    for (let i = 0; i < items.length; i++) {
      const st = stats[i]
      if (!st) continue
      const full = items[i].full
      out.set(full, vfsInfo(st))
      if (st.kind === 'dir') subdirs.push(full)
    }
    if (subdirs.length > 0) await Promise.all(subdirs.map(walk))
  }
  await walk('/')
  return out
}

/**
 * Fork the entire Chronolog computer (VFS, SQL, Git `source`, `/pkg/` tools, and suspended
 * `chronolog/proc-tree` continuations) onto an isolated branch.
 *
 * Pass `shared: true` to create a collaborative sub-log fork others can join and publish from.
 */
export async function forkComputer(app, {
  domain = 'os',
  osName = 'dev',
  drive = 'vfs',
  procTopic = 'procs',
  shared = false,
  follow = true,
} = {}) {
  const branch = await app.branch({ domain, shared, follow })
  return {
    branch,
    domain,
    osName,
    drive,
    procTopic,

    /** Run a command inside the forked computer's `os/<osName>` topic. */
    run(opts = {}) {
      return runOnOs(branch, { name: osName, drive, ...opts })
    },

    /** Query any topic inside the forked computer. */
    query(topic, q = null) {
      return branch.query(topic, q)
    },

    /** Submit arbitrary multi-topic atomic updates to the forked computer. */
    submit(opts) {
      return branch.submit(opts)
    },

    /** Read a UTF-8 file from the forked computer's VFS. */
    async readFile(path) {
      const res = await readDriveRange(app, (topic, input) => branch.query(topic, input), drive, { path, encoding: 'utf8' })
      if (res === null || res === undefined) return null
      if (typeof res === 'string') return res
      if (typeof res.text === 'string') return res.text
      if (typeof res.base64 === 'string') return base64ToUtf8(res.base64)
      return null
    },

    /** List all processes currently tracked in `procTopic` on this fork (or `[]` if unbound). */
    async listProcs() {
      const st = await branch.query(procTopic, { query: 'tree', arguments: {} }).catch(() => null)
      if (Array.isArray(st)) return st
      return []
    },

    /**
     * Compute a deterministic diff of VFS files and process-tree states between this fork and
     * the parent computer.
     */
    async diff() {
      const [parentRoot, branchRoot, parentProcs, branchProcs] = await Promise.all([
        app.query(drive, { query: 'treeRoot', arguments: {} }).catch(() => null),
        branch.query(drive, { query: 'treeRoot', arguments: {} }).catch(() => null),
        app.query(procTopic, { query: 'tree', arguments: {} }).catch(() => []),
        branch.query(procTopic, { query: 'tree', arguments: {} }).catch(() => []),
      ])
      const rootKey = v => (typeof v === 'string' ? v : typeof v?.treeRoot === 'string' ? v.treeRoot : null)
      const pRoot = rootKey(parentRoot)
      const bRoot = rootKey(branchRoot)
      const added = []
      const modified = []
      const deleted = []
      if (!pRoot || !bRoot || pRoot !== bRoot) {
        const [parentVfs, branchVfs] = await Promise.all([
          snapshotVfsEntries(app, drive),
          snapshotVfsEntries(branch, drive),
        ])
        for (const [path, info] of branchVfs) {
          const prev = parentVfs.get(path)
          if (prev === undefined) {
            added.push(path)
          } else if (prev.kind !== info.kind || prev.contentRef !== info.contentRef || prev.size !== info.size) {
            modified.push(path)
          }
        }
        for (const path of parentVfs.keys()) {
          if (!branchVfs.has(path)) deleted.push(path)
        }
        added.sort()
        modified.sort()
        deleted.sort()
      }

      const pMap = new Map((Array.isArray(parentProcs) ? parentProcs : []).map(p => [p.pid, p]))
      const bMap = new Map((Array.isArray(branchProcs) ? branchProcs : []).map(p => [p.pid, p]))
      const procsChanged = []
      for (const [pid, bp] of bMap) {
        const pp = pMap.get(pid)
        if (!pp || pp.step !== bp.step || pp.status !== bp.status || pp.checkpointRoot !== bp.checkpointRoot) {
          procsChanged.push({ pid, before: pp?.status ?? null, after: bp.status, step: bp.step })
        }
      }
      return { vfs: { added, modified, deleted }, procs: procsChanged }
    },

    /** Atomically publish every speculative change on this fork back into the parent computer. */
    async publish(opts = {}) {
      const res = await branch.publish(opts)
      if (typeof app.sync === 'function') await app.sync()
      return res
    },

    /** Discard this fork and all its speculative state cleanly. */
    discard() {
      return typeof branch.close === 'function' ? branch.close() : branch.discard?.()
    },
  }
}
