//! Coherent `9P2000.L` bridge over Chronolog's `chronolog/vfs` + `SnapshotHandle` + `MicroNixLayerRegistry`.
//!
//! Features:
//! - Staged per-quantum write-batching overlay (flushed atomically as one multi-update Chronolog
//!   transaction on `Tfsync` / `flush()` / threshold / VM yield, avoiding per-Twrite sync overhead)
//! - Full POSIX surface: `Trenameat`, `Tsymlink`, `Tlink`, `Tlock`/`Tgetlock`, open-unlinked inode retention
//! - Plan 9 synthetic `/chronolog` control tree (zero custom kernel drivers):
//!     /chronolog/utc            - explicit external UTC wall-clock (`<epochSec> <iso>\n`)
//!     /chronolog/intent         - current `{ logId, intentId, stateRoot }`
//!     /chronolog/effects/submit - host effect release bridge (`app.effects()` / `onEffectSubmit`)
//!     /chronolog/secrets/sign   - host-mediated ML-DSA-65 signing proxy (keys never enter VM RAM)
//!     /chronolog/proc/spawn     - child Chronolog topic/process spawn bridge
//!     /chronolog/log/query      - read-only query of any topic in this log
//!     /chronolog/db/query       - one read-only SQL statement against a `chronolog/sql` topic
//!     /chronolog/db/exec        - an atomic, signed SQL transaction (dry-run first, so a bad
//!                                 statement never becomes an operation)
//!     /chronolog/db/sql         - either, chosen by the statement (the `chronolog sql` shell); with
//!                                 `format` it answers text: a status line, then rendered rows
//!   Request files are RPCs per open file: write a JSON request (any number of writes), then read
//!   the answer, which starts wherever the first read starts (offset 0 after a seek, or right after
//!   the request for a shell's `exec 3<>file`). A request written and closed unread still runs.
//! - Complete `exportState()` / `restoreState()` for mid-open-fd `MachineCheckpoint` CAS snapshots

import { signMLDSA65Sync } from '@chronolog/crypto'
import { DEFAULT_SQL_TOPIC, isSqlTopic, renderRows, ROW_FORMATS, sqlExec, sqlQuery, sqlRun } from '../../os-runtime/src/db.mjs'
import { GuestEffectError, guestEffectsBound, submitGuestEffect } from '../../os-runtime/src/effects.mjs'
import { bytesToHex, decodeUtf8, hexToBytes, rangeBytes, sha256Sync, toBase64, utf8 } from '../../os-runtime/src/bytes.mjs'
import { decodeP9Message, encodeP9Message, P9_ERRNO, P9_QID_TYPE, P9_TYPE } from './protocol.mjs'

const SYNTH_DIRS = new Set([
  '/chronolog',
  '/chronolog/effects',
  '/chronolog/secrets',
  '/chronolog/proc',
  '/chronolog/log',
  '/chronolog/db',
  '/chronolog/ipc',
  '/chronolog/vm',
])

const SYNTH_FILES = new Set([
  '/chronolog/utc',
  '/chronolog/intent',
  '/chronolog/effects/submit',
  '/chronolog/secrets/sign',
  '/chronolog/proc/spawn',
  '/chronolog/log/query',
  '/chronolog/db/query',
  '/chronolog/db/exec',
  '/chronolog/db/sql',
  '/chronolog/ipc/push',
  '/chronolog/ipc/take',
  '/chronolog/ipc/done',
  '/chronolog/ipc/send',
  '/chronolog/ipc/recv',
  '/chronolog/vm/request',
  '/chronolog/vm/result',
  '/chronolog/svc/offer',
  '/chronolog/svc/withdraw',
  '/chronolog/svc/list',
])

const SYNTH_CHILDREN = Object.freeze({
  '/chronolog': ['utc', 'intent', 'effects', 'secrets', 'proc', 'log', 'db', 'ipc', 'vm', 'svc'],
  '/chronolog/effects': ['submit'],
  '/chronolog/secrets': ['sign'],
  '/chronolog/proc': ['spawn'],
  '/chronolog/log': ['query'],
  '/chronolog/db': ['query', 'exec', 'sql'],
  '/chronolog/ipc': ['push', 'take', 'done', 'send', 'recv'],
  '/chronolog/vm': ['request', 'result'],
  '/chronolog/svc': ['list', 'offer', 'withdraw'],
})

const DB_ACCESS = new Set(['readwrite', 'readonly', 'off'])

/** One JSON line: BigInts become numbers when exact (else strings), bytes become hex. */
function jsonReply(value) {
  const text = JSON.stringify(value, (_k, v) => {
    if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString()
    if (v instanceof Uint8Array) return bytesToHex(v)
    return v
  })
  return utf8(`${text}\n`)
}

function errorReply(code, error) {
  return jsonReply({ ok: false, code, error })
}

function joinPath(base, name) {
  if (name === '' || name === '.') return base
  if (name === '..') {
    if (base === '/') return '/'
    const idx = base.lastIndexOf('/')
    return idx <= 0 ? '/' : base.slice(0, idx)
  }
  return base === '/' ? `/${name}` : `${base}/${name}`
}

function parentDir(path) {
  if (path === '/') return '/'
  const idx = path.lastIndexOf('/')
  return idx <= 0 ? '/' : path.slice(0, idx)
}

function qidOf(entry) {
  return {
    type: entry.kind === 'dir' ? P9_QID_TYPE.DIR : entry.kind === 'symlink' ? P9_QID_TYPE.SYMLINK : P9_QID_TYPE.FILE,
    version: Number(entry.version ?? 1) >>> 0,
    path: BigInt(entry.ino ?? 1),
  }
}

function synthIno(path) {
  const h = sha256Sync(utf8(`chronolog-synth:${path}`))
  const dv = new DataView(h.buffer, h.byteOffset, 8)
  return 0x7000_0000_0000_0000n | (dv.getBigUint64(0, true) & 0x0fff_ffff_ffff_ffffn)
}

/**
 * The mode a guest sees for a drive entry outside the homes (`driveOwner`). The drive keeps no Unix
 * owners (it reports uid 0) and who may write is the log's writer policy, so every account of every
 * machine may read and write every file: write (and search) bits are granted to all; the stored
 * mode keeps the executable bits and `chmod` still records them. Read-only layers and synthetic
 * files keep theirs.
 */
function guestMode(kind, mode, writable) {
  if (!writable) return mode
  if (kind === 'dir') return mode | 0o777
  if (kind === 'symlink') return mode
  return mode | 0o666
}

/** The shared group every machine user is in (packages/vm machine-host `SHARED_GID`). */
const SHARED_GID = 1000

/**
 * Who owns a drive path when the machine's users have homes on the drive (`homes`: user name ->
 * uid): `/home/<user>` and everything under it is that user's and `/home` root's, under their
 * stored modes (`strict`), so Linux refuses a write into someone else's home; everything else is
 * root's and open to all (`guestMode`). The same rule as the vm machine host's `driveOwner`.
 */
function driveOwner(path, homes) {
  if (path === '/home') return { uid: 0, gid: 0, strict: true }
  if (path.startsWith('/home/')) {
    const uid = homes.get(path.slice(6).split('/', 1)[0])
    return uid === undefined ? { uid: 0, gid: 0, strict: true } : { uid, gid: SHARED_GID, strict: true }
  }
  return { uid: 0, gid: 0, strict: false }
}

function isSynthPath(path) {
  return path === '/chronolog' || path.startsWith('/chronolog/')
}

function applyRangeBytes(existing, offset, chunk) {
  const end = offset + chunk.byteLength
  const out = new Uint8Array(Math.max(existing.byteLength, end))
  out.set(existing, 0)
  out.set(chunk, offset)
  return out
}

export class Virtio9pVfsBridge {
  #app
  #homes
  /** Shared-machine commands this device started for its guest, by request id, until read. */
  #vmRuns = new Map()
  #vfsTopic
  #layers
  #batchWrites
  #flushThresholdBytes
  #conflictPolicy
  #now
  #intentId
  #allowSecretSign
  #secretSigner
  #onEffectSubmit
  #onSpawnChild
  #inbox = null
  #liveControls = true
  /** `port => { stream, initialBytes }`: a connection into the guest (the machine's), for the services it offers. */
  #connectGuestPort = null
  /** The services this machine offers: name -> `offerService` handle. */
  #services = new Map()
  #dbTopic
  #dbAccess
  #fids = new Map()
  #readSet = new Map()
  #orphans = new Map()
  #locks = new Map()
  #overlayFiles = new Map()
  #overlayDeleted = new Set()
  #stagedBytes = 0
  #nextSynthIno = 1_000_000n
  #nextOrphanId = 1
  #flushCount = 0
  #committedTreeRoot = undefined
  #committedStatCache = new Map()
  #committedReaddirCache = new Map()

  constructor({
    app,
    vfsTopic = 'vfs',
    layers = null,
    batchWrites = true,
    flushThresholdBytes = 512 * 1024,
    conflictPolicy = 'conflict-fork',
    now = () => Date.now(),
    intentId = null,
    allowSecretSign = true,
    secretSigner = null,
    onEffectSubmit = null,
    onSpawnChild = null,
    db = {},
    liveControls = true,
    homes = null,
    connectGuestPort = null,
  }) {
    this.#connectGuestPort = connectGuestPort
    this.#homes = typeof homes === 'function' ? homes : homes instanceof Map ? () => homes : null
    this.#app = app
    this.#vfsTopic = vfsTopic
    this.#layers = layers
    this.#batchWrites = batchWrites
    this.#flushThresholdBytes = flushThresholdBytes
    this.#conflictPolicy = conflictPolicy
    this.#now = now
    this.#intentId = intentId
    this.#allowSecretSign = allowSecretSign
    this.#secretSigner = secretSigner
    this.#onEffectSubmit = onEffectSubmit
    this.#onSpawnChild = onSpawnChild
    this.#liveControls = liveControls
    this.#dbTopic = db.topic ?? DEFAULT_SQL_TOPIC
    this.#dbAccess = db.access ?? 'readwrite'
    if (!DB_ACCESS.has(this.#dbAccess)) throw new Error(`P9_BRIDGE_BAD_DB_ACCESS:${this.#dbAccess}`)
    if (!isSqlTopic(this.#dbTopic)) throw new Error(`P9_BRIDGE_BAD_DB_TOPIC:${this.#dbTopic}`)
  }

  /** Recorded `{ [path]: pageRoot }` read-set from all 9P reads during this execution quantum. */
  get basedOnReads() {
    return Object.fromEntries(this.#readSet.entries())
  }

  /** Number of staged dirty paths currently buffered in the per-quantum VFS overlay. */
  get dirtyCount() {
    return this.#overlayFiles.size + this.#overlayDeleted.size
  }

  /** Total atomic Chronolog transactions flushed so far (useful for batching benchmarks). */
  get flushCount() {
    return this.#flushCount
  }

  clearReadSet() {
    this.#readSet.clear()
  }

  /** Export complete host-side 9P bridge state (open fids, readSet, unlinked orphans, staged overlay) for `MachineCheckpoint`. */
  exportState() {
    const fids = []
    for (const [fid, rec] of this.#fids.entries()) {
      fids.push({
        fid,
        path: rec.path,
        open: Boolean(rec.open),
        orphanId: rec.orphanId ?? null,
        synthRespHex: rec.synthResp ? bytesToHex(rec.synthResp) : null,
        synthReqHex: rec.synthReq ? bytesToHex(rec.synthReq) : null,
        synthRespBase: rec.synthRespBase ?? 0,
      })
    }
    const orphans = []
    for (const [id, o] of this.#orphans.entries()) {
      orphans.push({
        id,
        bytesHex: bytesToHex(o.bytes),
        mode: o.mode,
        ino: o.ino.toString(),
        version: o.version,
        refCount: o.refCount,
      })
    }
    const overlayFiles = []
    for (const [path, o] of this.#overlayFiles.entries()) {
      overlayFiles.push({
        path,
        kind: o.kind,
        mode: o.mode,
        ino: o.ino.toString(),
        version: o.version,
        target: o.target ?? null,
        bytesHex: o.bytes ? bytesToHex(o.bytes) : null,
        updatedAtMs: o.updatedAtMs ?? 0,
      })
    }
    return {
      format: 'chronolog-9p-bridge-state/v1',
      fids,
      readSet: [...this.#readSet.entries()],
      orphans,
      overlayFiles,
      overlayDeleted: [...this.#overlayDeleted],
      locks: [...this.#locks.entries()],
      nextSynthIno: this.#nextSynthIno.toString(),
      nextOrphanId: this.#nextOrphanId,
    }
  }

  /** Restore host-side 9P bridge state from a `MachineCheckpoint` (preserves open fids, orphans, and staged overlay!). */
  restoreState(state) {
    if (!state || state.format !== 'chronolog-9p-bridge-state/v1') {
      throw new Error('P9_BRIDGE_BAD_SNAPSHOT_STATE')
    }
    this.#fids.clear()
    for (const f of state.fids ?? []) {
      this.#fids.set(f.fid, {
        path: f.path,
        open: Boolean(f.open),
        ...(f.orphanId !== null && f.orphanId !== undefined ? { orphanId: f.orphanId } : {}),
        ...(f.synthRespHex ? { synthResp: hexToBytes(f.synthRespHex) } : {}),
        ...(f.synthReqHex ? { synthReq: hexToBytes(f.synthReqHex) } : {}),
        ...(f.synthRespBase ? { synthRespBase: f.synthRespBase } : {}),
      })
    }
    this.#readSet = new Map(state.readSet ?? [])
    this.#orphans.clear()
    for (const o of state.orphans ?? []) {
      this.#orphans.set(o.id, {
        bytes: hexToBytes(o.bytesHex),
        mode: o.mode,
        ino: BigInt(o.ino),
        version: o.version,
        refCount: o.refCount,
      })
    }
    this.#overlayFiles.clear()
    this.#stagedBytes = 0
    for (const o of state.overlayFiles ?? []) {
      const bytes = o.bytesHex !== null && o.bytesHex !== undefined ? hexToBytes(o.bytesHex) : null
      if (bytes) this.#stagedBytes += bytes.byteLength
      this.#overlayFiles.set(o.path, {
        kind: o.kind,
        mode: o.mode,
        ino: BigInt(o.ino),
        version: o.version,
        ...(o.target !== null && o.target !== undefined ? { target: o.target } : {}),
        ...(bytes !== null ? { bytes } : {}),
        updatedAtMs: o.updatedAtMs ?? 0,
      })
    }
    this.#overlayDeleted = new Set(state.overlayDeleted ?? [])
    this.#locks = new Map(state.locks ?? [])
    this.#nextSynthIno = BigInt(state.nextSynthIno ?? '1000000')
    this.#nextOrphanId = Number(state.nextOrphanId ?? 1)
  }

  /** Flush all staged writes in the per-quantum VFS overlay atomically as ONE Chronolog transaction. */
  async flush() {
    if (this.#overlayFiles.size === 0 && this.#overlayDeleted.size === 0) {
      return { flushed: 0, ok: true }
    }

    const updates = []
    const attachReads = this.#conflictPolicy === 'strict' && this.#readSet.size > 0
      ? { basedOnReads: this.basedOnReads }
      : {}

    // 1. Apply deletions first (longest paths first so child files delete before parent dirs)
    const deletedPaths = [...this.#overlayDeleted].sort((a, b) => b.length - a.length)
    for (const path of deletedPaths) {
      if (this.#overlayFiles.has(path)) continue
      const committed = await this.#statCommitted(path, { recordRead: false })
      if (!committed) continue
      updates.push({
        topic: this.#vfsTopic,
        input: { command: 'delete', arguments: { path } },
      })
    }

    // 2. Apply directories (shortest paths first), then symlinks, then files
    const entries = [...this.#overlayFiles.entries()]
    const dirs = entries.filter(([, e]) => e.kind === 'dir').sort(([a], [b]) => a.length - b.length)
    const symlinks = entries.filter(([, e]) => e.kind === 'symlink').sort(([a], [b]) => a.localeCompare(b))
    const files = entries.filter(([, e]) => e.kind === 'file').sort(([a], [b]) => a.localeCompare(b))

    for (const [path, e] of dirs) {
      updates.push({
        topic: this.#vfsTopic,
        input: { command: 'mkdir', arguments: { path, mode: e.mode ?? 0o755 } },
      })
    }
    for (const [path, e] of symlinks) {
      updates.push({
        topic: this.#vfsTopic,
        input: { command: 'symlink', arguments: { path, target: e.target ?? '', mode: e.mode ?? 0o777 } },
      })
    }
    for (const [path, e] of files) {
      updates.push({
        topic: this.#vfsTopic,
        input: {
          command: 'writeFile',
          arguments: {
            path,
            base64: toBase64(e.bytes ?? new Uint8Array(0)),
            mode: e.mode ?? 0o644,
            ...attachReads,
          },
        },
      })
    }

    if (updates.length === 0) {
      this.#overlayFiles.clear()
      this.#overlayDeleted.clear()
      this.#stagedBytes = 0
      return { flushed: 0, ok: true }
    }

    const sub = await this.#app.submit({ updates })
    await this.#app.sync()
    const mat = await sub.finalized()
    if (mat.outcome !== 'accepted') {
      return { flushed: 0, ok: false, rejectionCode: mat.rejectionCode ?? 'vfs:flush_rejected' }
    }

    this.#flushCount += 1
    const flushedPaths = files.map(([p]) => p)
    this.#overlayFiles.clear()
    this.#overlayDeleted.clear()
    this.#stagedBytes = 0

    // Refresh readSet roots for flushed files so subsequent strict reads stay coherent
    for (const p of flushedPaths) {
      await this.#statCommitted(p, { recordRead: true, overwriteRead: true })
    }
    return { flushed: updates.length, ok: true, factId: mat.opId }
  }

  async #maybeAutoFlush() {
    if (!this.#batchWrites || this.#stagedBytes >= this.#flushThresholdBytes) {
      const res = await this.flush()
      if (!res.ok) return false
    }
    return true
  }

  #statSynth(path) {
    if (SYNTH_DIRS.has(path)) {
      return { kind: 'dir', ino: synthIno(path), version: 1, mode: 0o555, size: 0, updatedAtMs: this.#now(), synthetic: true }
    }
    if (SYNTH_FILES.has(path)) {
      const isReadOnly = path === '/chronolog/utc' || path === '/chronolog/intent'
      let size = 4096
      if (path === '/chronolog/utc') {
        size = utf8(this.#renderUtcPayload()).byteLength
      } else if (path === '/chronolog/intent') {
        size = utf8(this.#renderIntentPayload()).byteLength
      }
      return {
        kind: 'file',
        ino: synthIno(path),
        version: 1,
        mode: isReadOnly ? 0o444 : 0o666,
        size,
        updatedAtMs: this.#now(),
        synthetic: true,
      }
    }
    return null
  }

  #renderUtcPayload() {
    const ms = this.#now()
    const sec = Math.floor(ms / 1000)
    return `${sec} ${new Date(ms).toISOString()}\n`
  }

  #renderIntentPayload() {
    const stateRoot = this.#app.revision?.stateRoot ?? this.#app.session?.computeStateRoot?.() ?? ''
    return `${JSON.stringify({
      logId: this.#app.logId,
      intentId: this.#intentId ?? `${this.#app.logId}:${stateRoot.slice(0, 16)}`,
      stateRoot,
    })}\n`
  }

  /** Run one control-file request (the JSON a guest wrote to it) and return the answer bytes. */
  async #answerSynthRequest(path, data) {
    const text = decodeUtf8(data).trim()
    // A machine run as a fold (deterministic, replayed by every follower) answers only from the
    // state it folds against: nothing that signs, sends, or reads the live log
    if (!this.#liveControls && path !== '/chronolog/log/query') {
      return errorReply('NOT_IN_A_FOLD', `${path} reaches outside the machine; a folded machine reads the drive and the log as of its command`)
    }
    if (path === '/chronolog/secrets/sign') {
      if (!this.#allowSecretSign) return errorReply('SECRET_SIGN_FORBIDDEN', 'signing is turned off for this machine')
      let msgBytes
      let purpose = 'guest-request'
      try {
        const parsed = JSON.parse(text)
        if (typeof parsed.messageHex === 'string') {
          msgBytes = hexToBytes(parsed.messageHex)
        } else if (typeof parsed.message === 'string') {
          msgBytes = utf8(parsed.message)
        } else {
          msgBytes = data
        }
        if (typeof parsed.purpose === 'string') purpose = parsed.purpose
      } catch {
        msgBytes = data
      }
      if (this.#secretSigner) {
        const res = await this.#secretSigner({ message: msgBytes, purpose })
        return jsonReply({ ok: true, ...res })
      }
      const id = this.#app.identity
      if (!id?.signingSeed || !id?.publicKeyHex) {
        return errorReply('HOST_SIGNING_IDENTITY_UNAVAILABLE', 'the host has no signing identity')
      }
      // Domain-separate guest-mediated signatures so guests can never forge raw Chronolog protocol facts!
      const domainPrefix = utf8(`chronolog/guest-sign/v1:${purpose}:`)
      const framed = new Uint8Array(domainPrefix.byteLength + msgBytes.byteLength)
      framed.set(domainPrefix, 0)
      framed.set(msgBytes, domainPrefix.byteLength)
      const sig = signMLDSA65Sync(id.signingSeed, framed)
      return jsonReply({
        ok: true,
        algorithm: 'ml-dsa-65',
        purpose,
        publicKeyHex: id.publicKeyHex,
        signatureHex: bytesToHex(sig),
      })
    }

    let req
    try {
      req = JSON.parse(text)
    } catch {
      return errorReply('INVALID_JSON', `${path} takes one JSON object`)
    }
    if (req === null || typeof req !== 'object' || Array.isArray(req)) {
      return errorReply('INVALID_JSON', `${path} takes one JSON object`)
    }

    if (path === '/chronolog/effects/submit') {
      if (this.#onEffectSubmit) return jsonReply(await this.#onEffectSubmit(req))
      // Staged files go to the log first, so an effect that names one refers to durable bytes
      await this.flush()
      if (!(await guestEffectsBound(this.#app))) {
        return errorReply('EFFECTS_NOT_BOUND', 'this machine has no effects: bind them with bindGuestEffects(app, { destinations })')
      }
      const destination = String(req.destination ?? '')
      if (!destination) return errorReply('EFFECT_INVALID', 'an effect needs a destination')
      // The request's name: the guest's own `requestId`, else the request's bytes (a retried
      // write of the same request is the same effect, released once)
      const operationId = typeof req.requestId === 'string' && /^[A-Za-z0-9_.:#-]{1,100}$/u.test(req.requestId)
        ? `guest-fx:${req.requestId}`
        : `guest-fx:${bytesToHex(sha256Sync(utf8(text)))}`
      try {
        const { effectId, result } = await submitGuestEffect(this.#app, { operationId, destination, payload: req.payload ?? null })
        return jsonReply({ ok: result.kind === 'released', kind: result.kind, effectId, releaseId: result.release?.id ?? null, reason: result.reason ?? null })
      } catch (e) {
        if (e instanceof GuestEffectError) return errorReply(e.code, e.message)
        throw e
      }
    }

    if (path === '/chronolog/proc/spawn') {
      if (!this.#onSpawnChild) return errorReply('SPAWN_HANDLER_NOT_CONFIGURED', 'this machine cannot spawn children')
      return jsonReply(await this.#onSpawnChild(req))
    }

    // Reads below see the guest's own writes: staged files go to the log first.
    if (path === '/chronolog/log/query') {
      await this.#flushForRead()
      try {
        const value = await this.#app.query(String(req.topic ?? this.#vfsTopic), req.query ?? null)
        return jsonReply({ ok: true, value })
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        return errorReply(message.includes('UNKNOWN_TOPIC') ? 'UNKNOWN_TOPIC' : 'QUERY_FAILED', message)
      }
    }

    if (path.startsWith('/chronolog/db/')) return this.#answerSql(path, req)
    if (path.startsWith('/chronolog/ipc/')) return this.#answerIpc(path, req)
    if (path.startsWith('/chronolog/vm/')) return this.#answerVm(path, req)
    if (path.startsWith('/chronolog/svc/')) return this.#answerSvc(path, req)

    return null
  }

  /** Queues (`queue/<name>` topics) and live channels (`ipc/<name>` signals); see `packages/vm/src/ipc.mjs`. */
  async #answerIpc(path, req) {
    const ipc = await import('../../vm/src/ipc.mjs')
    try {
      if (path === '/chronolog/ipc/push') return jsonReply(await ipc.queuePush(this.#app, String(req.queue ?? ''), req.data ?? null))
      if (path === '/chronolog/ipc/take') {
        const item = await ipc.queueTake(this.#app, String(req.queue ?? ''), {
          ...(Number.isSafeInteger(req.leaseMs) ? { leaseMs: req.leaseMs } : {}),
          ...(typeof req.requestId === 'string' && /^[A-Za-z0-9_.:#-]{1,100}$/u.test(req.requestId) ? { operationId: `guest-take:${req.requestId}` } : {}),
        })
        return jsonReply({ ok: true, item })
      }
      if (path === '/chronolog/ipc/done') return jsonReply(await ipc.queueDone(this.#app, String(req.queue ?? ''), Number(req.seq)))
      this.#inbox ??= new ipc.ChannelInbox(this.#app)
      if (path === '/chronolog/ipc/send') {
        return jsonReply(await this.#inbox.send(String(req.channel ?? ''), req.data ?? null, { to: typeof req.to === 'string' ? req.to : null }))
      }
      if (path === '/chronolog/ipc/recv') return jsonReply({ ok: true, ...this.#inbox.read(String(req.channel ?? ''), { max: Number(req.max) || 100 }) })
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      return errorReply(message.split(':')[0] || 'IPC_FAILED', message)
    }
    return null
  }

  /**
   * Services (`packages/vm/src/services.mjs`): `offer { name, port, description? }` offers a guest
   * port to the log's members by name, `withdraw { name }` ends it, `list` answers what is offered.
   * The guest reaches a service with `chronolog connect`, through its machine's host (vsock 2023).
   */
  async #answerSvc(path, req) {
    const services = await import('../../vm/src/services.mjs')
    const name = String(req.name ?? '')
    try {
      if (path === '/chronolog/svc/list') return jsonReply({ ok: true, services: await services.listServices(this.#app) })
      if (path === '/chronolog/svc/offer') {
        if (this.#connectGuestPort === null) return errorReply('SERVICE_NO_MACHINE', 'this share has no machine to serve from')
        const port = Number(req.port)
        await this.#services.get(name)?.stop()
        this.#services.delete(name)
        const handle = await services.offerService(this.#app, {
          name, port, ...(typeof req.description === 'string' ? { description: req.description } : {}),
          connect: () => this.#connectGuestPort(port),
        })
        this.#services.set(name, handle)
        return jsonReply({ ok: true, name, port })
      }
      if (path === '/chronolog/svc/withdraw') {
        const handle = this.#services.get(name)
        if (handle === undefined) return errorReply('SERVICE_NOT_OFFERED_HERE', `${name} is not offered by this machine`)
        this.#services.delete(name)
        await handle.stop()
        return jsonReply({ ok: true, name })
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      return errorReply(message.split(':')[0] || 'SERVICE_FAILED', message)
    }
    return null
  }

  /** Withdraw every service this machine offers (it is going away). */
  async stopServices() {
    const handles = [...this.#services.values()]
    this.#services.clear()
    await Promise.allSettled(handles.map(h => h.stop()))
  }

  /**
   * Shared machines (`vm/<name>`, `packages/vm/src/machines.mjs`): `request` starts a command on
   * one, as this device's member, and returns its id at once; `result` answers
   * `{ status: 'waiting' }` until it settled, then `{ status: 'done', exitCode, stdout, stderr }`.
   */
  async #answerVm(path, req) {
    const machines = await import('../../vm/src/machines.mjs')
    const name = String(req.name ?? '')
    try {
      if (path === '/chronolog/vm/request') {
        const operationId = `vm.${globalThis.crypto.randomUUID()}`
        const run = machines.runOnMachine(this.#app, {
          name,
          operationId,
          ...(Array.isArray(req.argv) ? { argv: req.argv.map(String) } : { cmd: String(req.cmd ?? '') }),
          ...(typeof req.stdin === 'string' ? { stdin: req.stdin } : {}),
          ...(typeof req.cwd === 'string' ? { cwd: req.cwd } : {}),
          ...(req.env && typeof req.env === 'object' ? { env: req.env } : {}),
          ...(Number.isSafeInteger(req.timeoutMs) ? { timeoutMs: req.timeoutMs } : {}),
          ...(Array.isArray(req.writes) ? { writes: req.writes.map(String) } : {}),
        }).catch(e => ({ operationId, result: null, code: e instanceof Error ? e.message : String(e) }))
        this.#vmRuns.set(operationId, run)
        return jsonReply({ ok: true, name, operationId })
      }
      if (path === '/chronolog/vm/result') {
        const operationId = String(req.operationId ?? '')
        const run = this.#vmRuns.get(operationId)
        if (run === undefined) return errorReply('VM_REQUEST_UNKNOWN', `no request ${operationId} on vm/${name}`)
        const done = await Promise.race([run, new Promise(r => setTimeout(r, 0, null))])
        if (done === null) return jsonReply({ ok: true, status: 'waiting' })
        this.#vmRuns.delete(operationId)
        if (done.result === null) return errorReply('VM_REJECTED', done.code ?? 'rejected')
        return jsonReply({ ok: true, status: 'done', ...done.result })
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      return errorReply(message.split(':')[0] || 'VM_FAILED', message)
    }
    return null
  }

  async #answerSql(path, req) {
    const text = path === '/chronolog/db/sql' && typeof req.format === 'string'
    const fail = (code, error) => (text ? utf8(`error ${code}\n${error}\n`) : errorReply(code, error))
    if (text && !ROW_FORMATS.includes(req.format)) return fail('sql:invalid', `unknown format ${req.format} (${ROW_FORMATS.join(', ')})`)
    if (this.#dbAccess === 'off') return fail('db:off', 'SQL is turned off for this machine')
    const topic = req.db === undefined || req.db === null ? this.#dbTopic : `db/${req.db}`
    if (!isSqlTopic(topic)) return fail('db:no_database', `${req.db} is not a database name`)
    const write = { topic, statements: req.statements, sql: req.sql, params: req.params, preconditions: req.preconditions, postconditions: req.postconditions, dryRun: req.dryRun === true }
    await this.#flushForRead()
    try {
      if (path === '/chronolog/db/query') return jsonReply({ ok: true, ...(await sqlQuery(this.#app, { topic, sql: req.sql, params: req.params ?? [] })) })
      if (path === '/chronolog/db/sql' && req.statements === undefined) {
        // A read-only machine still answers reads here.
        let res
        if (this.#dbAccess === 'readwrite') {
          res = await sqlRun(this.#app, { topic, sql: req.sql, params: req.params ?? [], dryRun: write.dryRun })
        } else {
          try {
            res = { kind: 'rows', ...(await sqlQuery(this.#app, { topic, sql: req.sql, params: req.params ?? [] })) }
          } catch (e) {
            if (e?.code === 'sql:not_read_only') return fail('db:read_only', 'SQL is read-only for this machine')
            throw e
          }
        }
        if (!text) return jsonReply({ ok: true, ...res })
        if (res.kind === 'rows') return utf8(`ok rows=${res.rows.length}\n${renderRows(res.columns, res.rows, req.format)}`)
        return utf8(`ok op=${res.opId ?? 'dry-run'} dbRoot=${res.dbRoot ?? ''}\n`)
      }
      if (path !== '/chronolog/db/exec' && path !== '/chronolog/db/sql') return null
      if (this.#dbAccess !== 'readwrite') return fail('db:read_only', 'SQL is read-only for this machine')
      const res = await sqlExec(this.#app, write)
      return text ? utf8(`ok op=${res.opId ?? 'dry-run'} dbRoot=${res.dbRoot ?? ''}\n`) : jsonReply({ ok: true, ...res })
    } catch (e) {
      if (e?.name === 'SqlError') return fail(e.code, e.message)
      throw e
    }
  }

  /** Flush staged writes before a read of the log; a rejected flush is the read's failure. */
  async #flushForRead() {
    if (this.dirtyCount === 0) return
    const res = await this.flush()
    if (!res.ok) throw new Error(`P9_FLUSH_REJECTED:${res.rejectionCode ?? 'unknown'}`)
  }

  /** Answer the request pending on a control-file fid, once: its answer stays readable on the fid. */
  async #settleSynthRequest(f, readOffset = 0) {
    if (!f.synthReq) return
    const request = f.synthReq
    delete f.synthReq
    f.synthRespBase = readOffset
    try {
      f.synthResp = (await this.#answerSynthRequest(f.path, request)) ?? errorReply('EROFS', `${f.path} takes no requests`)
    } catch (e) {
      // The guest reads why its request failed, not a bare EIO
      this.lastError = e
      this.onError?.(e)
      f.synthResp = errorReply(typeof e?.code === 'string' ? e.code : 'REQUEST_FAILED', e instanceof Error ? e.message : String(e))
    }
  }

  #syncCommittedCacheRoot(treeRoot) {
    if (treeRoot !== this.#committedTreeRoot) {
      this.#committedTreeRoot = treeRoot
      this.#committedStatCache.clear()
      this.#committedReaddirCache.clear()
    }
  }

  async #statCommitted(path, { recordRead = true, overwriteRead = false } = {}) {
    if (!path.startsWith('/nix/')) {
      const snap = await this.#app.readView()
      try {
        const vfsState = typeof snap.topic === 'function' ? await snap.topic(this.#vfsTopic) : undefined
        const treeRoot = vfsState === undefined ? Symbol('unknown') : (vfsState?.treeRoot ?? null)
        if (typeof treeRoot !== 'symbol') {
          this.#syncCommittedCacheRoot(treeRoot)
          if (treeRoot === null) {
            if (path === '/') return { kind: 'dir', ino: 1, version: 1, mode: 0o755 }
            return this.#layers?.stat(path) ?? null
          }
          if (this.#committedStatCache.has(path)) {
            const cached = this.#committedStatCache.get(path)
            if (cached !== null) {
              if (recordRead && cached.kind === 'file' && typeof cached.pageRoot === 'string') {
                if (overwriteRead || !this.#readSet.has(path)) this.#readSet.set(path, cached.pageRoot)
              }
              return cached
            }
            return this.#layers?.stat(path) ?? null
          }
          // Negative ancestor shortcut: if parent dir doesn't exist in committed VFS, child can't either!
          let anc = parentDir(path)
          while (anc !== '/' && anc !== path) {
            if (this.#committedStatCache.has(anc) && this.#committedStatCache.get(anc) === null) {
              this.#committedStatCache.set(path, null)
              return this.#layers?.stat(path) ?? null
            }
            anc = parentDir(anc)
          }
        }
        const entry = await snap.query(this.#vfsTopic, { query: 'stat', arguments: { path } })
        if (typeof treeRoot !== 'symbol') {
          this.#committedStatCache.set(path, entry ?? null)
        }
        if (entry !== null && entry !== undefined) {
          if (recordRead && entry.kind === 'file' && typeof entry.pageRoot === 'string') {
            if (overwriteRead || !this.#readSet.has(path)) {
              this.#readSet.set(path, entry.pageRoot)
            }
          }
          return entry
        }
      } finally {
        snap.release()
      }
    }
    return this.#layers?.stat(path) ?? null
  }

  async #stat(path) {
    if (isSynthPath(path)) return this.#statSynth(path)
    if (this.#overlayFiles.has(path)) {
      const o = this.#overlayFiles.get(path)
      return {
        kind: o.kind,
        ino: o.ino,
        version: o.version,
        mode: o.mode,
        size: o.bytes ? o.bytes.byteLength : 0,
        target: o.target,
        updatedAtMs: o.updatedAtMs,
      }
    }
    if (this.#overlayDeleted.has(path)) return null
    return this.#statCommitted(path)
  }

  async #readCommittedBytes(path, { recordRead = true } = {}) {
    const st = await this.#statCommitted(path, { recordRead })
    if (!st || st.kind !== 'file') return null
    if (st.readOnly === true && this.#layers) {
      return (await this.#layers.read(this.#app.cas, path, 0, Number(st.size ?? 0))) ?? new Uint8Array(0)
    }
    const snap = await this.#app.readView()
    try {
      const res = await snap.query(this.#vfsTopic, {
        query: 'readRange',
        arguments: { path, offset: 0, length: Number(st.size ?? 0) },
      })
      if (recordRead && res?.pageRoot && !this.#readSet.has(path)) this.#readSet.set(path, res.pageRoot)
      return rangeBytes(res)
    } finally {
      snap.release()
    }
  }

  async #ensureStagedFile(path) {
    if (this.#overlayFiles.has(path)) return this.#overlayFiles.get(path)
    const st = await this.#statCommitted(path, { recordRead: false })
    const bytes = st && st.kind === 'file' ? ((await this.#readCommittedBytes(path, { recordRead: false })) ?? new Uint8Array(0)) : new Uint8Array(0)
    const entry = {
      kind: 'file',
      ino: BigInt(st?.ino ?? this.#nextSynthIno++),
      version: Number(st?.version ?? 1),
      mode: st?.mode ?? 0o644,
      bytes,
      updatedAtMs: this.#now(),
    }
    this.#overlayFiles.set(path, entry)
    this.#overlayDeleted.delete(path)
    this.#stagedBytes += bytes.byteLength
    return entry
  }

  /**
   * Answer one raw binary `9P2000.L` request frame with its binary reply frame. Never throws: a failure behind the request (a log read or write that
   * failed) is the guest's `EIO` on that request, not a dead device.
   */
  async handleFrame(reqBytes) {
    const req = decodeP9Message(reqBytes)
    try {
      return await this.#handle(req)
    } catch (error) {
      this.lastError = error
      this.onError?.(error, req)
      return encodeP9Message({ type: P9_TYPE.Rlerror, tag: req.tag, ecode: P9_ERRNO.EIO })
    }
  }

  async #handle(req) {
    const err = ecode => encodeP9Message({ type: P9_TYPE.Rlerror, tag: req.tag, ecode })

    switch (req.type) {
      case P9_TYPE.Tversion:
        return encodeP9Message({ type: P9_TYPE.Rversion, tag: req.tag, msize: Math.min(req.msize, 65536), version: '9P2000.L' })

      case P9_TYPE.Tattach: {
        const root = (await this.#stat('/')) ?? { kind: 'dir', ino: 1, version: 1, mode: 0o755 }
        this.#fids.set(req.fid, { path: '/', open: false })
        return encodeP9Message({ type: P9_TYPE.Rattach, tag: req.tag, qid: qidOf(root) })
      }

      case P9_TYPE.Twalk: {
        const base = this.#fids.get(req.fid)
        if (!base) return err(P9_ERRNO.ENOENT)
        if (req.wnames.length === 0) {
          this.#fids.set(req.newfid, { ...base, open: false })
          if (base.orphanId !== undefined) {
            const o = this.#orphans.get(base.orphanId)
            if (o) o.refCount += 1
          }
          return encodeP9Message({ type: P9_TYPE.Rwalk, tag: req.tag, qids: [] })
        }
        let cur = base.path
        const qids = []
        for (let i = 0; i < req.wnames.length; i++) {
          const next = joinPath(cur, req.wnames[i])
          const st = await this.#stat(next)
          if (!st) {
            if (i === 0) return err(P9_ERRNO.ENOENT)
            break
          }
          qids.push(qidOf(st))
          cur = next
        }
        if (qids.length === req.wnames.length) {
          this.#fids.set(req.newfid, { path: cur, open: false })
        }
        return encodeP9Message({ type: P9_TYPE.Rwalk, tag: req.tag, qids })
      }

      case P9_TYPE.Tlopen: {
        const f = this.#fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        if (f.orphanId !== undefined) {
          const o = this.#orphans.get(f.orphanId)
          if (!o) return err(P9_ERRNO.ENOENT)
          f.open = true
          return encodeP9Message({ type: P9_TYPE.Rlopen, tag: req.tag, qid: qidOf({ kind: 'file', ino: o.ino, version: o.version }), iounit: 65536 })
        }
        const st = await this.#stat(f.path)
        if (!st) return err(P9_ERRNO.ENOENT)
        // O_TRUNC (0o1000)
        if ((req.flags & 0o1000) !== 0 && st.kind === 'file' && !isSynthPath(f.path)) {
          if (this.#layers?.isReadOnlyPath(f.path)) return err(P9_ERRNO.EROFS)
          const staged = await this.#ensureStagedFile(f.path)
          this.#stagedBytes = Math.max(0, this.#stagedBytes - staged.bytes.byteLength)
          staged.bytes = new Uint8Array(0)
          staged.version += 1
          staged.updatedAtMs = this.#now()
          if (!(await this.#maybeAutoFlush())) return err(P9_ERRNO.EIO)
        }
        f.open = true
        return encodeP9Message({ type: P9_TYPE.Rlopen, tag: req.tag, qid: qidOf(st), iounit: 65536 })
      }

      case P9_TYPE.Tlcreate: {
        const dir = this.#fids.get(req.fid)
        if (!dir) return err(P9_ERRNO.ENOENT)
        const target = joinPath(dir.path, req.name)
        if (isSynthPath(target) || this.#layers?.isReadOnlyPath(target)) return err(P9_ERRNO.EROFS)
        const entry = {
          kind: 'file',
          ino: this.#nextSynthIno++,
          version: 1,
          mode: (req.mode ?? 0o644) & 0o7777,
          bytes: new Uint8Array(0),
          updatedAtMs: this.#now(),
        }
        this.#overlayFiles.set(target, entry)
        this.#overlayDeleted.delete(target)
        if (!(await this.#maybeAutoFlush())) return err(P9_ERRNO.EIO)
        const st = await this.#stat(target)
        this.#fids.set(req.fid, { path: target, open: true })
        return encodeP9Message({ type: P9_TYPE.Rlcreate, tag: req.tag, qid: qidOf(st ?? entry), iounit: 65536 })
      }

      case P9_TYPE.Tread: {
        const f = this.#fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        const offset = Number(req.offset)

        // Open-unlinked orphan file
        if (f.orphanId !== undefined) {
          const o = this.#orphans.get(f.orphanId)
          if (!o) return err(P9_ERRNO.ENOENT)
          const slice = o.bytes.subarray(Math.min(offset, o.bytes.byteLength), Math.min(offset + req.count, o.bytes.byteLength))
          return encodeP9Message({ type: P9_TYPE.Rread, tag: req.tag, data: slice.slice() })
        }

        // Synthetic `/chronolog/...` control files
        if (isSynthPath(f.path)) {
          if (SYNTH_DIRS.has(f.path)) return err(P9_ERRNO.EISDIR)
          let payload
          if (f.path === '/chronolog/utc') payload = utf8(this.#renderUtcPayload())
          else if (f.path === '/chronolog/intent') payload = utf8(this.#renderIntentPayload())
          else {
            await this.#settleSynthRequest(f, offset)
            payload = f.synthResp ?? new Uint8Array(0)
          }
          // The answer starts where its first read started (see the header).
          const at = Math.max(0, offset - (f.synthRespBase ?? 0))
          const slice = payload.subarray(Math.min(at, payload.byteLength), Math.min(at + req.count, payload.byteLength))
          return encodeP9Message({ type: P9_TYPE.Rread, tag: req.tag, data: slice.slice() })
        }

        // Staged overlay file
        if (this.#overlayFiles.has(f.path)) {
          const o = this.#overlayFiles.get(f.path)
          if (o.kind === 'dir') return err(P9_ERRNO.EISDIR)
          const bytes = o.bytes ?? new Uint8Array(0)
          const slice = bytes.subarray(Math.min(offset, bytes.byteLength), Math.min(offset + req.count, bytes.byteLength))
          return encodeP9Message({ type: P9_TYPE.Rread, tag: req.tag, data: slice.slice() })
        }
        if (this.#overlayDeleted.has(f.path)) return err(P9_ERRNO.ENOENT)

        const st = await this.#statCommitted(f.path)
        if (!st) return err(P9_ERRNO.ENOENT)
        if (st.kind === 'dir') return err(P9_ERRNO.EISDIR)
        if (st.readOnly === true && this.#layers) {
          const data = await this.#layers.read(this.#app.cas, f.path, offset, req.count)
          return encodeP9Message({ type: P9_TYPE.Rread, tag: req.tag, data: data ?? new Uint8Array(0) })
        }
        const snap = await this.#app.readView()
        try {
          const avail = Math.max(0, Number(st.size ?? 0) - offset)
          const length = Math.min(req.count, avail)
          const res = await snap.query(this.#vfsTopic, {
            query: 'readRange',
            arguments: { path: f.path, offset, length },
          })
          if (res?.pageRoot) this.#readSet.set(f.path, res.pageRoot)
          return encodeP9Message({ type: P9_TYPE.Rread, tag: req.tag, data: rangeBytes(res) })
        } finally {
          snap.release()
        }
      }

      case P9_TYPE.Twrite: {
        const f = this.#fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        const offset = Number(req.offset)

        // Open-unlinked orphan file write
        if (f.orphanId !== undefined) {
          const o = this.#orphans.get(f.orphanId)
          if (!o) return err(P9_ERRNO.ENOENT)
          o.bytes = applyRangeBytes(o.bytes, offset, req.data)
          o.version += 1
          return encodeP9Message({ type: P9_TYPE.Rwrite, tag: req.tag, count: req.data.byteLength })
        }

        // Synthetic `/chronolog/...` RPC write
        if (isSynthPath(f.path)) {
          if (f.path === '/chronolog/utc' || f.path === '/chronolog/intent' || SYNTH_DIRS.has(f.path)) {
            return err(P9_ERRNO.EROFS)
          }
          // A write at offset 0 starts a new request; later offsets continue it (the kernel splits
          // a large write into msize chunks). It runs at the next read of this fid, or at clunk.
          if (offset === 0) {
            delete f.synthResp
            delete f.synthRespBase
          }
          f.synthReq = applyRangeBytes(offset === 0 ? new Uint8Array(0) : (f.synthReq ?? new Uint8Array(0)), offset, req.data)
          return encodeP9Message({ type: P9_TYPE.Rwrite, tag: req.tag, count: req.data.byteLength })
        }

        if (this.#layers?.isReadOnlyPath(f.path)) return err(P9_ERRNO.EROFS)

        const staged = await this.#ensureStagedFile(f.path)
        const prevLen = staged.bytes.byteLength
        staged.bytes = applyRangeBytes(staged.bytes, offset, req.data)
        staged.version += 1
        staged.updatedAtMs = this.#now()
        this.#stagedBytes += Math.max(0, staged.bytes.byteLength - prevLen) + req.data.byteLength

        if (!(await this.#maybeAutoFlush())) return err(P9_ERRNO.EIO)
        return encodeP9Message({ type: P9_TYPE.Rwrite, tag: req.tag, count: req.data.byteLength })
      }

      case P9_TYPE.Tgetattr: {
        const f = this.#fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        if (f.orphanId !== undefined) {
          const o = this.#orphans.get(f.orphanId)
          if (!o) return err(P9_ERRNO.ENOENT)
          return encodeP9Message({
            type: P9_TYPE.Rgetattr,
            tag: req.tag,
            qid: qidOf({ kind: 'file', ino: o.ino, version: o.version }),
            mode: 0o100000 | guestMode('file', o.mode & 0o7777, true),
            nlink: 0n,
            size: BigInt(o.bytes.byteLength),
            mtimeSec: BigInt(Math.floor(this.#now() / 1000)),
          })
        }
        const st = await this.#stat(f.path)
        if (!st) return err(P9_ERRNO.ENOENT)
        const modeType = st.kind === 'dir' ? 0o040000 : st.kind === 'symlink' ? 0o120000 : 0o100000
        const size = isSynthPath(f.path) && f.synthResp ? f.synthResp.byteLength : Number(st.size ?? 0)
        const stored = st.mode ?? (st.kind === 'dir' ? 0o755 : 0o644)
        const homes = this.#homes?.() ?? null
        const owner = homes ? driveOwner(f.path, homes) : { uid: 0, gid: 0, strict: false }
        return encodeP9Message({
          type: P9_TYPE.Rgetattr,
          tag: req.tag,
          qid: qidOf(st),
          mode: modeType | (owner.strict ? stored & 0o7777 : guestMode(st.kind, stored, !isSynthPath(f.path) && !this.#layers?.isReadOnlyPath(f.path))),
          uid: owner.uid,
          gid: owner.gid,
          size: BigInt(size),
          mtimeSec: BigInt(Math.floor((st.updatedAtMs ?? 0) / 1000)),
        })
      }

      case P9_TYPE.Tsetattr: {
        const f = this.#fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        if (f.orphanId !== undefined) {
          const o = this.#orphans.get(f.orphanId)
          if (!o) return err(P9_ERRNO.ENOENT)
          if ((req.valid & 0x08) !== 0) {
            const sz = Number(req.size)
            const next = new Uint8Array(sz)
            next.set(o.bytes.subarray(0, Math.min(sz, o.bytes.byteLength)), 0)
            o.bytes = next
          }
          if ((req.valid & 0x01) !== 0) o.mode = req.mode & 0o7777
          o.version += 1
          return encodeP9Message({ type: P9_TYPE.Rsetattr, tag: req.tag })
        }
        if (isSynthPath(f.path)) {
          return encodeP9Message({ type: P9_TYPE.Rsetattr, tag: req.tag })
        }
        if (this.#layers?.isReadOnlyPath(f.path)) return err(P9_ERRNO.EROFS)
        const st = await this.#stat(f.path)
        if (!st) return err(P9_ERRNO.ENOENT)
        if (st.kind === 'file') {
          const staged = await this.#ensureStagedFile(f.path)
          if ((req.valid & 0x08) !== 0) {
            const sz = Number(req.size)
            const next = new Uint8Array(sz)
            next.set(staged.bytes.subarray(0, Math.min(sz, staged.bytes.byteLength)), 0)
            staged.bytes = next
          }
          if ((req.valid & 0x01) !== 0) staged.mode = req.mode & 0o7777
          staged.version += 1
          staged.updatedAtMs = this.#now()
          if (!(await this.#maybeAutoFlush())) return err(P9_ERRNO.EIO)
        } else if ((req.valid & 0x01) !== 0) {
          if (this.#overlayFiles.has(f.path)) {
            const stagedDir = this.#overlayFiles.get(f.path)
            stagedDir.mode = req.mode & 0o7777
            stagedDir.version += 1
            stagedDir.updatedAtMs = this.#now()
            if (!(await this.#maybeAutoFlush())) return err(P9_ERRNO.EIO)
          } else {
            const sub = await this.#app.submit({
              updates: [{ topic: this.#vfsTopic, input: { command: 'chmod', arguments: { path: f.path, mode: req.mode & 0o7777 } } }],
            })
            await this.#app.sync()
            if ((await sub.finalized()).outcome !== 'accepted') return err(P9_ERRNO.EIO)
          }
        }
        return encodeP9Message({ type: P9_TYPE.Rsetattr, tag: req.tag })
      }

      case P9_TYPE.Tstatfs:
        return encodeP9Message({ type: P9_TYPE.Rstatfs, tag: req.tag })

      case P9_TYPE.Treadlink: {
        const f = this.#fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        const st = await this.#stat(f.path)
        if (!st || st.kind !== 'symlink') return err(P9_ERRNO.EINVAL)
        return encodeP9Message({ type: P9_TYPE.Rreadlink, tag: req.tag, target: st.target ?? '' })
      }

      case P9_TYPE.Treaddir: {
        const f = this.#fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)

        const byName = new Map()
        if (SYNTH_DIRS.has(f.path)) {
          for (const name of SYNTH_CHILDREN[f.path] ?? []) {
            const childPath = joinPath(f.path, name)
            const cst = this.#statSynth(childPath)
            if (cst) byName.set(name, { ...cst, path: childPath })
          }
        } else {
          const snap = await this.#app.readView()
          try {
            const vfsState = typeof snap.topic === 'function' ? await snap.topic(this.#vfsTopic) : undefined
            const treeRoot = vfsState === undefined ? Symbol('unknown') : (vfsState?.treeRoot ?? null)
            let committed = null
            if (typeof treeRoot !== 'symbol') {
              this.#syncCommittedCacheRoot(treeRoot)
              if (treeRoot === null) {
                committed = []
              } else if (this.#committedReaddirCache.has(f.path)) {
                committed = this.#committedReaddirCache.get(f.path)
              }
            }
            if (committed === null) {
              committed = (await snap.query(this.#vfsTopic, { query: 'readdir', arguments: { path: f.path } })) ?? []
              if (typeof treeRoot !== 'symbol') {
                this.#committedReaddirCache.set(f.path, committed)
              }
            }
            for (const c of committed) {
              if (this.#overlayDeleted.has(c.path)) continue
              const name = c.path.slice(c.path.lastIndexOf('/') + 1)
              byName.set(name, c)
            }
          } finally {
            snap.release()
          }
          // Merge staged overlay children
          for (const [p, o] of this.#overlayFiles.entries()) {
            if (p !== '/' && parentDir(p) === f.path) {
              const name = p.slice(p.lastIndexOf('/') + 1)
              byName.set(name, { kind: o.kind, ino: o.ino, version: o.version, path: p })
            }
          }
          // Expose synthetic `/chronolog` at root directory `/`
          if (f.path === '/') {
            const cst = this.#statSynth('/chronolog')
            if (cst) byName.set('chronolog', { ...cst, path: '/chronolog' })
          }
        }

        const children = [...byName.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, c]) => ({ name, c }))
        const startIdx = Number(req.offset)
        const entries = []
        let used = 0
        for (let i = startIdx; i < children.length; i++) {
          const { name, c } = children[i]
          const recBytes = 13 + 8 + 1 + 2 + utf8(name).byteLength
          if (used + recBytes > req.count) break
          entries.push({
            qid: qidOf(c),
            offset: BigInt(i + 1),
            type: c.kind === 'dir' ? 4 : c.kind === 'symlink' ? 10 : 8,
            name,
          })
          used += recBytes
        }
        return encodeP9Message({ type: P9_TYPE.Rreaddir, tag: req.tag, entries })
      }

      case P9_TYPE.Tfsync: {
        const res = await this.flush()
        if (!res.ok) return err(P9_ERRNO.EIO)
        return encodeP9Message({ type: P9_TYPE.Rfsync, tag: req.tag })
      }

      case P9_TYPE.Tflush:
        return encodeP9Message({ type: P9_TYPE.Rflush, tag: req.tag })

      case P9_TYPE.Tlock: {
        const f = this.#fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        const key = f.orphanId !== undefined ? `orphan:${f.orphanId}` : f.path
        // lockType: 0=RDLCK, 1=WRLCK, 2=UNLCK
        if (req.lockType === 2) {
          const cur = this.#locks.get(key)
          if (cur && cur.procId === req.procId) this.#locks.delete(key)
          return encodeP9Message({ type: P9_TYPE.Rlock, tag: req.tag, status: 0 })
        }
        const cur = this.#locks.get(key)
        if (cur && cur.procId !== req.procId && (cur.lockType === 1 || req.lockType === 1)) {
          return encodeP9Message({ type: P9_TYPE.Rlock, tag: req.tag, status: 1 }) // P9_LOCK_BLOCKED
        }
        this.#locks.set(key, { lockType: req.lockType, procId: req.procId, clientId: req.clientId })
        return encodeP9Message({ type: P9_TYPE.Rlock, tag: req.tag, status: 0 }) // P9_LOCK_SUCCESS
      }

      case P9_TYPE.Tgetlock: {
        const f = this.#fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        const key = f.orphanId !== undefined ? `orphan:${f.orphanId}` : f.path
        const cur = this.#locks.get(key)
        if (cur && cur.procId !== req.procId && (cur.lockType === 1 || req.lockType === 1)) {
          return encodeP9Message({
            type: P9_TYPE.Rgetlock,
            tag: req.tag,
            lockType: cur.lockType,
            start: 0n,
            length: 0n,
            procId: cur.procId,
            clientId: cur.clientId,
          })
        }
        return encodeP9Message({
          type: P9_TYPE.Rgetlock,
          tag: req.tag,
          lockType: 2, // F_UNLCK
          start: req.start,
          length: req.length,
          procId: req.procId,
          clientId: req.clientId,
        })
      }

      case P9_TYPE.Tmkdir: {
        const dir = this.#fids.get(req.dfid)
        if (!dir) return err(P9_ERRNO.ENOENT)
        const target = joinPath(dir.path, req.name)
        if (isSynthPath(target) || this.#layers?.isReadOnlyPath(target)) return err(P9_ERRNO.EROFS)
        const entry = {
          kind: 'dir',
          ino: this.#nextSynthIno++,
          version: 1,
          mode: (req.mode ?? 0o755) & 0o7777,
          updatedAtMs: this.#now(),
        }
        this.#overlayFiles.set(target, entry)
        this.#overlayDeleted.delete(target)
        if (!(await this.#maybeAutoFlush())) return err(P9_ERRNO.EIO)
        const st = await this.#stat(target)
        return encodeP9Message({ type: P9_TYPE.Rmkdir, tag: req.tag, qid: qidOf(st ?? entry) })
      }

      case P9_TYPE.Tsymlink: {
        const dir = this.#fids.get(req.fid)
        if (!dir) return err(P9_ERRNO.ENOENT)
        const target = joinPath(dir.path, req.name)
        if (isSynthPath(target) || this.#layers?.isReadOnlyPath(target)) return err(P9_ERRNO.EROFS)
        const entry = {
          kind: 'symlink',
          ino: this.#nextSynthIno++,
          version: 1,
          mode: 0o777,
          target: req.symtgt,
          updatedAtMs: this.#now(),
        }
        this.#overlayFiles.set(target, entry)
        this.#overlayDeleted.delete(target)
        if (!(await this.#maybeAutoFlush())) return err(P9_ERRNO.EIO)
        const st = await this.#stat(target)
        return encodeP9Message({ type: P9_TYPE.Rsymlink, tag: req.tag, qid: qidOf(st ?? entry) })
      }

      case P9_TYPE.Tlink: {
        const dir = this.#fids.get(req.dfid)
        const src = this.#fids.get(req.fid)
        if (!dir || !src) return err(P9_ERRNO.ENOENT)
        const dst = joinPath(dir.path, req.name)
        if (isSynthPath(dst) || this.#layers?.isReadOnlyPath(dst)) return err(P9_ERRNO.EROFS)
        let bytes
        let mode = 0o644
        if (src.orphanId !== undefined) {
          const o = this.#orphans.get(src.orphanId)
          if (!o) return err(P9_ERRNO.ENOENT)
          bytes = o.bytes.slice()
          mode = o.mode
        } else if (this.#overlayFiles.has(src.path)) {
          const o = this.#overlayFiles.get(src.path)
          if (o.kind !== 'file') return err(P9_ERRNO.EPERM)
          bytes = (o.bytes ?? new Uint8Array(0)).slice()
          mode = o.mode ?? 0o644
        } else {
          const st = await this.#statCommitted(src.path)
          if (!st) return err(P9_ERRNO.ENOENT)
          if (st.kind !== 'file') return err(P9_ERRNO.EPERM)
          bytes = (await this.#readCommittedBytes(src.path)) ?? new Uint8Array(0)
          mode = st.mode ?? 0o644
        }
        this.#overlayFiles.set(dst, {
          kind: 'file',
          ino: this.#nextSynthIno++,
          version: 1,
          mode,
          bytes,
          updatedAtMs: this.#now(),
        })
        this.#overlayDeleted.delete(dst)
        this.#stagedBytes += bytes.byteLength
        if (!(await this.#maybeAutoFlush())) return err(P9_ERRNO.EIO)
        return encodeP9Message({ type: P9_TYPE.Rlink, tag: req.tag })
      }

      case P9_TYPE.Trenameat: {
        const oldDir = this.#fids.get(req.olddirfid)
        const newDir = this.#fids.get(req.newdirfid)
        if (!oldDir || !newDir) return err(P9_ERRNO.ENOENT)
        const srcPath = joinPath(oldDir.path, req.oldname)
        const dstPath = joinPath(newDir.path, req.newname)
        if (isSynthPath(srcPath) || isSynthPath(dstPath) || this.#layers?.isReadOnlyPath(srcPath) || this.#layers?.isReadOnlyPath(dstPath)) {
          return err(P9_ERRNO.EROFS)
        }
        if (srcPath === dstPath) return encodeP9Message({ type: P9_TYPE.Rrenameat, tag: req.tag })
        const st = await this.#stat(srcPath)
        if (!st) return err(P9_ERRNO.ENOENT)

        if (st.kind === 'file') {
          const staged = await this.#ensureStagedFile(srcPath)
          this.#overlayFiles.set(dstPath, { ...staged, version: staged.version + 1, updatedAtMs: this.#now() })
          this.#overlayFiles.delete(srcPath)
          this.#overlayDeleted.add(srcPath)
          this.#overlayDeleted.delete(dstPath)
        } else if (st.kind === 'symlink') {
          this.#overlayFiles.set(dstPath, {
            kind: 'symlink',
            ino: BigInt(st.ino ?? this.#nextSynthIno++),
            version: Number(st.version ?? 1) + 1,
            mode: 0o777,
            target: st.target ?? '',
            updatedAtMs: this.#now(),
          })
          this.#overlayFiles.delete(srcPath)
          this.#overlayDeleted.add(srcPath)
          this.#overlayDeleted.delete(dstPath)
        } else {
          // Directory rename: flush staged overlay first and delegate atomic rename to VFS reducer
          const fl = await this.flush()
          if (!fl.ok) return err(P9_ERRNO.EIO)
          const sub = await this.#app.submit({
            updates: [{ topic: this.#vfsTopic, input: { command: 'move', arguments: { from: srcPath, to: dstPath, overwrite: true } } }],
          })
          await this.#app.sync()
          if ((await sub.finalized()).outcome !== 'accepted') return err(P9_ERRNO.EIO)
        }

        // Update any open fids pointing at `srcPath` so they track the renamed file seamlessly
        for (const f of this.#fids.values()) {
          if (f.orphanId === undefined && f.path === srcPath) {
            f.path = dstPath
          }
        }
        if (!(await this.#maybeAutoFlush())) return err(P9_ERRNO.EIO)
        return encodeP9Message({ type: P9_TYPE.Rrenameat, tag: req.tag })
      }

      case P9_TYPE.Tunlinkat: {
        const dir = this.#fids.get(req.dfid)
        if (!dir) return err(P9_ERRNO.ENOENT)
        const target = joinPath(dir.path, req.name)
        if (isSynthPath(target) || this.#layers?.isReadOnlyPath(target)) return err(P9_ERRNO.EROFS)
        const st = await this.#stat(target)
        if (!st) return err(P9_ERRNO.ENOENT)

        // Open-unlinked inode retention: if any open fid still references `target`, detach into `#orphans`!
        const referencingFids = []
        for (const f of this.#fids.values()) {
          if (f.orphanId === undefined && f.open && f.path === target) {
            referencingFids.push(f)
          }
        }
        if (referencingFids.length > 0 && st.kind === 'file') {
          const bytes = this.#overlayFiles.has(target)
            ? (this.#overlayFiles.get(target).bytes ?? new Uint8Array(0)).slice()
            : ((await this.#readCommittedBytes(target)) ?? new Uint8Array(0))
          const orphanId = this.#nextOrphanId++
          this.#orphans.set(orphanId, {
            bytes,
            mode: st.mode ?? 0o644,
            ino: BigInt(st.ino ?? this.#nextSynthIno++),
            version: Number(st.version ?? 1),
            refCount: referencingFids.length,
          })
          for (const f of referencingFids) {
            f.orphanId = orphanId
          }
        }

        this.#overlayFiles.delete(target)
        this.#overlayDeleted.add(target)
        if (!(await this.#maybeAutoFlush())) return err(P9_ERRNO.EIO)
        return encodeP9Message({ type: P9_TYPE.Runlinkat, tag: req.tag })
      }

      case P9_TYPE.Tclunk: {
        const f = this.#fids.get(req.fid)
        // A request written and closed unread still runs (`echo '{...}' > /mnt/chronolog/effects/submit`).
        if (f?.synthReq) await this.#settleSynthRequest(f)
        if (f?.orphanId !== undefined) {
          const o = this.#orphans.get(f.orphanId)
          if (o) {
            o.refCount -= 1
            if (o.refCount <= 0) {
              this.#orphans.delete(f.orphanId)
              this.#locks.delete(`orphan:${f.orphanId}`)
            }
          }
        }
        this.#fids.delete(req.fid)
        return encodeP9Message({ type: P9_TYPE.Rclunk, tag: req.tag })
      }

      default:
        return err(P9_ERRNO.EOPNOTSUPP)
    }
  }
}
