//! The drive as a machine command sees it: the `vfs` topic at the state the command started from,
//! read and written through the topic's own component (`chronolog/vfs`), in the same sandbox.
//!
//! A claim describes inputs from the ORIGINAL drive, even when it reads after its own writes.
//! Mutations record the entries/subtrees they depend on; later reads record the original entry or
//! listing, never an intermediate value a validating replica has not produced. A metadata change
//! to a directory does not hide reads of its children. The inode allocator is an input only when
//! the guest observes an inode this run allocated. Unrelated paths remain independent.

export const DRIVE_READS_FORMAT = 'chronolog-machine-drive-reads/v2'

/** @import { VfsEntry } from '../../../wasm-os/src/shapes.mjs' */
/**
 * A drive entry, or one of the 9P server's staged and synthetic ones: those have no `path`.
 * @typedef {Partial<Pick<VfsEntry, 'path' | 'mode' | 'version' | 'size' | 'pageRoot' | 'target' | 'updatedAtMs'>>
 *   & { kind: VfsEntry['kind'], ino: number | bigint }} DriveEntry
 */
/** @typedef {{ query: 'stat' | 'readdir' | 'readRange', path?: string, offset?: number, length?: number }} VfsRequest */
/**
 * @typedef {object} VfsCommandArgs
 * @property {string} [path]
 * @property {string} [from]
 * @property {string} [to]
 * @property {boolean} [overwrite]
 * @property {string} [base64]
 * @property {string} [target]
 * @property {number} [mode]
 * @property {Record<string, unknown>} [basedOnReads]
 */
/** @typedef {{ command: string, arguments?: VfsCommandArgs }} VfsCommand */
/** @typedef {{ author: string, authorTimestampMs: number, clockMs: number, opId: string, payload: unknown }} VfsTx `payload`: a command's `VfsCommandArgs` and its `action` */
/**
 * The `chronolog/vfs` component, as far as a command uses it (its state is its own: only passed back).
 * Method syntax, so the component's wider parameter types fit.
 * @typedef {{
 *   query(state: unknown, req: VfsRequest, ctx?: unknown): unknown,
 *   reduce?(state: unknown, tx: VfsTx, ctx: VfsContext): { ok: boolean, code?: string, state?: unknown } | null | undefined,
 * }} Vfs
 */
/** @typedef {{ config: unknown, can: (capability: string) => boolean }} VfsContext */
/**
 * The original inputs of a run's drive observations and mutations (see the module comment).
 * @typedef {object} DriveReads
 * @property {string} format `DRIVE_READS_FORMAT`
 * @property {Record<string, string | null>} entries
 * @property {Record<string, string>} listings
 * @property {Record<string, string | null>} writes
 * @property {number | null} nextIno
 * @property {string | null} context
 */
/** @typedef {(text: string) => string} Digest a string -> its hex digest */

/**
 * What the guest can observe of an entry through 9P. Invisible metadata is not a read input.
 * @param {DriveEntry} entry
 */
function observable(entry) {
  return JSON.stringify([entry.kind ?? null, entry.ino ?? null, entry.version ?? null, entry.mode ?? null, entry.size ?? null, entry.pageRoot ?? null, entry.target ?? null, Math.floor(Number(entry.updatedAtMs ?? 0) / 1000)])
}

/** @param {readonly VfsEntry[]} entries */
function listingKey(entries) {
  const names = entries.map(/** @returns {[string, ...unknown[]]} */ e => [e.path.slice(e.path.lastIndexOf('/') + 1), e.kind, e.ino, e.version]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return JSON.stringify(names)
}

// The pinned VFS accepts repeated separators and relative paths, but no dot segments.
/** @param {unknown} raw */
function normalizedPath(raw) {
  if (typeof raw !== 'string') return null
  const parts = raw.split('/').filter(Boolean)
  if (parts.some(p => p === '.' || p === '..' || p.length > 255)) return null
  return '/' + parts.join('/')
}
/**
 * @param {string} path
 * @returns {string | null}
 */
const parentPath = path => path === '/' ? null : path.slice(0, path.lastIndexOf('/')) || '/'
/** @param {unknown} state the vfs state */
const inodeCounter = state => {
  const next = /** @type {{ nextIno?: unknown } | null | undefined} */ (state)?.nextIno
  return typeof next === 'number' && Number.isSafeInteger(next) && next > 1 ? next : 2
}
const has = (/** @type {object} */ obj, /** @type {string} */ key) => Object.prototype.hasOwnProperty.call(obj, key)
/**
 * @param {DriveEntry | null | undefined} entry
 * @param {Digest} digest
 * @param {(entry: DriveEntry) => string} project
 */
const entryDigest = (entry, digest, project) => entry === null || entry === undefined ? null : digest(project(entry))
const PATH_WRITES = new Set(['mkdir', 'writeFile', 'writeRange', 'append', 'truncate', 'symlink', 'chmod'])

export class Drive {
  /**
   * `vfs`: the `chronolog/vfs` component (`query(state, req)`, `reduce(state, tx, ctx)`); `digest`:
   * a string -> hex digest function (sha256). `author`, `timeMs`, `opId`: what the command's own
   * writes record as their author, time and operation while it runs.
   */
  constructor(/** @type {{ vfs: Vfs, state?: unknown, digest: Digest, author: string, timeMs: number, opId: string }} */ { vfs, state, digest, author, timeMs, opId }) {
    this.vfs = vfs
    this.state = state
    this.initialState = state ?? null
    this.digest = digest
    this.author = author
    this.timeMs = timeMs
    this.opId = opId
    /** @type {VfsCommand[]} */
    this.commands = []
    /** @type {Record<string, string | null>} path -> original observable entry digest | null */
    this.reads = Object.create(null)
    /** @type {Record<string, string>} path -> original directory listing digest */
    this.listings = Object.create(null)
    /** @type {Record<string, string | null>} path -> original complete mutation input digest | null */
    this.writes = Object.create(null)
    /** @type {number | null} original allocator, only if an allocated inode was observed */
    this.nextIno = null
    /** @type {string | null} fail closed for VFS extensions whose footprint is not known here */
    this.context = null
    /** @type {Map<string, DriveEntry | null>} */
    this.statCache = new Map()
  }

  /**
   * @param {VfsRequest} req
   * @param {unknown} [state]
   */
  #query(req, state = this.state) {
    return this.vfs.query(state, req)
  }

  /**
   * @param {VfsRequest & { query: 'stat' }} req
   * @returns {DriveEntry | null | undefined}
   */
  #statQuery(req, state = this.state) {
    return /** @type {DriveEntry | null | undefined} */ (this.#query(req, state))
  }

  /** @returns {VfsEntry[] | null | undefined} */
  #list(/** @type {string | undefined} */ path, state = this.state) {
    return /** @type {VfsEntry[] | null | undefined} */ (this.#query({ query: 'readdir', path }, state))
  }

  /**
   * @param {string} path
   * @param {Record<string, string | null>} target
   * @param {(entry: DriveEntry) => string} project
   * @param {DriveEntry | null} [knownInitial]
   */
  #recordEntry(path, target, project, knownInitial) {
    if (has(target, path)) return knownInitial
    const entry = knownInitial !== undefined ? knownInitial : this.#statQuery({ query: 'stat', path }, this.initialState)
    target[path] = entryDigest(entry, this.digest, project)
    return entry
  }

  /** @param {DriveEntry | null | undefined} entry */
  #observeInode(entry) {
    // VFS inodes are monotonically allocated. An unrelated create may change the next inode even
    // though none of the files this command read changed. Bind that counter only if it became
    // visible after a flush (the 9P overlay's synthetic inodes never come through this method).
    const ino = Number(entry?.ino)
    if (Number.isSafeInteger(ino) && ino >= inodeCounter(this.initialState) && ino < inodeCounter(this.state)) {
      this.nextIno = inodeCounter(this.initialState)
    }
  }

  /**
   * The current entry at `path` (null when absent), with its original input recorded.
   * @param {string} path
   * @returns {DriveEntry | null}
   */
  stat(path) {
    const cached = this.statCache.get(path)
    if (cached !== undefined) return cached
    const entry = this.#statQuery({ query: 'stat', path }) ?? null
    const key = normalizedPath(path)
    if (key !== null) {
      this.#recordEntry(key, this.reads, observable, this.state === this.initialState && key === path ? entry : undefined)
    }
    this.#observeInode(entry)
    this.statCache.set(path, entry)
    return entry
  }

  /**
   * The current children, checked against the ORIGINAL listing when validating a claim.
   * @param {string} [path]
   */
  readdir(path) {
    const entries = this.#list(path) ?? []
    const key = normalizedPath(path ?? '/')
    if (key !== null && !has(this.listings, key)) {
      const initialEntries = this.state === this.initialState && key === path
        ? entries
        : (this.#list(key, this.initialState) ?? [])
      this.listings[key] = this.digest(listingKey(initialEntries))
    }
    for (const entry of entries) this.#observeInode(entry)
    return entries
  }

  /**
   * `length` bytes of the current file at `path` from `offset` (base64 crosses the component).
   * @param {string} path
   * @param {number} offset
   * @param {number} length
   */
  read(path, offset, length) {
    this.stat(path) // the entry names the content (pageRoot): its digest covers what is read
    const res = /** @type {{ base64?: unknown } | null | undefined} */ (this.#query({ query: 'readRange', path, offset, length }))
    return res && typeof res.base64 === 'string' ? res.base64 : ''
  }

  /** @param {string | null} path */
  #recordWrite(path) {
    if (path === null) return
    // VFS writes can depend on metadata 9P does not expose (concurrency, page size, opId guards).
    // Retaining the whole entry's digest keeps those dependencies without invalidating pure reads
    // for invisible metadata changes. Ancestors cover implicit parent creation and its failures.
    for (let /** @type {string | null} */ p = path; p !== null; p = parentPath(p)) {
      if (has(this.writes, p)) break
      this.#recordEntry(p, this.writes, JSON.stringify)
    }
  }

  /** @param {string | null} path */
  #recordSubtree(path) {
    if (path === null) return
    const st = has(this.writes, path)
      ? this.#statQuery({ query: 'stat', path }, this.initialState)
      : this.#recordEntry(path, this.writes, JSON.stringify)
    for (let /** @type {string | null} */ p = parentPath(path); p !== null; p = parentPath(p)) {
      if (has(this.writes, p)) break
      this.#recordEntry(p, this.writes, JSON.stringify)
    }
    if (st === null || st === undefined || st.kind !== 'dir') return
    const entries = this.#list(path, this.initialState) ?? []
    if (!has(this.listings, path)) this.listings[path] = this.digest(listingKey(entries))
    for (const child of entries) this.#recordSubtree(child.path)
  }

  /**
   * Apply one vfs command; return null on success, otherwise its rejection code.
   * @param {VfsCommand} cmd
   */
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
    /** @type {VfsTx} */
    const tx = {
      author: this.author,
      authorTimestampMs: this.timeMs, clockMs: this.timeMs,
      opId: this.opId,
      payload: { ...args, action: cmd.command },
    }
    const ctx = { config: { allowPublicWrite: true }, can: () => true }
    const out = /** @type {NonNullable<Vfs['reduce']>} */ (this.vfs.reduce)(this.state, tx, ctx)
    if (!out || out.ok !== true) return (out && out.code) || 'vfs:rejected'
    this.state = out.state
    this.statCache.clear()
    this.commands.push(cmd)
    return null
  }

  /**
   * The original inputs sufficient to reproduce every observation and mutation outcome.
   * @returns {DriveReads}
   */
  readSet() {
    return { format: DRIVE_READS_FORMAT, entries: { ...this.reads }, listings: { ...this.listings },
      writes: { ...this.writes }, nextIno: this.nextIno, context: this.context }
  }
}

/**
 * @param {unknown} v
 * @returns {v is Record<string, unknown>}
 */
const isMap = v => !!v && typeof v === 'object' && !Array.isArray(v)
/**
 * @param {unknown} v
 * @returns {v is string}
 */
const isDigest = v => typeof v === 'string' && /^[0-9a-f]{64}$/u.test(v)

/**
 * Check the original inputs without replaying writes or mutating CAS in a read-only query.
 * @param {Vfs} vfs
 * @param {unknown} state
 * @param {unknown} reads a claim's `DriveReads`, as signed
 * @param {Digest} digest
 */
export function readsHold(vfs, state, reads, digest) {
  if (!isMap(reads) || reads.format !== DRIVE_READS_FORMAT || !isMap(reads.entries) || !isMap(reads.listings) || !isMap(reads.writes)) return false
  if (reads.context !== null && (!isDigest(reads.context) || digest(JSON.stringify(state ?? null)) !== reads.context)) return false
  const nextIno = reads.nextIno
  if (nextIno !== null && (typeof nextIno !== 'number' || !Number.isSafeInteger(nextIno) || nextIno <= 1 || inodeCounter(state) !== nextIno)) return false
  for (const [entries, project] of /** @type {[Record<string, unknown>, (entry: DriveEntry) => string][]} */ ([[reads.entries, observable], [reads.writes, JSON.stringify]])) {
    for (const path of Object.keys(entries)) {
      if (entries[path] !== null && !isDigest(entries[path])) return false
      if (entryDigest(/** @type {DriveEntry | null | undefined} */ (vfs.query(state, { query: 'stat', path })), digest, project) !== entries[path]) return false
    }
  }
  for (const path of Object.keys(reads.listings)) {
    if (!isDigest(reads.listings[path]) || digest(listingKey(/** @type {VfsEntry[] | null | undefined} */ (vfs.query(state, { query: 'readdir', path })) ?? [])) !== reads.listings[path]) return false
  }
  return true
}
