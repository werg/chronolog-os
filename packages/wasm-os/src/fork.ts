//! Unlock 1 — Fork the Entire Computer (`forkComputer`).
//!
//! Forks VFS (`vfs`), SQL (`db`), Git (`source`), installed `/pkg/` tools, and live suspended
//! `chronolog/proc-tree` continuations atomically in O(1) via `app.branch({ domain, shared })`.
//! Run speculative commands, inspect the exact diff against the parent computer, then either
//! `publish()` atomically or `discard()` with zero side effects.

import { ContentAddressedStore, MemoryBytesStore, readBlobDag } from '@chronolog/peer-session/kernel'
import { readDriveRange } from './drive-read.ts'
import { base64ToUtf8, osTopic, runOnOs } from './os-browser.ts'
import { resolveTopicDomain } from './internal/util.ts'
import { queryOptionalTopic } from './operation.ts'
import { diffMachines } from './timeline.ts'

import type { Session } from './shapes.ts'

import type { VfsEntry, TopicReader } from './shapes.ts'
/** What two drives' entries are compared by. */
export type VfsInfo = { kind: 'dir', mode: number } | { kind: string, size: number, contentRef: string | null, version: number }
/** an entry as `tree`, `readdir` or `stat` gives it */
export type ListedEntry = Partial<Omit<VfsEntry, 'kind'>> & { kind?: string, contentRef?: string | null, name?: string }

/**
 * Reads what is stored on a branch: also the files and the output of its own runs, which stay in the
 * branch's store until it is published.
 */
const branchContent = (branch: Pick<Awaited<ReturnType<Session['branch']>>, 'exportCas'>): Pick<Session['content'], 'get'> => ({
  async get(target) {
    const hash = (typeof target === 'string' ? target : 'hash' in target ? target.hash : target.id).replace(/^cas:sha256-/u, '')
    let nodes
    try {
      nodes = await branch.exportCas?.([hash], { maxNodes: 65_536, maxBytes: 256 * 1024 * 1024, allowPrivate: true })
    } catch (error) {
      if ((error as Error).message.startsWith('BRANCH_EXPORT_MISSING')) return null
      throw error
    }
    if (!nodes?.[0]) return null
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
    await cas.putManyVerified(nodes)
    return readBlobDag(cas, hash, nodes[0].partition)
  },
})

const vfsInfo = (st: ListedEntry): VfsInfo => st.kind === 'dir'
  ? { kind: 'dir', mode: st.mode ?? 0o755 }
  : { kind: st.kind ?? 'file', size: st.size ?? 0, contentRef: st.contentRef ?? st.pageRoot ?? st.ref ?? st.target ?? null, version: st.version ?? 0 }

/**
 * Every entry of `drive` on `target`, by path. One `tree` query reads the drive's index; a drive
 * without it is walked with `readdir` and `stat`, one query per entry.
 */
export async function snapshotVfsEntries(target: TopicReader, drive: string): Promise<Map<string, VfsInfo>> {
  const tree = (await target.query(drive, { query: 'tree', arguments: {} }).catch(() => null) as { entries?: ListedEntry[] } | null)
  if (Array.isArray(tree?.entries)) {
    const out: Map<string, VfsInfo> = new Map()
    for (const entry of tree.entries) {
      if (typeof entry?.path === 'string' && entry.path !== '/') out.set(entry.path, vfsInfo(entry))
    }
    return out
  }
  return walkVfsEntries(target, drive)
}

async function walkVfsEntries(target: TopicReader, drive: string) {
  const out: Map<string, VfsInfo> = new Map()
  const walk = async (dir: string) => {
    const res = (await target.query(drive, { query: 'readdir', arguments: { path: dir } }) as { entries?: (string | ListedEntry)[] } | (string | ListedEntry)[] | null)
    const entries = Array.isArray(res) ? res : Array.isArray(res?.entries) ? res.entries : []
    const items: { full: string, entry: string | ListedEntry }[] = []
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
    const stats = (await Promise.all(items.map(({ full, entry }) => (
      entry && typeof entry === 'object' && typeof entry.kind === 'string'
        ? entry
        : target.query(drive, { query: 'stat', arguments: { path: full } })
    ))) as (ListedEntry | null)[])
    const subdirs: string[] = []
    for (let i = 0; i < items.length; i++) {
      const st = stats[i]
      const item = items[i]
      if (!st || !item) continue
      const full = item.full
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
 * Pass `at: { factId }` (a moment from `timeline.ts`) to fork the computer as it was right after
 * that moment; it needs a session with `readViewAt` whose `branch` takes `at` (Chronolog U-TT), and refuses with
 * `TIME_TRAVEL_UNAVAILABLE` otherwise, rather than forking the present.
 */
export interface ForkComputerOptions {
  domain?: string
  osName?: string
  drive?: string
  procTopic?: string
  shared?: boolean
  follow?: boolean
  at?: NonNullable<Parameters<Session['branch']>[0]>['at'] | null
}
export async function forkComputer(app: Session, {
  domain: rawDomain,
  osName = 'dev',
  drive = 'vfs',
  procTopic = 'procs',
  shared = false,
  follow = true,
  at = null,
}: ForkComputerOptions = {}) {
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
    run(opts: Partial<import('./os-browser.ts').RunOnOsOptions> = {}) {
      return runOnOs(branch, { name: osName, ...opts })
    },

    /** Query any topic inside the forked computer. */
    query(topic: string, q: unknown = null) {
      return branch.query(topic, q)
    },

    /** Submit arbitrary multi-topic atomic updates to the forked computer. */
    submit(opts: Parameters<typeof branch.submit>[0]) {
      return branch.submit(opts)
    },

    /** Read a UTF-8 file from the forked computer's VFS. */
    async readFile(path: string) {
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
    async publish(opts: Parameters<typeof branch.publish>[0] = {}) {
      const res = await branch.publish(opts)
      if (typeof app.sync === 'function') await app.sync()
      return res
    },

    /** Discard this fork and all its speculative state cleanly. */
    discard() {
      const fork = (branch as { close?(): Promise<void>, discard?(): Promise<void> }) // an older Chronolog's branch only discards
      return typeof fork.close === 'function' ? fork.close() : (fork.discard?.() as Promise<void>)
    },
  }
}
