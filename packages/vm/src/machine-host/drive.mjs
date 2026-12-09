//! The drive as a machine command sees it: the `vfs` topic at the state the command started from,
//! read and written through the topic's own component (`chronolog/vfs`), in the same sandbox.
//!
//! Every read the command makes of the drive as it found it is recorded (the read set): for each
//! path, a digest of the entry the guest could observe (null for a path it found missing), and for
//! each directory it listed, a digest of the listing. A command's run is a function of its machine,
//! its command and these values (the guest sees the drive only through this layer), so a result
//! stays valid against any drive state that agrees on them. Reads of what the command itself wrote
//! are not inputs and are not recorded; a write whose outcome depends on the drive as found (a
//! rename or delete of a directory, a chmod) records what it depends on when it is applied.

import { utf8Encode } from './bytes.mjs'

/**
 * What the guest can observe of an entry through 9P (kind, identity, version, mode, size, content,
 * link target, mtime): the digest covers only these, so a change no guest could see (who wrote it,
 * by which operation) leaves a result valid.
 */
function observable(entry) {
  return JSON.stringify([entry.kind ?? null, entry.ino ?? null, entry.version ?? null, entry.mode ?? null, entry.size ?? null, entry.pageRoot ?? null, entry.target ?? null, Math.floor(Number(entry.updatedAtMs ?? 0) / 1000)])
}

function listingKey(entries) {
  const names = entries.map(e => [e.path.slice(e.path.lastIndexOf('/') + 1), e.kind, e.ino, e.version]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return JSON.stringify(names)
}

/** `/a/b` and everything below it. */
function within(path, prefix) {
  return path === prefix || (prefix === '/' ? true : path.startsWith(prefix + '/'))
}

export class Drive {
  /**
   * `vfs`: the `chronolog/vfs` component (`query(state, req)`, `reduce(state, tx, ctx)`); `digest`:
   * a string -> hex digest function (sha256). `author`, `timeMs`, `opId`: what the command's own
   * writes record as their author, time and operation while it runs.
   */
  constructor({ vfs, state, digest, author, timeMs, opId }) {
    this.vfs = vfs
    this.state = state
    this.digest = digest
    this.author = author
    this.timeMs = timeMs
    this.opId = opId
    this.commands = [] // the vfs commands the command produced, in order
    this.reads = {} // path -> entry digest | null
    this.listings = {} // dir path -> listing digest
    this.touched = [] // paths (and subtrees) the command's own writes changed
  }

  #mine(path) {
    for (const t of this.touched) if (within(path, t)) return true
    return false
  }

  #query(req) {
    return this.vfs.query(this.state, req)
  }

  #recordEntry(path, entry) {
    if (this.#mine(path) || Object.prototype.hasOwnProperty.call(this.reads, path)) return
    this.reads[path] = entry === null || entry === undefined ? null : this.digest(observable(entry))
  }

  /** The committed entry at `path` (null when absent). */
  stat(path) {
    const entry = this.#query({ query: 'stat', path }) ?? null
    this.#recordEntry(path, entry)
    return entry
  }

  /** The committed children of `path`. */
  readdir(path) {
    const entries = this.#query({ query: 'readdir', path }) ?? []
    if (!this.#mine(path) && !Object.prototype.hasOwnProperty.call(this.listings, path)) {
      this.listings[path] = this.digest(listingKey(entries))
    }
    return entries
  }

  /** `length` bytes of the committed file at `path` from `offset` (base64 crosses the component). */
  read(path, offset, length) {
    this.stat(path) // the entry names the content (pageRoot): its digest covers what is read
    const res = this.#query({ query: 'readRange', path, offset, length })
    return res && typeof res.base64 === 'string' ? res.base64 : ''
  }

  /** Every entry under `path` (recorded: a write that moves or deletes a subtree depends on all of it). */
  #recordSubtree(path) {
    const st = this.stat(path)
    if (st === null || st.kind !== 'dir') return
    for (const child of this.readdir(path)) this.#recordSubtree(child.path)
  }

  /**
   * Apply one vfs command (`{ command, arguments }`) to the drive, as the command's own write.
   * Returns null, or the vfs rejection code.
   */
  apply(cmd) {
    const args = cmd.arguments ?? {}
    // What the write's outcome depends on, as found
    if (cmd.command === 'move') { this.#recordSubtree(args.from); this.stat(args.to) }
    else if (cmd.command === 'delete') this.#recordSubtree(args.path)
    else if (cmd.command === 'chmod') this.stat(args.path)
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
    this.commands.push(cmd)
    for (const p of [args.path, args.from, args.to]) if (typeof p === 'string') this.touched.push(p)
    return null
  }

  /** What the run read of the drive as found: its validity condition. */
  readSet() {
    return { entries: this.reads, listings: this.listings }
  }
}

/**
 * Whether a drive state agrees with a run's read set: every entry and listing the run observed is as
 * it observed it. Then the run, replayed against this state, would see exactly what it saw.
 */
export function readsHold(vfs, state, reads, digest) {
  if (!reads || typeof reads !== 'object' || !reads.entries || !reads.listings) return false
  for (const path of Object.keys(reads.entries)) {
    const entry = vfs.query(state, { query: 'stat', path }) ?? null
    const got = entry === null ? null : digest(observable(entry))
    if (got !== reads.entries[path]) return false
  }
  for (const path of Object.keys(reads.listings)) {
    if (digest(listingKey(vfs.query(state, { query: 'readdir', path }) ?? [])) !== reads.listings[path]) return false
  }
  return true
}

/** A digest function over strings for code outside the sandbox (tests); the sandbox uses `chronolog:crypto`. */
export function textDigest(sha256Hex) {
  return s => sha256Hex(utf8Encode(s))
}
