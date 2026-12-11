//! The drive as a machine command sees it: the `vfs` topic at the state the command started from,
//! read and written through the topic's own component (`chronolog/vfs`), in the same sandbox.
//!
//! A claim describes inputs from the ORIGINAL drive, even when it reads after its own writes.
//! Mutations record the entries/subtrees they depend on; later reads record the original entry or
//! listing, never an intermediate value a validating replica has not produced. A metadata change
//! to a directory does not hide reads of its children. The inode allocator is an input only when
//! the guest observes an inode this run allocated. Unrelated paths remain independent.

import { utf8Encode } from './bytes.mjs'

export const DRIVE_READS_FORMAT = 'chronolog-machine-drive-reads/v2'

/** What the guest can observe of an entry through 9P. Invisible metadata is not a read input. */
function observable(entry) {
  return JSON.stringify([entry.kind ?? null, entry.ino ?? null, entry.version ?? null, entry.mode ?? null, entry.size ?? null, entry.pageRoot ?? null, entry.target ?? null, Math.floor(Number(entry.updatedAtMs ?? 0) / 1000)])
}

function listingKey(entries) {
  const names = entries.map(e => [e.path.slice(e.path.lastIndexOf('/') + 1), e.kind, e.ino, e.version]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return JSON.stringify(names)
}

// The pinned VFS accepts repeated separators and relative paths, but no dot segments.
function normalizedPath(raw) {
  if (typeof raw !== 'string') return null
  const parts = raw.split('/').filter(Boolean)
  if (parts.some(p => p === '.' || p === '..' || p.length > 255)) return null
  return '/' + parts.join('/')
}
const parentPath = path => path === '/' ? null : path.slice(0, path.lastIndexOf('/')) || '/'
const inodeCounter = state => Number.isSafeInteger(state?.nextIno) && state.nextIno > 1 ? state.nextIno : 2
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)
const entryDigest = (entry, digest, project) => entry === null || entry === undefined ? null : digest(project(entry))
const PATH_WRITES = new Set(['mkdir', 'writeFile', 'writeRange', 'append', 'truncate', 'symlink', 'chmod'])

export class Drive {
  /**
   * `vfs`: the `chronolog/vfs` component (`query(state, req)`, `reduce(state, tx, ctx)`); `digest`:
   * a string -> hex digest function (sha256). `author`, `timeMs`, `opId`: what the command's own
   * writes record as their author, time and operation while it runs.
   */
  constructor({ vfs, state, digest, author, timeMs, opId }) {
    this.vfs = vfs
    this.state = state
    this.initialState = state ?? null
    this.digest = digest
    this.author = author
    this.timeMs = timeMs
    this.opId = opId
    this.commands = []
    this.reads = Object.create(null) // path -> original observable entry digest | null
    this.listings = Object.create(null) // path -> original directory listing digest
    this.writes = Object.create(null) // path -> original complete mutation input digest | null
    this.nextIno = null // original allocator, only if an allocated inode was observed
    this.context = null // fail closed for VFS extensions whose footprint is not known here
    this.statCache = new Map()
  }

  #query(req, state = this.state) {
    return this.vfs.query(state, req)
  }

  #recordEntry(path, target, project, knownInitial) {
    if (has(target, path)) return knownInitial
    const entry = knownInitial !== undefined ? knownInitial : this.#query({ query: 'stat', path }, this.initialState)
    target[path] = entryDigest(entry, this.digest, project)
    return entry
  }

  #observeInode(entry) {
    // VFS inodes are monotonically allocated. An unrelated create may change the next inode even
    // though none of the files this command read changed. Bind that counter only if it became
    // visible after a flush (the 9P overlay's synthetic inodes never come through this method).
    const ino = Number(entry?.ino)
    if (Number.isSafeInteger(ino) && ino >= inodeCounter(this.initialState) && ino < inodeCounter(this.state)) {
      this.nextIno = inodeCounter(this.initialState)
    }
  }

  /** The current entry at `path` (null when absent), with its original input recorded. */
  stat(path) {
    if (this.statCache.has(path)) return this.statCache.get(path)
    const entry = this.#query({ query: 'stat', path }) ?? null
    const key = normalizedPath(path)
    if (key !== null) {
      this.#recordEntry(key, this.reads, observable, this.state === this.initialState && key === path ? entry : undefined)
    }
    this.#observeInode(entry)
    this.statCache.set(path, entry)
    return entry
  }

  /** The current children, checked against the ORIGINAL listing when validating a claim. */
  readdir(path) {
    const entries = this.#query({ query: 'readdir', path }) ?? []
    const key = normalizedPath(path ?? '/')
    if (key !== null && !has(this.listings, key)) {
      const initialEntries = this.state === this.initialState && key === path
        ? entries
        : (this.#query({ query: 'readdir', path: key }, this.initialState) ?? [])
      this.listings[key] = this.digest(listingKey(initialEntries))
    }
    for (const entry of entries) this.#observeInode(entry)
    return entries
  }

  /** `length` bytes of the current file at `path` from `offset` (base64 crosses the component). */
  read(path, offset, length) {
    this.stat(path) // the entry names the content (pageRoot): its digest covers what is read
    const res = this.#query({ query: 'readRange', path, offset, length })
    return res && typeof res.base64 === 'string' ? res.base64 : ''
  }

  #recordWrite(path) {
    if (path === null) return
    // VFS writes can depend on metadata 9P does not expose (concurrency, page size, opId guards).
    // Retaining the whole entry's digest keeps those dependencies without invalidating pure reads
    // for invisible metadata changes. Ancestors cover implicit parent creation and its failures.
    for (let p = path; p !== null; p = parentPath(p)) {
      if (has(this.writes, p)) break
      this.#recordEntry(p, this.writes, JSON.stringify)
    }
  }

  #recordSubtree(path) {
    if (path === null) return
    const st = has(this.writes, path)
      ? this.#query({ query: 'stat', path }, this.initialState)
      : this.#recordEntry(path, this.writes, JSON.stringify)
    for (let p = parentPath(path); p !== null; p = parentPath(p)) {
      if (has(this.writes, p)) break
      this.#recordEntry(p, this.writes, JSON.stringify)
    }
    if (st === null || st === undefined || st.kind !== 'dir') return
    const entries = this.#query({ query: 'readdir', path }, this.initialState) ?? []
    if (!has(this.listings, path)) this.listings[path] = this.digest(listingKey(entries))
    for (const child of entries) this.#recordSubtree(child.path)
  }

  /** Apply one vfs command; return null on success, otherwise its rejection code. */
  apply(cmd) {
    const args = cmd.arguments ?? {}
    if (cmd.command === 'move') {
      this.#recordSubtree(normalizedPath(args.from))
      // Destination emptiness affects whether the move succeeds, even when its own metadata is
      // unchanged. Checking the destination entry alone misses a concurrent child creation.
      this.#recordSubtree(normalizedPath(args.to))
    } else if (cmd.command === 'delete') this.#recordSubtree(normalizedPath(args.path))
    else if (PATH_WRITES.has(cmd.command)) this.#recordWrite(normalizedPath(args.path))
    else this.context = this.digest(JSON.stringify(this.initialState ?? null))
    if (args.basedOnReads && typeof args.basedOnReads === 'object') {
      for (const path of Object.keys(args.basedOnReads)) this.#recordWrite(normalizedPath(path))
    }
    const tx = {
      author: this.author,
      authorTimestampMs: this.timeMs,
      opId: this.opId,
      payload: { ...args, action: cmd.command },
    }
    const ctx = { config: { allowPublicWrite: true }, can: () => true }
    const out = this.vfs.reduce(this.state, tx, ctx)
    if (!out || out.ok !== true) return (out && out.code) || 'vfs:rejected'
    this.state = out.state
    this.statCache.clear()
    this.commands.push(cmd)
    return null
  }

  /** The original inputs sufficient to reproduce every observation and mutation outcome. */
  readSet() {
    return { format: DRIVE_READS_FORMAT, entries: { ...this.reads }, listings: { ...this.listings },
      writes: { ...this.writes }, nextIno: this.nextIno, context: this.context }
  }
}

const isMap = v => !!v && typeof v === 'object' && !Array.isArray(v)
const isDigest = v => typeof v === 'string' && /^[0-9a-f]{64}$/u.test(v)

/** Check the original inputs without replaying writes or mutating CAS in a read-only query. */
export function readsHold(vfs, state, reads, digest) {
  if (!isMap(reads) || reads.format !== DRIVE_READS_FORMAT || !isMap(reads.entries) || !isMap(reads.listings) || !isMap(reads.writes)) return false
  if (reads.context !== null && (!isDigest(reads.context) || digest(JSON.stringify(state ?? null)) !== reads.context)) return false
  if (reads.nextIno !== null && (!Number.isSafeInteger(reads.nextIno) || reads.nextIno <= 1 || inodeCounter(state) !== reads.nextIno)) return false
  for (const [entries, project] of [[reads.entries, observable], [reads.writes, JSON.stringify]]) {
    for (const path of Object.keys(entries)) {
      if (entries[path] !== null && !isDigest(entries[path])) return false
      if (entryDigest(vfs.query(state, { query: 'stat', path }), digest, project) !== entries[path]) return false
    }
  }
  for (const path of Object.keys(reads.listings)) {
    if (!isDigest(reads.listings[path]) || digest(listingKey(vfs.query(state, { query: 'readdir', path }) ?? [])) !== reads.listings[path]) return false
  }
  return true
}

/** A digest function over strings for code outside the sandbox (tests); the sandbox uses `chronolog:crypto`. */
export function textDigest(sha256Hex) {
  return s => sha256Hex(utf8Encode(s))
}
