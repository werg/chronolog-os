//! The machine's 9P2000.L file server over a `Drive`, synchronous, for a folded machine command.
//!
//! Writes stage in an overlay that
//! is applied to the drive as vfs commands when the command ends (or before a directory rename,
//! which the vfs component performs itself); reads come from the overlay, else from the drive as
//! the command found it. Open-unlinked files (orphans), fids and locks outlive the command: they are
//! device state, carried in the machine's checkpoint (`exportState` / `restoreState`).
//!
//! Synthetic files under `/chronolog`: `utc` (the command's time); `users/name/<name>`,
//! `users/uid/<uid>` (a machine user's passwd line, for `chronolog nscd`; see `UserTable`); and the
//! control files of the command's way to the log (`log/query`, `db/*`; see `LogPort`), whose
//! conversation (request written, answer read) lives on its fid.

import { base64Decode, base64Encode, utf8Encode, writeAt } from './bytes.mjs'
import { decodeP9Message, encodeP9Message, P9_ERRNO, P9_QID_TYPE, P9_TYPE } from './ninep.mjs'
import { CONTROL_FILES, isControlPath, LogPort } from './log-port.mjs'
/** @import { Drive, DriveEntry, VfsCommand } from './drive.mjs' */
/** @import { DecodedP9Message, DirEntry, Qid } from './ninep.mjs' */
/** @import { OsAccount } from '../../../wasm-os/src/shapes.mjs' */

export const DEVICE_STATE_FORMAT = 'chronolog-machine-9p-state/v1'

/**
 * @param {string} base
 * @param {string} name
 */
function joinPath(base, name) {
  if (name === '' || name === '.') return base
  if (name === '..') {
    if (base === '/') return '/'
    const idx = base.lastIndexOf('/')
    return idx <= 0 ? '/' : base.slice(0, idx)
  }
  return base === '/' ? `/${name}` : `${base}/${name}`
}

/** @param {string} path */
function parentDir(path) {
  if (path === '/') return '/'
  const idx = path.lastIndexOf('/')
  return idx <= 0 ? '/' : path.slice(0, idx)
}

/** @param {Pick<DriveEntry, 'kind' | 'version' | 'ino'>} entry */
function qidOf(entry) {
  return {
    type: entry.kind === 'dir' ? P9_QID_TYPE.DIR : entry.kind === 'symlink' ? P9_QID_TYPE.SYMLINK : P9_QID_TYPE.FILE,
    version: Number(entry.version ?? 1) >>> 0,
    path: BigInt(entry.ino ?? 1),
  }
}

/** The shared group every user is in (execd's `chronolog`). */
export const SHARED_GID = 1000

/**
 * Who owns a drive path (`{ uid, gid, strict }`; `homes`: user name -> uid), and whether its own
 * mode bits hold (`strict`; otherwise every user may write: `guestMode`). Every view of the drive
 * that reports owners uses this rule. `/home/<user>` and everything under it
 * is that user's, `/home` and a home nobody has are root's, all under their stored modes, so Linux
 * itself refuses a write into someone else's home. Everything else is root's and open to every user.
 * @param {string} path
 * @param {{ get: (user: string) => number | undefined }} homes
 */
export function driveOwner(path, homes) {
  if (path === '/home') return { uid: 0, gid: 0, strict: true }
  if (path.startsWith('/home/')) {
    const user = path.slice(6).split('/', 1)[0]
    const uid = homes.get(user)
    return uid === undefined ? { uid: 0, gid: 0, strict: true } : { uid, gid: SHARED_GID, strict: true }
  }
  return { uid: 0, gid: 0, strict: false }
}

/**
 * A machine user's passwd line (`/etc/passwd` for the one a command runs as, `chronolog nscd` for the
 * rest). The GECOS field stays empty: every user can read these lines, and a principal there would
 * tie each Linux user to its Chronolog account.
 * @param {Pick<MachineUser, 'user' | 'uid'>} u
 */
export function passwdLine(u) {
  return `${u.user}:x:${u.uid}:${SHARED_GID}::/home/${u.user}:/bin/bash\n`
}

/** @typedef {OsAccount & { principal: string }} MachineUser */
/** @typedef {{ names: Record<string, string | null>, uids: Record<string, string | null> }} UserReads a looked-up name or uid -> its passwd line, or null */

/**
 * The machine's users (`[{ principal, user, uid }]`) as one command looks them up: by name (a home's
 * owner, `chronolog nscd`) or by uid. Every lookup is recorded with what it found (`reads`:
 * `{ names: { name: line | null }, uids: { uid: line | null } }`), so the command depends on the users
 * it looked up, never on the rest: someone else taking a user leaves its claim valid.
 */
export class UserTable {
  /** @param {readonly MachineUser[]} [users] */
  constructor(users = []) {
    this.byNameMap = new Map(users.map(u => [u.user, u]))
    this.byUidMap = new Map(users.map(u => [String(u.uid), u]))
    /** @type {UserReads} */
    this.reads = { names: {}, uids: {} }
  }

  /** @param {string} name */
  byName(name) {
    const u = this.byNameMap.get(name)
    this.reads.names[name] = u === undefined ? null : passwdLine(u)
    return u
  }

  /** @param {number | string} uid */
  byUid(uid) {
    const u = this.byUidMap.get(String(uid))
    this.reads.uids[String(uid)] = u === undefined ? null : passwdLine(u)
    return u
  }
}

/**
 * Whether `users` gives every lookup in `reads` (a `UserTable`'s) what it found.
 * @param {unknown} users the replica's `MachineUser[]`
 * @param {unknown} reads a claim's `UserReads`, as signed
 */
export function userReadsHold(users, reads) {
  if (reads === undefined) return true
  const claimed = /** @type {Partial<UserReads> | null} */ (reads)
  if (!claimed || typeof claimed !== 'object' || !claimed.names || !claimed.uids) return false
  const t = new UserTable(Array.isArray(users) ? users : [])
  for (const [name, line] of Object.entries(claimed.names)) if ((t.byName(name) === undefined ? null : passwdLine(/** @type {MachineUser} */ (t.byName(name)))) !== line) return false
  for (const [uid, line] of Object.entries(claimed.uids)) if ((t.byUid(uid) === undefined ? null : passwdLine(/** @type {MachineUser} */ (t.byUid(uid)))) !== line) return false
  return true
}

/** Every account may read and write every drive file outside the homes (see the live bridge's `guestMode`). */
export function guestMode(/** @type {DriveEntry['kind']} */ kind, /** @type {number} */ mode, /** @type {boolean} */ writable) {
  if (!writable) return mode
  if (kind === 'dir') return mode | 0o777
  if (kind === 'symlink') return mode
  return mode | 0o666
}

/** ISO-8601 UTC for `ms` (`Date` is not available in the sandbox). */
export function isoUtc(/** @type {number} */ ms) {
  const days = Math.floor(ms / 86_400_000)
  const rem = ms - days * 86_400_000
  // civil-from-days (Howard Hinnant)
  const z = days + 719_468
  const era = Math.floor(z / 146_097)
  const doe = z - era * 146_097
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365)
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
  const mp = Math.floor((5 * doy + 2) / 153)
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1
  const m = mp < 10 ? mp + 3 : mp - 9
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0)
  const p2 = (/** @type {number} */ n) => String(n).padStart(2, '0')
  const h = Math.floor(rem / 3_600_000)
  const mi = Math.floor((rem % 3_600_000) / 60_000)
  const sec = Math.floor((rem % 60_000) / 1000)
  return `${String(y).padStart(4, '0')}-${p2(m)}-${p2(d)}T${p2(h)}:${p2(mi)}:${p2(sec)}.${String(rem % 1000).padStart(3, '0')}Z`
}

const SYNTH_DIR = '/chronolog'
const SYNTH_UTC = '/chronolog/utc'
const SYNTH_DIR_INO = 0x7000_0000_0000_0001n
const SYNTH_UTC_INO = 0x7000_0000_0000_0002n
const SYNTH_USERS = '/chronolog/users'
const SYNTH_DIRS = new Map(/** @type {[string, { ino: bigint, children: string[] }][]} */ ([
  [SYNTH_DIR, { ino: SYNTH_DIR_INO, children: [...Object.keys(CONTROL_FILES), 'users', 'utc'].sort() }],
  ...Object.entries(CONTROL_FILES).map(([dir, names], i) => [`${SYNTH_DIR}/${dir}`, { ino: 0x7000_0000_0000_0100n + BigInt(i), children: names }]),
  [SYNTH_USERS, { ino: 0x7000_0000_0000_0003n, children: ['name', 'uid'] }],
  // Users are looked up one by one, never listed: a listing would depend on all of them
  [`${SYNTH_USERS}/name`, { ino: 0x7000_0000_0000_0004n, children: [] }],
  [`${SYNTH_USERS}/uid`, { ino: 0x7000_0000_0000_0005n, children: [] }],
]))
const USER_FILE_INO = 0x7100_0000_0000_0000n
const CONTROL_INO = 0x7200_0000_0000_0000n
const controlIno = (/** @type {string} */ path) => CONTROL_INO + BigInt([...path].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7))
const isSynth = (/** @type {string} */ p) => p === SYNTH_DIR || p.startsWith(SYNTH_DIR + '/')

/**
 * A fid's conversation on a control file: the request written so far, then its answer.
 * @typedef {{ request: Uint8Array, answer: Uint8Array | null, base: number }} Conversation
 */
/** @typedef {{ path: string, open: boolean, orphanId?: number, ctl?: Conversation, dirCache?: { gen: number, path: string, children: [string, DriveEntry][] } }} Fid */
/** @typedef {{ bytes: Uint8Array, mode: number, ino: bigint, version: number, refCount: number }} Orphan an open file that was unlinked */
/** @typedef {{ lockType: number, procId: number, clientId: string }} Lock */
/**
 * A file, directory or symlink the command wrote, not yet applied to the drive.
 * @typedef {{ kind: DriveEntry['kind'], ino: bigint, version: number, mode: number, bytes?: Uint8Array, target?: string, updatedAtMs: number }} Staged
 */
/**
 * The device state a command leaves for the next, as JSON (bytes are base64, inodes decimal).
 * @typedef {object} NineDeviceState
 * @property {string} format `DEVICE_STATE_FORMAT`
 * @property {{ fid: number, path: string, open: boolean, orphanId?: number, ctl?: { request: string, answer: string | null, base?: number } }[]} fids
 * @property {{ id: number, bytes: string, mode: number, ino: string, version: number, refCount: number }[]} orphans
 * @property {[string, Lock][]} locks
 * @property {string} nextSynthIno
 * @property {number} nextOrphanId
 */

export class NinePServer {
  /**
   * `users`: the machine's users (`[{ principal, user, uid }]`), looked up through a `UserTable`.
   * `log`: the command's way to the log (a `LogPort`; by default one with no log).
   */
  constructor(/** @type {{ drive: Drive, timeMs: number, state?: NineDeviceState | null, users?: readonly MachineUser[], log?: LogPort | null }} */ { drive, timeMs, state = null, users = [], log = null }) {
    this.drive = drive
    this.log = log ?? new LogPort({ digest: s => s })
    this.users = new UserTable(users)
    this.homes = { get: (/** @type {string} */ name) => this.users.byName(name)?.uid }
    this.timeMs = timeMs
    /** @type {Map<number, Fid>} */
    this.fids = new Map()
    /** @type {Map<number, Orphan>} */
    this.orphans = new Map()
    /** @type {Map<string, Lock>} by path, or `orphan:<id>` */
    this.locks = new Map()
    /** @type {Map<string, Staged>} by path */
    this.overlay = new Map()
    /** @type {Set<string>} */
    this.deleted = new Set()
    /** @type {unknown} the failure last answered as EIO */
    this.lastError = undefined
    this.nextSynthIno = 1_000_000n
    this.nextOrphanId = 1
    this.#mutGen = 0
    this.#readCache = new Map() // committed path -> Uint8Array (bounded, cleared on flush)
    this.#readCacheBytes = 0
    this.#synthUserCache = new Map()
    if (state !== null) this.restoreState(state)
  }

  #mutGen = 0
  /** @type {Map<string, Uint8Array>} */
  #readCache
  #readCacheBytes = 0
  /** @type {Map<number, Uint8Array>} by uid */
  #synthUserCache

  /** @returns {NineDeviceState} */
  exportState() {
    return {
      format: DEVICE_STATE_FORMAT,
      fids: [...this.fids.entries()].map(([fid, f]) => ({
        fid, path: f.path, open: Boolean(f.open),
        ...(f.orphanId !== undefined ? { orphanId: f.orphanId } : {}),
        ...(f.ctl !== undefined ? { ctl: { request: base64Encode(f.ctl.request), answer: f.ctl.answer === null ? null : base64Encode(f.ctl.answer), base: f.ctl.base ?? 0 } } : {}),
      })),
      orphans: [...this.orphans.entries()].map(([id, o]) => ({ id, bytes: base64Encode(o.bytes), mode: o.mode, ino: o.ino.toString(), version: o.version, refCount: o.refCount })),
      locks: [...this.locks.entries()],
      nextSynthIno: this.nextSynthIno.toString(),
      nextOrphanId: this.nextOrphanId,
    }
  }

  /** @param {NineDeviceState} s */
  restoreState(s) {
    if (!s || s.format !== DEVICE_STATE_FORMAT) throw new Error('MACHINE_9P_STATE_INVALID')
    this.fids = new Map(s.fids.map(f => [f.fid, {
      path: f.path, open: f.open,
      ...(f.orphanId !== undefined ? { orphanId: f.orphanId } : {}),
      ...(f.ctl !== undefined ? { ctl: { request: base64Decode(f.ctl.request), answer: f.ctl.answer === null ? null : base64Decode(f.ctl.answer), base: f.ctl.base ?? 0 } } : {}),
    }]))
    this.orphans = new Map(s.orphans.map(o => [o.id, { bytes: base64Decode(o.bytes), mode: o.mode, ino: BigInt(o.ino), version: o.version, refCount: o.refCount }]))
    this.locks = new Map(s.locks)
    this.nextSynthIno = BigInt(s.nextSynthIno)
    this.nextOrphanId = s.nextOrphanId
  }

  /** @type {Uint8Array | null} */
  #utcBytes = null
  #utcPayload() {
    if (this.#utcBytes === null) {
      const sec = Math.floor(this.timeMs / 1000)
      this.#utcBytes = utf8Encode(`${sec} ${isoUtc(this.timeMs)}\n`)
    }
    return this.#utcBytes
  }

  /** A synthetic file's bytes; null for a directory or nothing. */
  #synthBytes(/** @type {string} */ path) {
    if (path === SYNTH_UTC) return this.#utcPayload()
    const user = this.#synthUser(path)
    if (user === undefined) return null
    let cached = this.#synthUserCache.get(user.uid)
    if (cached === undefined) {
      cached = utf8Encode(passwdLine(user))
      this.#synthUserCache.set(user.uid, cached)
    }
    return cached
  }

  #synthUser(/** @type {string} */ path) {
    const m = /^\/chronolog\/users\/(name|uid)\/([^/]+)$/u.exec(path)
    if (m === null) return undefined
    return m[1] === 'name' ? this.users.byName(m[2]) : /^\d{1,10}$/u.test(m[2]) ? this.users.byUid(m[2]) : undefined
  }

  /**
   * @param {string} path
   * @returns {DriveEntry | null}
   */
  #statSynth(path) {
    const dir = SYNTH_DIRS.get(path)
    if (dir !== undefined) return { kind: 'dir', ino: dir.ino, version: 1, mode: 0o555, size: 0, updatedAtMs: this.timeMs }
    if (path === SYNTH_UTC) return { kind: 'file', ino: SYNTH_UTC_INO, version: 1, mode: 0o444, size: this.#utcPayload().byteLength, updatedAtMs: this.timeMs }
    // A size, as the live share's: a reader that trusts it would read nothing from an empty file
    if (isControlPath(path)) return { kind: 'file', ino: controlIno(path), version: 1, mode: 0o666, size: 4096, updatedAtMs: this.timeMs }
    const user = this.#synthUser(path)
    if (user !== undefined) {
      let cached = this.#synthUserCache.get(user.uid)
      if (cached === undefined) {
        cached = utf8Encode(passwdLine(user))
        this.#synthUserCache.set(user.uid, cached)
      }
      return { kind: 'file', ino: USER_FILE_INO + BigInt(user.uid), version: 1, mode: 0o444, size: cached.byteLength, updatedAtMs: 0 }
    }
    return null
  }

  /**
   * @param {string} path
   * @returns {DriveEntry | null}
   */
  #stat(path) {
    if (isSynth(path)) return this.#statSynth(path)
    const o = this.overlay.get(path)
    if (o !== undefined) return { kind: o.kind, ino: o.ino, version: o.version, mode: o.mode, size: o.bytes ? o.bytes.byteLength : 0, target: o.target, updatedAtMs: o.updatedAtMs }
    if (this.deleted.size > 0) {
      if (this.deleted.has(path)) return null
      // A path under a directory deleted in the overlay is gone too
      for (let anc = parentDir(path); anc !== '/'; anc = parentDir(anc)) if (this.deleted.has(anc) && !this.overlay.has(anc)) return null
    }
    const entry = this.drive.stat(path)
    if (entry === null && path === '/') return { kind: 'dir', ino: 1, version: 1, mode: 0o755 }
    return entry
  }

  /**
   * @param {string} path
   * @param {DriveEntry} st
   */
  #committedBytes(path, st) {
    const size = Number(st.size ?? 0)
    if (size === 0) return new Uint8Array(0)
    const cached = this.#readCache.get(path)
    if (cached !== undefined) return cached
    const bytes = base64Decode(this.drive.read(path, 0, size))
    if (size <= 262_144) {
      if (this.#readCacheBytes + size > 4 * 1024 * 1024) {
        this.#readCache.clear()
        this.#readCacheBytes = 0
      }
      this.#readCache.set(path, bytes)
      this.#readCacheBytes += size
    }
    return bytes
  }

  /**
   * @param {string} path
   * @returns {Staged}
   */
  #stage(path) {
    const cur = this.overlay.get(path)
    if (cur !== undefined) return cur
    const st = this.deleted.has(path) ? null : this.drive.stat(path)
    const bytes = st && st.kind === 'file' ? this.#committedBytes(path, st).slice() : new Uint8Array(0)
    /** @type {Staged} */
    const entry = { kind: 'file', ino: st ? BigInt(st.ino) : this.nextSynthIno++, version: Number(st?.version ?? 1), mode: st?.mode ?? 0o644, bytes, updatedAtMs: this.timeMs }
    this.overlay.set(path, entry)
    this.deleted.delete(path)
    this.#mutGen += 1
    return entry
  }

  /** Apply the overlay to the drive as vfs commands (deletes, dirs, symlinks, files). Null or a rejection code. */
  flush() {
    if (this.deleted.size === 0 && this.overlay.size === 0) return null
    /** @type {VfsCommand[]} */
    const cmds = []
    for (const path of [...this.deleted].sort((a, b) => b.length - a.length)) {
      if (this.overlay.has(path)) continue
      if (this.drive.stat(path) === null) continue
      cmds.push({ command: 'delete', arguments: { path } })
    }
    const entries = [...this.overlay.entries()]
    const byPath = (/** @type {[string, Staged]} */ a, /** @type {[string, Staged]} */ b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
    for (const [path, e] of entries.filter(([, e]) => e.kind === 'dir').sort((a, b) => a[0].length - b[0].length || byPath(a, b))) {
      cmds.push({ command: 'mkdir', arguments: { path, mode: e.mode ?? 0o755 } })
    }
    for (const [path, e] of entries.filter(([, e]) => e.kind === 'symlink').sort(byPath)) {
      cmds.push({ command: 'symlink', arguments: { path, target: e.target ?? '' } })
    }
    for (const [path, e] of entries.filter(([, e]) => e.kind === 'file').sort(byPath)) {
      cmds.push({ command: 'writeFile', arguments: { path, base64: base64Encode(e.bytes ?? new Uint8Array(0)), mode: e.mode ?? 0o644 } })
    }
    this.overlay.clear()
    this.deleted.clear()
    this.#readCache.clear()
    this.#readCacheBytes = 0
    this.#mutGen += 1
    for (const c of cmds) {
      const code = this.drive.apply(c)
      if (code !== null) return code
    }
    return null
  }

  /**
   * One request frame in, one reply frame out. A failure is the guest's EIO, never a dead device.
   * @param {Uint8Array} reqBytes
   */
  handleFrame(reqBytes) {
    const req = decodeP9Message(reqBytes)
    try {
      return this.#handle(req)
    } catch (e) {
      if (e && /** @type {{ name?: unknown }} */ (e).name === 'MissingDependencyError') throw e
      this.lastError = e
      return encodeP9Message({ type: P9_TYPE.Rlerror, tag: req.tag, ecode: P9_ERRNO.EIO })
    }
  }

  /** @param {DecodedP9Message} req */
  #handle(req) {
    const err = (/** @type {number} */ ecode) => encodeP9Message({ type: P9_TYPE.Rlerror, tag: req.tag, ecode })
    switch (req.type) {
      case P9_TYPE.Tversion:
        return encodeP9Message({ type: P9_TYPE.Rversion, tag: req.tag, msize: Math.min(req.msize, 65536), version: '9P2000.L' })

      case P9_TYPE.Tattach: {
        const root = this.#stat('/') ?? { kind: 'dir', ino: 1, version: 1, mode: 0o755 }
        this.fids.set(req.fid, { path: '/', open: false })
        return encodeP9Message({ type: P9_TYPE.Rattach, tag: req.tag, qid: qidOf(root) })
      }

      case P9_TYPE.Twalk: {
        const base = this.fids.get(req.fid)
        if (!base) return err(P9_ERRNO.ENOENT)
        if (req.wnames.length === 0) {
          const { ctl: _conversation, ...clone } = base
          this.fids.set(req.newfid, { ...clone, open: false })
          if (base.orphanId !== undefined) {
            const o = this.orphans.get(base.orphanId)
            if (o) o.refCount += 1
          }
          return encodeP9Message({ type: P9_TYPE.Rwalk, tag: req.tag, qids: [] })
        }
        let cur = base.path
        /** @type {Qid[]} */
        const qids = []
        for (let i = 0; i < req.wnames.length; i++) {
          const next = joinPath(cur, req.wnames[i])
          const st = this.#stat(next)
          if (!st) {
            if (i === 0) return err(P9_ERRNO.ENOENT)
            break
          }
          qids.push(qidOf(st))
          cur = next
        }
        if (qids.length === req.wnames.length) this.fids.set(req.newfid, { path: cur, open: false })
        return encodeP9Message({ type: P9_TYPE.Rwalk, tag: req.tag, qids })
      }

      case P9_TYPE.Tlopen: {
        const f = this.fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        if (f.orphanId !== undefined) {
          const o = this.orphans.get(f.orphanId)
          if (!o) return err(P9_ERRNO.ENOENT)
          f.open = true
          return encodeP9Message({ type: P9_TYPE.Rlopen, tag: req.tag, qid: qidOf({ kind: 'file', ino: o.ino, version: o.version }), iounit: 65536 })
        }
        const st = this.#stat(f.path)
        if (!st) return err(P9_ERRNO.ENOENT)
        if ((req.flags & 0o1000) !== 0 && st.kind === 'file' && !isSynth(f.path)) {
          // O_TRUNC: the old content is never read, so it is no input
          const cur = this.overlay.get(f.path)
          /** @type {Staged} */
          const staged = cur ?? { kind: 'file', ino: BigInt(st.ino), version: Number(st.version ?? 1), mode: st.mode ?? 0o644, bytes: new Uint8Array(0), updatedAtMs: this.timeMs }
          staged.bytes = new Uint8Array(0)
          staged.version += 1
          staged.updatedAtMs = this.timeMs
          this.overlay.set(f.path, staged)
          this.deleted.delete(f.path)
        }
        f.open = true
        return encodeP9Message({ type: P9_TYPE.Rlopen, tag: req.tag, qid: qidOf(st), iounit: 65536 })
      }

      case P9_TYPE.Tlcreate: {
        const dir = this.fids.get(req.fid)
        if (!dir) return err(P9_ERRNO.ENOENT)
        const target = joinPath(dir.path, req.name)
        if (isSynth(target)) return err(P9_ERRNO.EROFS)
        /** @type {Staged} */
        const entry = { kind: 'file', ino: this.nextSynthIno++, version: 1, mode: (req.mode ?? 0o644) & 0o7777, bytes: new Uint8Array(0), updatedAtMs: this.timeMs }
        this.overlay.set(target, entry)
        this.deleted.delete(target)
        this.#mutGen += 1
        this.fids.set(req.fid, { path: target, open: true })
        return encodeP9Message({ type: P9_TYPE.Rlcreate, tag: req.tag, qid: qidOf(entry), iounit: 65536 })
      }

      case P9_TYPE.Tread: {
        const f = this.fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        const offset = Number(req.offset)
        const slice = (/** @type {Uint8Array} */ bytes) => bytes.subarray(Math.min(offset, bytes.byteLength), Math.min(offset + req.count, bytes.byteLength))
        if (f.orphanId !== undefined) {
          const o = this.orphans.get(f.orphanId)
          if (!o) return err(P9_ERRNO.ENOENT)
          return encodeP9Message({ type: P9_TYPE.Rread, tag: req.tag, data: slice(o.bytes) })
        }
        if (isControlPath(f.path)) {
          // The answer to what was written, asked once: it stays readable on the fid, and starts where
          // its first read started (a reader on the fd it wrote reads on from the end of its request)
          f.ctl ??= { request: new Uint8Array(0), answer: null, base: 0 }
          if (f.ctl.answer === null) {
            f.ctl.answer = this.log.answer(f.path, f.ctl.request) ?? utf8Encode('{"ok":false,"code":"chronolog:bad_request","error":"nothing to answer"}\n')
            f.ctl.base = offset
          }
          const at = Math.max(0, offset - f.ctl.base)
          return encodeP9Message({ type: P9_TYPE.Rread, tag: req.tag, data: f.ctl.answer.subarray(Math.min(at, f.ctl.answer.byteLength), Math.min(at + req.count, f.ctl.answer.byteLength)) })
        }
        if (isSynth(f.path)) {
          const bytes = this.#synthBytes(f.path)
          if (bytes === null) return err(P9_ERRNO.EISDIR)
          return encodeP9Message({ type: P9_TYPE.Rread, tag: req.tag, data: slice(bytes) })
        }
        const o = this.overlay.get(f.path)
        if (o !== undefined) {
          if (o.kind === 'dir') return err(P9_ERRNO.EISDIR)
          return encodeP9Message({ type: P9_TYPE.Rread, tag: req.tag, data: slice(o.bytes ?? new Uint8Array(0)) })
        }
        const st = this.#stat(f.path)
        if (!st) return err(P9_ERRNO.ENOENT)
        if (st.kind === 'dir') return err(P9_ERRNO.EISDIR)
        const size = Number(st.size ?? 0)
        const length = Math.min(req.count, Math.max(0, size - offset))
        let data
        if (length === 0) {
          data = new Uint8Array(0)
        } else if (size <= 262_144) {
          data = slice(this.#committedBytes(f.path, st))
        } else {
          data = base64Decode(this.drive.read(f.path, offset, length))
        }
        return encodeP9Message({ type: P9_TYPE.Rread, tag: req.tag, data })
      }

      case P9_TYPE.Twrite: {
        const f = this.fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        const offset = Number(req.offset)
        if (f.orphanId !== undefined) {
          const o = this.orphans.get(f.orphanId)
          if (!o) return err(P9_ERRNO.ENOENT)
          o.bytes = writeAt(o.bytes, offset, req.data)
          o.version += 1
          return encodeP9Message({ type: P9_TYPE.Rwrite, tag: req.tag, count: req.data.byteLength })
        }
        if (isControlPath(f.path)) {
          // A new request after an answer starts a new conversation
          if (f.ctl === undefined || f.ctl.answer !== null) f.ctl = { request: new Uint8Array(0), answer: null, base: 0 }
          f.ctl.request = writeAt(f.ctl.request, f.ctl.request.byteLength, req.data)
          return encodeP9Message({ type: P9_TYPE.Rwrite, tag: req.tag, count: req.data.byteLength })
        }
        if (isSynth(f.path)) return err(P9_ERRNO.EROFS)
        const staged = this.#stage(f.path)
        staged.bytes = writeAt(/** @type {Uint8Array} a file's */ (staged.bytes), offset, req.data)
        staged.version += 1
        staged.updatedAtMs = this.timeMs
        return encodeP9Message({ type: P9_TYPE.Rwrite, tag: req.tag, count: req.data.byteLength })
      }

      case P9_TYPE.Tgetattr: {
        const f = this.fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        if (f.orphanId !== undefined) {
          const o = this.orphans.get(f.orphanId)
          if (!o) return err(P9_ERRNO.ENOENT)
          return encodeP9Message({
            type: P9_TYPE.Rgetattr, tag: req.tag,
            qid: qidOf({ kind: 'file', ino: o.ino, version: o.version }),
            mode: 0o100000 | guestMode('file', o.mode & 0o7777, true),
            nlink: 0n,
            size: BigInt(o.bytes.byteLength),
            mtimeSec: BigInt(Math.floor(this.timeMs / 1000)),
          })
        }
        const st = this.#stat(f.path)
        if (!st) return err(P9_ERRNO.ENOENT)
        const modeType = st.kind === 'dir' ? 0o040000 : st.kind === 'symlink' ? 0o120000 : 0o100000
        const owner = driveOwner(f.path, this.homes)
        const stored = st.mode ?? (st.kind === 'dir' ? 0o755 : 0o644)
        return encodeP9Message({
          type: P9_TYPE.Rgetattr, tag: req.tag,
          qid: qidOf(st),
          mode: modeType | (owner.strict ? stored & 0o7777 : guestMode(st.kind, stored, !isSynth(f.path))),
          uid: owner.uid,
          gid: owner.gid,
          size: BigInt(Number(st.size ?? 0)),
          mtimeSec: BigInt(Math.floor((st.updatedAtMs ?? 0) / 1000)),
        })
      }

      case P9_TYPE.Tsetattr: {
        const f = this.fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        if (f.orphanId !== undefined) {
          const o = this.orphans.get(f.orphanId)
          if (!o) return err(P9_ERRNO.ENOENT)
          if ((req.valid & 0x08) !== 0) {
            const next = new Uint8Array(Number(req.size))
            next.set(o.bytes.subarray(0, Math.min(next.byteLength, o.bytes.byteLength)), 0)
            o.bytes = next
          }
          if ((req.valid & 0x01) !== 0) o.mode = req.mode & 0o7777
          o.version += 1
          return encodeP9Message({ type: P9_TYPE.Rsetattr, tag: req.tag })
        }
        if (isSynth(f.path)) return encodeP9Message({ type: P9_TYPE.Rsetattr, tag: req.tag })
        const st = this.#stat(f.path)
        if (!st) return err(P9_ERRNO.ENOENT)
        if (st.kind === 'file') {
          const staged = this.#stage(f.path)
          if ((req.valid & 0x08) !== 0) {
            const next = new Uint8Array(Number(req.size))
            const bytes = /** @type {Uint8Array} a file's */ (staged.bytes)
            next.set(bytes.subarray(0, Math.min(next.byteLength, bytes.byteLength)), 0)
            staged.bytes = next
          }
          if ((req.valid & 0x01) !== 0) staged.mode = req.mode & 0o7777
          staged.version += 1
          staged.updatedAtMs = this.timeMs
        } else if ((req.valid & 0x01) !== 0) {
          const dir = this.overlay.get(f.path)
          if (dir !== undefined) {
            dir.mode = req.mode & 0o7777
            dir.version += 1
            dir.updatedAtMs = this.timeMs
          } else {
            const code = this.flush() ?? this.drive.apply({ command: 'chmod', arguments: { path: f.path, mode: req.mode & 0o7777 } })
            if (code !== null) return err(P9_ERRNO.EIO)
          }
        }
        return encodeP9Message({ type: P9_TYPE.Rsetattr, tag: req.tag })
      }

      case P9_TYPE.Tstatfs:
        return encodeP9Message({ type: P9_TYPE.Rstatfs, tag: req.tag })

      case P9_TYPE.Treadlink: {
        const f = this.fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        const st = this.#stat(f.path)
        if (!st || st.kind !== 'symlink') return err(P9_ERRNO.EINVAL)
        return encodeP9Message({ type: P9_TYPE.Rreadlink, tag: req.tag, target: st.target ?? '' })
      }

      case P9_TYPE.Treaddir: {
        const f = this.fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        let children
        if (f.dirCache && f.dirCache.gen === this.#mutGen && f.dirCache.path === f.path) {
          children = f.dirCache.children
        } else {
          /** @type {Map<string, DriveEntry>} */
          const byName = new Map()
          if (isSynth(f.path)) {
            for (const name of SYNTH_DIRS.get(f.path)?.children ?? []) byName.set(name, /** @type {DriveEntry} every listed child exists */ (this.#statSynth(joinPath(f.path, name))))
          } else {
            const dirGone = this.deleted.has(f.path) && !this.overlay.has(f.path)
            if (!dirGone) {
              for (const c of this.drive.readdir(f.path)) {
                if (this.deleted.has(c.path)) continue
                byName.set(c.path.slice(c.path.lastIndexOf('/') + 1), c)
              }
            }
            for (const [p, o] of this.overlay.entries()) {
              if (p !== '/' && parentDir(p) === f.path) byName.set(p.slice(p.lastIndexOf('/') + 1), { kind: o.kind, ino: o.ino, version: o.version })
            }
            if (f.path === '/') byName.set('chronolog', /** @type {DriveEntry} a `SYNTH_DIRS` key */ (this.#statSynth(SYNTH_DIR)))
          }
          children = [...byName.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          f.dirCache = { gen: this.#mutGen, path: f.path, children }
        }
        /** @type {DirEntry[]} */
        const entries = []
        let used = 0
        for (let i = Number(req.offset); i < children.length; i++) {
          const [name, c] = children[i]
          // Reuse the exact bytes used for the count check on the wire.
          const nameBytes = utf8Encode(name)
          const recBytes = 13 + 8 + 1 + 2 + nameBytes.byteLength
          if (used + recBytes > req.count) break
          entries.push({ qid: qidOf(c), offset: BigInt(i + 1), type: c.kind === 'dir' ? 4 : c.kind === 'symlink' ? 10 : 8, nameBytes })
          used += recBytes
        }
        return encodeP9Message({ type: P9_TYPE.Rreaddir, tag: req.tag, entries })
      }

      case P9_TYPE.Tfsync:
        // Durability is the command's end: its writes are one output
        return encodeP9Message({ type: P9_TYPE.Rfsync, tag: req.tag })

      case P9_TYPE.Tflush:
        return encodeP9Message({ type: P9_TYPE.Rflush, tag: req.tag })

      case P9_TYPE.Tlock: {
        const f = this.fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        const key = f.orphanId !== undefined ? `orphan:${f.orphanId}` : f.path
        const cur = this.locks.get(key)
        if (req.lockType === 2) {
          if (cur && cur.procId === req.procId) this.locks.delete(key)
          return encodeP9Message({ type: P9_TYPE.Rlock, tag: req.tag, status: 0 })
        }
        if (cur && cur.procId !== req.procId && (cur.lockType === 1 || req.lockType === 1)) {
          return encodeP9Message({ type: P9_TYPE.Rlock, tag: req.tag, status: 1 })
        }
        this.locks.set(key, { lockType: req.lockType, procId: req.procId, clientId: req.clientId })
        return encodeP9Message({ type: P9_TYPE.Rlock, tag: req.tag, status: 0 })
      }

      case P9_TYPE.Tgetlock: {
        const f = this.fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        const key = f.orphanId !== undefined ? `orphan:${f.orphanId}` : f.path
        const cur = this.locks.get(key)
        if (cur && cur.procId !== req.procId && (cur.lockType === 1 || req.lockType === 1)) {
          return encodeP9Message({ type: P9_TYPE.Rgetlock, tag: req.tag, lockType: cur.lockType, start: 0n, length: 0n, procId: cur.procId, clientId: cur.clientId })
        }
        return encodeP9Message({ type: P9_TYPE.Rgetlock, tag: req.tag, lockType: 2, start: req.start, length: req.length, procId: req.procId, clientId: req.clientId })
      }

      case P9_TYPE.Tmkdir: {
        const dir = this.fids.get(req.dfid)
        if (!dir) return err(P9_ERRNO.ENOENT)
        const target = joinPath(dir.path, req.name)
        if (isSynth(target)) return err(P9_ERRNO.EROFS)
        /** @type {Staged} */
        const entry = { kind: 'dir', ino: this.nextSynthIno++, version: 1, mode: (req.mode ?? 0o755) & 0o7777, updatedAtMs: this.timeMs }
        this.overlay.set(target, entry)
        this.deleted.delete(target)
        this.#mutGen += 1
        return encodeP9Message({ type: P9_TYPE.Rmkdir, tag: req.tag, qid: qidOf(entry) })
      }

      case P9_TYPE.Tsymlink: {
        const dir = this.fids.get(req.fid)
        if (!dir) return err(P9_ERRNO.ENOENT)
        const target = joinPath(dir.path, req.name)
        if (isSynth(target)) return err(P9_ERRNO.EROFS)
        /** @type {Staged} */
        const entry = { kind: 'symlink', ino: this.nextSynthIno++, version: 1, mode: 0o777, target: req.symtgt, updatedAtMs: this.timeMs }
        this.overlay.set(target, entry)
        this.deleted.delete(target)
        this.#mutGen += 1
        return encodeP9Message({ type: P9_TYPE.Rsymlink, tag: req.tag, qid: qidOf(entry) })
      }

      case P9_TYPE.Tlink: {
        const dir = this.fids.get(req.dfid)
        const src = this.fids.get(req.fid)
        if (!dir || !src) return err(P9_ERRNO.ENOENT)
        const dst = joinPath(dir.path, req.name)
        if (isSynth(dst)) return err(P9_ERRNO.EROFS)
        /** @type {Uint8Array} */
        let bytes
        /** @type {number} */
        let mode
        if (src.orphanId !== undefined) {
          const o = this.orphans.get(src.orphanId)
          if (!o) return err(P9_ERRNO.ENOENT)
          bytes = o.bytes.slice()
          mode = o.mode
        } else {
          const st = this.#stat(src.path)
          if (!st) return err(P9_ERRNO.ENOENT)
          if (st.kind !== 'file') return err(P9_ERRNO.EPERM)
          const o = this.overlay.get(src.path)
          bytes = o !== undefined ? (o.bytes ?? new Uint8Array(0)).slice() : this.#committedBytes(src.path, st)
          mode = st.mode ?? 0o644
        }
        this.overlay.set(dst, { kind: 'file', ino: this.nextSynthIno++, version: 1, mode, bytes, updatedAtMs: this.timeMs })
        this.deleted.delete(dst)
        this.#mutGen += 1
        return encodeP9Message({ type: P9_TYPE.Rlink, tag: req.tag })
      }

      case P9_TYPE.Trenameat: {
        const oldDir = this.fids.get(req.olddirfid)
        const newDir = this.fids.get(req.newdirfid)
        if (!oldDir || !newDir) return err(P9_ERRNO.ENOENT)
        const srcPath = joinPath(oldDir.path, req.oldname)
        const dstPath = joinPath(newDir.path, req.newname)
        if (isSynth(srcPath) || isSynth(dstPath)) return err(P9_ERRNO.EROFS)
        if (srcPath === dstPath) return encodeP9Message({ type: P9_TYPE.Rrenameat, tag: req.tag })
        const st = this.#stat(srcPath)
        if (!st) return err(P9_ERRNO.ENOENT)
        if (st.kind === 'file') {
          const staged = this.#stage(srcPath)
          this.overlay.set(dstPath, { ...staged, version: staged.version + 1, updatedAtMs: this.timeMs })
          this.overlay.delete(srcPath)
          this.deleted.add(srcPath)
          this.deleted.delete(dstPath)
          this.#mutGen += 1
        } else if (st.kind === 'symlink') {
          this.overlay.set(dstPath, { kind: 'symlink', ino: BigInt(st.ino ?? this.nextSynthIno++), version: Number(st.version ?? 1) + 1, mode: 0o777, target: st.target ?? '', updatedAtMs: this.timeMs })
          this.overlay.delete(srcPath)
          this.deleted.add(srcPath)
          this.deleted.delete(dstPath)
          this.#mutGen += 1
        } else {
          // A directory: apply what is staged, then let the vfs component move the subtree
          const code = this.flush() ?? this.drive.apply({ command: 'move', arguments: { from: srcPath, to: dstPath, overwrite: true } })
          if (code !== null) return err(P9_ERRNO.EIO)
        }
        for (const f of this.fids.values()) {
          if (f.orphanId !== undefined) continue
          if (f.path === srcPath) f.path = dstPath
          else if (st.kind === 'dir' && f.path.startsWith(srcPath + '/')) f.path = dstPath + f.path.slice(srcPath.length)
        }
        return encodeP9Message({ type: P9_TYPE.Rrenameat, tag: req.tag })
      }

      case P9_TYPE.Tunlinkat: {
        const dir = this.fids.get(req.dfid)
        if (!dir) return err(P9_ERRNO.ENOENT)
        const target = joinPath(dir.path, req.name)
        if (isSynth(target)) return err(P9_ERRNO.EROFS)
        const st = this.#stat(target)
        if (!st) return err(P9_ERRNO.ENOENT)
        const holders = [...this.fids.values()].filter(f => f.orphanId === undefined && f.open && f.path === target)
        if (holders.length > 0 && st.kind === 'file') {
          const o = this.overlay.get(target)
          const bytes = o !== undefined ? (o.bytes ?? new Uint8Array(0)).slice() : this.#committedBytes(target, st)
          const orphanId = this.nextOrphanId++
          this.orphans.set(orphanId, { bytes, mode: st.mode ?? 0o644, ino: BigInt(st.ino ?? this.nextSynthIno++), version: Number(st.version ?? 1), refCount: holders.length })
          for (const f of holders) f.orphanId = orphanId
        }
        this.overlay.delete(target)
        this.deleted.add(target)
        this.#mutGen += 1
        // Staged children of a removed directory go with it
        for (const p of [...this.overlay.keys()]) if (p.startsWith(target + '/')) this.overlay.delete(p)
        return encodeP9Message({ type: P9_TYPE.Runlinkat, tag: req.tag })
      }

      case P9_TYPE.Tclunk: {
        const f = this.fids.get(req.fid)
        if (f?.orphanId !== undefined) {
          const o = this.orphans.get(f.orphanId)
          if (o) {
            o.refCount -= 1
            if (o.refCount <= 0) {
              this.orphans.delete(f.orphanId)
              this.locks.delete(`orphan:${f.orphanId}`)
            }
          }
        }
        this.fids.delete(req.fid)
        return encodeP9Message({ type: P9_TYPE.Rclunk, tag: req.tag })
      }

      default:
        return err(P9_ERRNO.EOPNOTSUPP)
    }
  }
}
