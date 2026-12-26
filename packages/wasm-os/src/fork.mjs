//! Unlock 1 — Fork the Entire Computer (`forkComputer`).
//!
//! Forks VFS (`vfs`), SQL (`db`), Git (`source`), installed `/pkg/` tools, and live suspended
//! `chronolog/proc-tree` continuations atomically in O(1) via `app.branch({ domain, shared })`.
//! Run speculative commands, inspect the exact diff against the parent computer, then either
//! `publish()` atomically or `discard()` with zero side effects.

import { ContentAddressedStore, MemoryBytesStore, readBlobDag } from '@chronolog/peer-session/kernel'
import { readDriveRange } from './drive-read.mjs'
import { base64ToUtf8, osTopic, runOnOs } from './os-browser.mjs'
import { resolveTopicDomain } from './internal/util.mjs'
import { queryOptionalTopic } from './operation.mjs'
import { diffMachines } from './timeline.mjs'

/** @import { Session } from './shapes.mjs' */

/** @import { VfsEntry, TopicReader } from './shapes.mjs' */
/**
 * What two drives' entries are compared by.
 * @typedef {{ kind: 'dir', mode: number } | { kind: string, size: number, contentRef: string | null, version: number }} VfsInfo
 */
/** @typedef {Partial<Omit<VfsEntry, 'kind'>> & { kind?: string, contentRef?: string | null, name?: string }} ListedEntry an entry as `tree`, `readdir` or `stat` gives it */

/**
 * Reads what is stored on a branch: also the files and the output of its own runs, which stay in the
 * branch's store until it is published.
 * @param {Pick<Awaited<ReturnType<Session['branch']>>, 'exportCas'>} branch
 * @returns {Pick<Session['content'], 'get'>}
 */
const branchContent = branch => ({
  async get(target) {
    const hash = (typeof target === 'string' ? target : 'hash' in target ? target.hash : target.id).replace(/^cas:sha256-/u, '')
    let nodes
    try {
      nodes = await branch.exportCas?.([hash], { maxNodes: 65_536, maxBytes: 256 * 1024 * 1024, allowPrivate: true })
    } catch (error) {
      if (/** @type {Error} */ (error).message.startsWith('BRANCH_EXPORT_MISSING')) return null
      throw error
    }
    if (!nodes?.[0]) return null
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
    await cas.putManyVerified(nodes)
    return readBlobDag(cas, hash, nodes[0].partition)
  },
})

/** @returns {VfsInfo} */
const vfsInfo = (/** @type {ListedEntry} */ st) => st.kind === 'dir'
  ? { kind: 'dir', mode: st.mode ?? 0o755 }
  : { kind: st.kind ?? 'file', size: st.size ?? 0, contentRef: st.contentRef ?? st.pageRoot ?? st.ref ?? st.target ?? null, version: st.version ?? 0 }

/**
 * Every entry of `drive` on `target`, by path. One `tree` query reads the drive's index; a drive
 * without it is walked with `readdir` and `stat`, one query per entry.
 * @param {TopicReader} target
 * @param {string} drive
 * @returns {Promise<Map<string, VfsInfo>>}
 */
export async function snapshotVfsEntries(target, drive) {
  const tree = /** @type {{ entries?: ListedEntry[] } | null} */ (await target.query(drive, { query: 'tree', arguments: {} }).catch(() => null))
  if (Array.isArray(tree?.entries)) {
    /** @type {Map<string, VfsInfo>} */
    const out = new Map()
    for (const entry of tree.entries) {
      if (typeof entry?.path === 'string' && entry.path !== '/') out.set(entry.path, vfsInfo(entry))
    }
    return out
  }
  return walkVfsEntries(target, drive)
}

/** @param {TopicReader} target @param {string} drive */
async function walkVfsEntries(target, drive) {
  /** @type {Map<string, VfsInfo>} */
  const out = new Map()
  const walk = async (/** @type {string} */ dir) => {
    const res = /** @type {{ entries?: (string | ListedEntry)[] } | (string | ListedEntry)[] | null} */ (await target.query(drive, { query: 'readdir', arguments: { path: dir } }))
    const entries = Array.isArray(res) ? res : Array.isArray(res?.entries) ? res.entries : []
    /** @type {{ full: string, entry: string | ListedEntry }[]} */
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
    const stats = /** @type {(ListedEntry | null)[]} */ (await Promise.all(items.map(({ full, entry }) => (
      entry && typeof entry === 'object' && typeof entry.kind === 'string'
        ? entry
        : target.query(drive, { query: 'stat', arguments: { path: full } })
    ))))
    /** @type {string[]} */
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
 * Pass `at: { factId }` (a moment from `timeline.mjs`) to fork the computer as it was right after
 * that moment; it needs a session with `readViewAt` whose `branch` takes `at` (Chronolog U-TT), and refuses with
 * `TIME_TRAVEL_UNAVAILABLE` otherwise, rather than forking the present.
 *
 * @typedef {object} ForkComputerOptions
 * @property {string} [domain]
 * @property {string} [osName]
 * @property {string} [drive]
 * @property {string} [procTopic]
 * @property {boolean} [shared]
 * @property {boolean} [follow]
 * @property {NonNullable<Parameters<Session['branch']>[0]>['at'] | null} [at]
 *
 * @param {Session} app
 * @param {ForkComputerOptions} [options]
 */
export async function forkComputer(app, {
  domain: rawDomain,
  osName = 'dev',
  drive = 'vfs',
  procTopic = 'procs',
  shared = false,
  follow = true,
  at = null,
} = {}) {
  const domain = resolveTopicDomain(app, osTopic(osName), rawDomain)
  if (at !== null && typeof app.readViewAt !== 'function') {
    throw Object.assign(new Error('This version of Chronolog cannot fork the machine at an earlier moment.'), { code: 'TIME_TRAVEL_UNAVAILABLE' })
  }
  // A fork of the past never follows the present: it starts where that moment was
  const opened = await app.branch(at === null ? { domain, shared, follow } : { domain, shared, follow: false, at })
  const branch = Object.assign(opened, { content: opened.exportCas ? branchContent(opened) : app.content })
  return {
    branch,
    domain,
    osName,
    drive,
    procTopic,

    /** Run a command inside the forked computer's `os/<osName>` topic. */
    run(/** @type {Partial<import('./os-browser.mjs').RunOnOsOptions>} */ opts = {}) {
      return runOnOs(branch, { name: osName, ...opts })
    },

    /** Query any topic inside the forked computer. */
    query(/** @type {string} */ topic, /** @type {unknown} */ q = null) {
      return branch.query(topic, q)
    },

    /** Submit arbitrary multi-topic atomic updates to the forked computer. */
    submit(/** @type {Parameters<typeof branch.submit>[0]} */ opts) {
      return branch.submit(opts)
    },

    /** Read a UTF-8 file from the forked computer's VFS. */
    async readFile(/** @type {string} */ path) {
      const res = await readDriveRange(branch, (topic, input) => branch.query(topic, input), drive, { path, encoding: 'utf8' })
      if (res === null || res === undefined) return null
      if (typeof res === 'string') return res
      if (typeof res.text === 'string') return res.text
      if (typeof res.base64 === 'string') return base64ToUtf8(res.base64)
      return null
    },

    /** List all processes currently tracked in `procTopic` on this fork (or `[]` if unbound). */
    async listProcs() {
      const st = await queryOptionalTopic(branch, procTopic, { query: 'tree', arguments: {} })
      if (Array.isArray(st)) return st
      return []
    },

    /**
     * Compute a deterministic diff of VFS files and process-tree states between this fork and
     * the parent computer.
     */
    async diff() {
      const { vfs, procs } = await diffMachines(app, branch, { drive, procTopic, snapshot: snapshotVfsEntries })
      return { vfs, procs }
    },

    /** Atomically publish every speculative change on this fork back into the parent computer. */
    async publish(/** @type {Parameters<typeof branch.publish>[0]} */ opts = {}) {
      const res = await branch.publish(opts)
      if (typeof app.sync === 'function') await app.sync()
      return res
    },

    /** Discard this fork and all its speculative state cleanly. */
    discard() {
      const fork = /** @type {{ close?(): Promise<void>, discard?(): Promise<void> }} */ (branch) // an older Chronolog's branch only discards
      return typeof fork.close === 'function' ? fork.close() : /** @type {Promise<void>} */ (fork.discard?.())
    },
  }
}
