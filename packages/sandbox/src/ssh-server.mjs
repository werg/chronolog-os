//! Host-Terminated OpenSSH-Compatible SSHv2 + Zero-VM SFTP v3 Server (pure Node `node:crypto`, zero native deps).
//!
//! Works natively with stock `ssh`, `scp`, `sftp`, `rsync`, `ssh -L`, and VS Code / Cursor / Zed Remote-SSH!
//! - Key Exchange: `curve25519-sha256` (RFC 8731)
//! - Host Key: `ssh-ed25519` (RFC 8709)
//! - Cipher: `aes256-gcm@openssh.com` (RFC 5647 AEAD; 4-byte plaintext length = AAD, 16-byte GCM tag)
//! - Auth: `publickey` (`ssh-ed25519`, `rsa-sha2-256`, `rsa-sha2-512` via RFC 8308/8332), plus opt-in `none` for pre-authenticated local/ProxyCommand transports
//! - Channels:
//!     - `shell` + `pty-req` + `window-change` (`SIGWINCH`) -> live Alpine PTY over `AF_VSOCK` (auto-wakes hibernated tendril!)
//!     - `exec` -> structured `chronolog-execd` over `AF_VSOCK` (stdout/stderr/exit-status)
//!     - `subsystem: sftp` -> ZERO-VM SFTP v3 directly over Chronolog Prolly `chronolog/vfs` (works even while Linux is hibernated!)
//!     - `direct-tcpip` (`ssh -L`) -> live TCP port forward into guest Linux `127.0.0.1:<port>` over `AF_VSOCK`

import crypto from 'node:crypto'
import net from 'node:net'
import { rangeBytes, toBase64 } from '../../os-runtime/src/bytes.mjs'
import { encodeOpenSshEd25519PublicKey } from './ssh-agent-proxy.mjs'

const SERVER_BANNER = 'SSH-2.0-ChronologOS_1.0'

const MSG = Object.freeze({
  DISCONNECT: 1,
  IGNORE: 2,
  UNIMPLEMENTED: 3,
  DEBUG: 4,
  SERVICE_REQUEST: 5,
  SERVICE_ACCEPT: 6,
  EXT_INFO: 7,
  KEXINIT: 20,
  NEWKEYS: 21,
  KEX_ECDH_INIT: 30,
  KEX_ECDH_REPLY: 31,
  USERAUTH_REQUEST: 50,
  USERAUTH_FAILURE: 51,
  USERAUTH_SUCCESS: 52,
  USERAUTH_PK_OK: 60,
  GLOBAL_REQUEST: 80,
  REQUEST_SUCCESS: 81,
  REQUEST_FAILURE: 82,
  CHANNEL_OPEN: 90,
  CHANNEL_OPEN_CONFIRMATION: 91,
  CHANNEL_OPEN_FAILURE: 92,
  CHANNEL_WINDOW_ADJUST: 93,
  CHANNEL_DATA: 94,
  CHANNEL_EXTENDED_DATA: 95,
  CHANNEL_EOF: 96,
  CHANNEL_CLOSE: 97,
  CHANNEL_REQUEST: 98,
  CHANNEL_SUCCESS: 99,
  CHANNEL_FAILURE: 100,
})

const SFTP = Object.freeze({
  INIT: 1,
  VERSION: 2,
  OPEN: 3,
  CLOSE: 4,
  READ: 5,
  WRITE: 6,
  LSTAT: 7,
  FSTAT: 8,
  SETSTAT: 9,
  FSETSTAT: 10,
  OPENDIR: 11,
  READDIR: 12,
  REMOVE: 13,
  MKDIR: 14,
  RMDIR: 15,
  REALPATH: 16,
  STAT: 17,
  RENAME: 18,
  STATUS: 101,
  HANDLE: 102,
  DATA: 103,
  NAME: 104,
  ATTRS: 105,
})

const FX = Object.freeze({
  OK: 0,
  EOF: 1,
  NO_SUCH_FILE: 2,
  PERMISSION_DENIED: 3,
  FAILURE: 4,
  OP_UNSUPPORTED: 8,
})

// ---------------------------------------------------------------------------
// SSH binary encoding helpers (RFC 4251)
// ---------------------------------------------------------------------------

function u32(v) {
  const b = Buffer.allocUnsafe(4)
  b.writeUInt32BE(v >>> 0, 0)
  return b
}

function u64(v) {
  const b = Buffer.allocUnsafe(8)
  b.writeBigUInt64BE(BigInt(v), 0)
  return b
}

function sshStr(v) {
  const buf = Buffer.isBuffer(v) ? v : Buffer.from(v)
  return Buffer.concat([u32(buf.length), buf])
}

function sshMpint(raw) {
  let i = 0
  while (i < raw.length && raw[i] === 0) i++
  if (i === raw.length) return u32(0)
  const slice = raw.subarray(i)
  if ((slice[0] & 0x80) !== 0) {
    return sshStr(Buffer.concat([Buffer.from([0]), slice]))
  }
  return sshStr(slice)
}

class Reader {
  constructor(buf) { this.buf = buf; this.off = 0 }
  u8() { return this.buf[this.off++] }
  bool() { return this.u8() !== 0 }
  u32() { const v = this.buf.readUInt32BE(this.off); this.off += 4; return v }
  u64() { const v = this.buf.readBigUInt64BE(this.off); this.off += 8; return v }
  str() {
    const len = this.u32()
    const v = this.buf.subarray(this.off, this.off + len)
    this.off += len
    return v
  }
  utf8() { return this.str().toString('utf8') }
}

function deriveKey(kMpint, H, letter, sessionId, neededBytes) {
  let out = crypto.createHash('sha256')
    .update(kMpint)
    .update(H)
    .update(Buffer.from([letter.charCodeAt(0)]))
    .update(sessionId)
    .digest()
  while (out.length < neededBytes) {
    const next = crypto.createHash('sha256').update(kMpint).update(H).update(out).digest()
    out = Buffer.concat([out, next])
  }
  return out.subarray(0, neededBytes)
}

function incrementGcmIv(baseIv, seq) {
  const iv = Buffer.from(baseIv)
  const counter = iv.readBigUInt64BE(4)
  iv.writeBigUInt64BE((counter + BigInt(seq)) & 0xffff_ffff_ffff_ffffn, 4)
  return iv
}

const SUPPORTED_USERAUTH_ALGS = new Set([
  'ssh-ed25519',
  'rsa-sha2-512',
  'rsa-sha2-256',
])

function mpintToBase64Url(buf) {
  let i = 0
  while (i < buf.length && buf[i] === 0) i++
  return buf.subarray(i).toString('base64url')
}

function importPublicKeyFromSshBlob(blob) {
  const r = new Reader(blob)
  const alg = r.utf8()
  if (alg === 'ssh-ed25519') {
    const raw32 = r.str()
    if (raw32.length !== 32) throw new Error('BAD_ED25519_LEN')
    // Ed25519 SPKI DER header (12 bytes) + 32-byte raw public key
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw32])
    return { keyType: 'ssh-ed25519', keyObj: crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' }) }
  }
  if (alg === 'ssh-rsa') {
    const e = r.str()
    const n = r.str()
    if (e.length === 0 || n.length === 0) throw new Error('BAD_RSA_KEY')
    const keyObj = crypto.createPublicKey({
      key: { kty: 'RSA', e: mpintToBase64Url(e), n: mpintToBase64Url(n) },
      format: 'jwk',
    })
    return { keyType: 'ssh-rsa', keyObj }
  }
  throw new Error(`UNSUPPORTED_KEY_ALG:${alg}`)
}

function verifySshSignature(sigAlg, signedData, blob, rawSig) {
  const { keyType, keyObj } = importPublicKeyFromSshBlob(blob)
  if (sigAlg === 'ssh-ed25519' && keyType === 'ssh-ed25519') {
    return crypto.verify(null, signedData, keyObj, rawSig)
  }
  if (keyType === 'ssh-rsa') {
    if (sigAlg === 'rsa-sha2-512') return crypto.verify('sha512', signedData, keyObj, rawSig)
    if (sigAlg === 'rsa-sha2-256') return crypto.verify('sha256', signedData, keyObj, rawSig)
  }
  return false
}

export function parseAuthorizedKeyLine(line) {
  const parts = String(line || '').trim().split(/\s+/)
  if (parts.length < 2 || (parts[0] !== 'ssh-ed25519' && parts[0] !== 'ssh-rsa')) return null
  return Buffer.from(parts[1], 'base64')
}

export function formatOpenSshPublicKey(publicKey, comment = 'chronolog') {
  const blob = encodeOpenSshEd25519PublicKey(publicKey)
  return `ssh-ed25519 ${blob.toString('base64')} ${comment}`
}

// ---------------------------------------------------------------------------
// Zero-VM SFTP v3 Handler directly over Chronolog Prolly `chronolog/vfs`!
// ---------------------------------------------------------------------------

function normalizeSftpPath(p) {
  if (!p || p === '.' || p === '') return '/'
  const parts = String(p).split('/').filter(Boolean)
  const stack = []
  for (const part of parts) {
    if (part === '.') continue
    if (part === '..') stack.pop()
    else stack.push(part)
  }
  return '/' + stack.join('/')
}

function encodeSftpAttrs(st) {
  // flags: SIZE(1) | PERMISSIONS(4) | ACMODTIME(8) = 0x0d
  const isDir = st.kind === 'dir'
  const isSymlink = st.kind === 'symlink'
  const typeBits = isDir ? 0o040000 : isSymlink ? 0o120000 : 0o100000
  const perm = (st.mode ?? (isDir ? 0o755 : 0o644)) & 0o7777
  const mtime = Math.floor((st.updatedAtMs ?? Date.now()) / 1000) >>> 0
  return Buffer.concat([
    u32(0x0d),
    u64(BigInt(st.size ?? 0)),
    u32(typeBits | perm),
    u32(mtime),
    u32(mtime),
  ])
}

class ZeroVmSftpSession {
  constructor({ app, vfsTopic = 'vfs', sendData, onClose }) {
    this.app = app
    this.vfsTopic = vfsTopic
    this.sendData = sendData
    this.onClose = onClose
    this._rx = Buffer.alloc(0)
    this._handles = new Map()
    this._nextHandle = 1
    this._queue = Promise.resolve()
  }

  _send(type, body) {
    const payload = Buffer.concat([Buffer.from([type]), body])
    this.sendData(Buffer.concat([u32(payload.length), payload]))
  }

  _status(id, code, msg = '') {
    this._send(SFTP.STATUS, Buffer.concat([u32(id), u32(code), sshStr(msg), sshStr('en')]))
  }

  async _stat(path) {
    const snap = await this.app.readView()
    try {
      const vfsState = typeof snap.topic === 'function' ? await snap.topic(this.vfsTopic) : undefined
      if (vfsState === null) {
        return path === '/' ? { kind: 'dir', size: 0, mode: 0o755, updatedAtMs: Date.now() } : null
      }
      return await snap.query(this.vfsTopic, { query: 'stat', arguments: { path } })
    } finally {
      snap.release()
    }
  }

  async _readFile(path, offset, length) {
    const st = await this._stat(path)
    if (!st || st.kind !== 'file') return null
    const size = Number(st.size ?? 0)
    if (offset >= size) return Buffer.alloc(0)
    const take = Math.min(length, size - offset)
    const snap = await this.app.readView()
    try {
      const res = await snap.query(this.vfsTopic, {
        query: 'readRange',
        arguments: { path, offset, length: take },
      })
      return Buffer.from(rangeBytes(res))
    } finally {
      snap.release()
    }
  }

  async _writeFileBytes(path, bytes) {
    const sub = await this.app.submit({
      updates: [{
        topic: this.vfsTopic,
        input: { command: 'writeFile', arguments: { path, base64: toBase64(bytes) } },
      }],
    })
    await this.app.sync()
    const mat = await sub.finalized()
    return mat.outcome === 'accepted'
  }

  feed(chunk) {
    this._rx = Buffer.concat([this._rx, Buffer.from(chunk)])
    while (this._rx.length >= 4) {
      const len = this._rx.readUInt32BE(0)
      if (this._rx.length < 4 + len) break
      const pkt = this._rx.subarray(4, 4 + len)
      this._rx = this._rx.subarray(4 + len)
      this._queue = this._queue.then(() => this._handlePacket(pkt))
    }
  }

  async _handlePacket(pkt) {
    const r = new Reader(pkt)
    const type = r.u8()
    if (type === SFTP.INIT) {
      this._send(SFTP.VERSION, u32(3))
      return
    }
    const id = r.u32()
    try {
      switch (type) {
        case SFTP.REALPATH: {
          const p = normalizeSftpPath(r.utf8())
          const st = (await this._stat(p)) ?? { kind: 'dir', size: 0, mode: 0o755 }
          this._send(SFTP.NAME, Buffer.concat([u32(id), u32(1), sshStr(p), sshStr(p), encodeSftpAttrs(st)]))
          return
        }
        case SFTP.STAT:
        case SFTP.LSTAT: {
          const p = normalizeSftpPath(r.utf8())
          const st = await this._stat(p)
          if (!st) return this._status(id, FX.NO_SUCH_FILE, 'No such file')
          this._send(SFTP.ATTRS, Buffer.concat([u32(id), encodeSftpAttrs(st)]))
          return
        }
        case SFTP.FSTAT: {
          const h = r.utf8()
          const rec = this._handles.get(h)
          if (!rec) return this._status(id, FX.FAILURE, 'Invalid handle')
          const st = rec.dirtyBytes
            ? { kind: 'file', size: rec.dirtyBytes.length, mode: 0o644 }
            : await this._stat(rec.path)
          if (!st) return this._status(id, FX.NO_SUCH_FILE, 'No such file')
          this._send(SFTP.ATTRS, Buffer.concat([u32(id), encodeSftpAttrs(st)]))
          return
        }
        case SFTP.OPENDIR: {
          const p = normalizeSftpPath(r.utf8())
          const st = await this._stat(p)
          if (!st || st.kind !== 'dir') return this._status(id, FX.NO_SUCH_FILE, 'Not a directory')
          const h = `d${this._nextHandle++}`
          this._handles.set(h, { kind: 'dir', path: p, readDone: false })
          this._send(SFTP.HANDLE, Buffer.concat([u32(id), sshStr(h)]))
          return
        }
        case SFTP.READDIR: {
          const h = r.utf8()
          const rec = this._handles.get(h)
          if (!rec || rec.kind !== 'dir') return this._status(id, FX.FAILURE, 'Invalid dir handle')
          if (rec.readDone) return this._status(id, FX.EOF, 'EOF')
          rec.readDone = true
          const snap = await this.app.readView()
          let entries = []
          try {
            const vfsState = typeof snap.topic === 'function' ? await snap.topic(this.vfsTopic) : undefined
            if (vfsState !== null) {
              entries = (await snap.query(this.vfsTopic, { query: 'readdir', arguments: { path: rec.path } })) ?? []
            }
          } finally {
            snap.release()
          }
          if (entries.length === 0) return this._status(id, FX.EOF, 'EOF')
          const parts = [u32(id), u32(entries.length)]
          for (const e of entries) {
            const name = e.path.slice(e.path.lastIndexOf('/') + 1)
            const longname = `${e.kind === 'dir' ? 'drwxr-xr-x' : '-rw-r--r--'} 1 root root ${e.size ?? 0} Jan 1 00:00 ${name}`
            parts.push(sshStr(name), sshStr(longname), encodeSftpAttrs(e))
          }
          this._send(SFTP.NAME, Buffer.concat(parts))
          return
        }
        case SFTP.OPEN: {
          const p = normalizeSftpPath(r.utf8())
          const pflags = r.u32()
          // pflags: READ=0x01, WRITE=0x02, APPEND=0x04, CREAT=0x08, TRUNC=0x10
          const st = await this._stat(p)
          const wantWrite = (pflags & (0x02 | 0x08 | 0x10)) !== 0
          if (!st && (pflags & 0x08) === 0) return this._status(id, FX.NO_SUCH_FILE, 'No such file')
          let dirtyBytes = null
          if (wantWrite) {
            if ((pflags & 0x10) !== 0 || !st) dirtyBytes = Buffer.alloc(0)
            else dirtyBytes = (await this._readFile(p, 0, Number(st.size ?? 0))) ?? Buffer.alloc(0)
          }
          const h = `f${this._nextHandle++}`
          this._handles.set(h, { kind: 'file', path: p, dirtyBytes, dirty: wantWrite && ((pflags & 0x08) !== 0 || (pflags & 0x10) !== 0) })
          this._send(SFTP.HANDLE, Buffer.concat([u32(id), sshStr(h)]))
          return
        }
        case SFTP.READ: {
          const h = r.utf8()
          const offset = Number(r.u64())
          const len = r.u32()
          const rec = this._handles.get(h)
          if (!rec || rec.kind !== 'file') return this._status(id, FX.FAILURE, 'Invalid handle')
          let data
          if (rec.dirtyBytes !== null) {
            data = rec.dirtyBytes.subarray(Math.min(offset, rec.dirtyBytes.length), Math.min(offset + len, rec.dirtyBytes.length))
          } else {
            data = await this._readFile(rec.path, offset, len)
          }
          if (!data || data.length === 0) return this._status(id, FX.EOF, 'EOF')
          this._send(SFTP.DATA, Buffer.concat([u32(id), sshStr(data)]))
          return
        }
        case SFTP.WRITE: {
          const h = r.utf8()
          const offset = Number(r.u64())
          const data = r.str()
          const rec = this._handles.get(h)
          if (!rec || rec.kind !== 'file') return this._status(id, FX.FAILURE, 'Invalid handle')
          const base = rec.dirtyBytes ?? Buffer.alloc(0)
          const end = offset + data.length
          const next = Buffer.alloc(Math.max(base.length, end))
          base.copy(next, 0)
          data.copy(next, offset)
          rec.dirtyBytes = next
          rec.dirty = true
          this._status(id, FX.OK, 'OK')
          return
        }
        case SFTP.CLOSE: {
          const h = r.utf8()
          const rec = this._handles.get(h)
          this._handles.delete(h)
          if (rec?.kind === 'file' && rec.dirty && rec.dirtyBytes !== null) {
            const ok = await this._writeFileBytes(rec.path, rec.dirtyBytes)
            if (!ok) return this._status(id, FX.FAILURE, 'VFS write rejected')
          }
          this._status(id, FX.OK, 'OK')
          return
        }
        case SFTP.MKDIR: {
          const p = normalizeSftpPath(r.utf8())
          const sub = await this.app.submit({
            updates: [{ topic: this.vfsTopic, input: { command: 'mkdir', arguments: { path: p } } }],
          })
          await this.app.sync()
          const ok = (await sub.finalized()).outcome === 'accepted'
          this._status(id, ok ? FX.OK : FX.FAILURE, ok ? 'OK' : 'mkdir failed')
          return
        }
        case SFTP.REMOVE:
        case SFTP.RMDIR: {
          const p = normalizeSftpPath(r.utf8())
          const sub = await this.app.submit({
            updates: [{ topic: this.vfsTopic, input: { command: 'delete', arguments: { path: p } } }],
          })
          await this.app.sync()
          const ok = (await sub.finalized()).outcome === 'accepted'
          this._status(id, ok ? FX.OK : FX.NO_SUCH_FILE, ok ? 'OK' : 'delete failed')
          return
        }
        case SFTP.RENAME: {
          const from = normalizeSftpPath(r.utf8())
          const to = normalizeSftpPath(r.utf8())
          const sub = await this.app.submit({
            updates: [{ topic: this.vfsTopic, input: { command: 'move', arguments: { from, to, overwrite: true } } }],
          })
          await this.app.sync()
          const ok = (await sub.finalized()).outcome === 'accepted'
          this._status(id, ok ? FX.OK : FX.FAILURE, ok ? 'OK' : 'rename failed')
          return
        }
        case SFTP.SETSTAT:
        case SFTP.FSETSTAT:
          this._status(id, FX.OK, 'OK')
          return
        default:
          this._status(id, FX.OP_UNSUPPORTED, `Unsupported SFTP op ${type}`)
      }
    } catch (err) {
      this._status(id, FX.FAILURE, err?.message ?? String(err))
    }
  }
}

// ---------------------------------------------------------------------------
// Per-Connection SSHv2 Protocol Engine
// ---------------------------------------------------------------------------

class SshConnection {
  constructor(socket, server) {
    this.socket = socket
    this.server = server
    this.clientBanner = null
    this.clientKexInit = null
    this.serverKexInit = null
    this.sessionId = null
    this.rxBuf = Buffer.alloc(0)
    this.rxSeq = 0
    this.txSeq = 0
    this.rxCipher = null // { key, baseIv, startSeq }
    this.txCipher = null
    this.pendingKeys = null
    this.authenticated = false
    this.username = null
    /** Guest Linux account this connection's sessions run as (`server.guestUser`), set at auth. */
    this.guestUser = null
    this.channels = new Map() // localId -> channelObj
    this.nextChannelId = 1
    this.queue = Promise.resolve()

    socket.write(`${SERVER_BANNER}\r\n`)
    this._sendKexInit()

    socket.on('data', chunk => {
      this.rxBuf = Buffer.concat([this.rxBuf, chunk])
      this.queue = this.queue.then(() => this._drain()).catch(() => this.close())
    })
    socket.on('close', () => this._cleanupChannels())
    socket.on('error', () => this._cleanupChannels())
  }

  _sendKexInit() {
    const cookie = crypto.randomBytes(16)
    const payload = Buffer.concat([
      Buffer.from([MSG.KEXINIT]),
      cookie,
      sshStr('curve25519-sha256'),           // kex_algorithms
      sshStr('ssh-ed25519'),                 // server_host_key_algorithms
      sshStr('aes256-gcm@openssh.com'),      // enc c->s
      sshStr('aes256-gcm@openssh.com'),      // enc s->c
      sshStr('hmac-sha2-256'),               // mac c->s (ignored for AEAD)
      sshStr('hmac-sha2-256'),               // mac s->c
      sshStr('none'),                        // comp c->s
      sshStr('none'),                        // comp s->c
      sshStr(''),                            // lang c->s
      sshStr(''),                            // lang s->c
      Buffer.from([0]),                      // first_kex_packet_follows
      u32(0),                                // reserved
    ])
    this.serverKexInit = payload
    this._sendPacket(payload)
  }

  _sendPacket(payload) {
    if (this.socket.destroyed) return
    const blockSize = this.txCipher ? 16 : 8
    const baseLen = this.txCipher ? 1 + payload.length : 5 + payload.length
    let padLen = blockSize - (baseLen % blockSize)
    if (padLen < 4) padLen += blockSize
    const padding = crypto.randomBytes(padLen)
    const pktLen = 1 + payload.length + padLen
    const seq = this.txSeq++

    if (!this.txCipher) {
      const out = Buffer.concat([u32(pktLen), Buffer.from([padLen]), payload, padding])
      this.socket.write(out)
      return
    }

    const aad = u32(pktLen)
    const iv = incrementGcmIv(this.txCipher.baseIv, seq - this.txCipher.startSeq)
    const cipher = crypto.createCipheriv('aes-256-gcm', this.txCipher.key, iv)
    cipher.setAAD(aad)
    const plain = Buffer.concat([Buffer.from([padLen]), payload, padding])
    const enc = Buffer.concat([cipher.update(plain), cipher.final()])
    const tag = cipher.getAuthTag()
    this.socket.write(Buffer.concat([aad, enc, tag]))
  }

  async _drain() {
    // 1. Read client SSH banner line
    if (!this.clientBanner) {
      const nl = this.rxBuf.indexOf(0x0a)
      if (nl === -1) return
      const line = this.rxBuf.subarray(0, nl).toString('utf8').replace(/\r$/, '')
      this.rxBuf = this.rxBuf.subarray(nl + 1)
      if (!line.startsWith('SSH-2.0-')) {
        this.close()
        return
      }
      this.clientBanner = line
    }

    // 2. Parse binary SSH packets
    while (this.rxBuf.length >= 4) {
      const pktLen = this.rxBuf.readUInt32BE(0)
      if (pktLen < 2 || pktLen > 512 * 1024) {
        this.close()
        return
      }
      const need = 4 + pktLen + (this.rxCipher ? 16 : 0)
      if (this.rxBuf.length < need) break
      const raw = this.rxBuf.subarray(0, need)
      this.rxBuf = this.rxBuf.subarray(need)
      const seq = this.rxSeq++

      let plain
      if (!this.rxCipher) {
        plain = raw.subarray(4, 4 + pktLen)
      } else {
        const aad = raw.subarray(0, 4)
        const ct = raw.subarray(4, 4 + pktLen)
        const tag = raw.subarray(4 + pktLen, 4 + pktLen + 16)
        const iv = incrementGcmIv(this.rxCipher.baseIv, seq - this.rxCipher.startSeq)
        const decipher = crypto.createDecipheriv('aes-256-gcm', this.rxCipher.key, iv)
        decipher.setAAD(aad)
        decipher.setAuthTag(tag)
        plain = Buffer.concat([decipher.update(ct), decipher.final()])
      }
      const padLen = plain[0]
      const payload = plain.subarray(1, plain.length - padLen)
      await this._handlePayload(payload)
    }
  }

  async _handlePayload(payload) {
    if (payload.length === 0) return
    const type = payload[0]
    const r = new Reader(payload)
    r.u8() // type

    switch (type) {
      case MSG.IGNORE:
      case MSG.DEBUG:
        return
      case MSG.DISCONNECT:
        this.close()
        return
      case MSG.KEXINIT: {
        this.clientKexInit = Buffer.from(payload)
        try {
          const kr = new Reader(payload)
          kr.off = 17 // 1 byte type + 16 byte cookie
          const kexAlgs = kr.utf8().split(',')
          this.clientWantsExtInfo = kexAlgs.includes('ext-info-c')
        } catch {
          this.clientWantsExtInfo = false
        }
        return
      }
      case MSG.KEX_ECDH_INIT: {
        const clientPubRaw = r.str()
        const serverEcdh = crypto.generateKeyPairSync('x25519')
        const serverSpki = serverEcdh.publicKey.export({ format: 'der', type: 'spki' })
        const serverPubRaw = serverSpki.subarray(serverSpki.length - 32)
        const clientSpki = Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), clientPubRaw])
        const clientPubObj = crypto.createPublicKey({ key: clientSpki, format: 'der', type: 'spki' })
        const sharedSecret = crypto.diffieHellman({ privateKey: serverEcdh.privateKey, publicKey: clientPubObj })
        const kMpint = sshMpint(sharedSecret)
        const hostKeyBlob = this.server.hostKeyBlob

        const H = crypto.createHash('sha256')
          .update(sshStr(this.clientBanner))
          .update(sshStr(SERVER_BANNER))
          .update(sshStr(this.clientKexInit))
          .update(sshStr(this.serverKexInit))
          .update(sshStr(hostKeyBlob))
          .update(sshStr(clientPubRaw))
          .update(sshStr(serverPubRaw))
          .update(kMpint)
          .digest()

        if (!this.sessionId) this.sessionId = H
        const rawSig = crypto.sign(null, H, this.server.hostKey.privateKey)
        const sigBlob = Buffer.concat([sshStr('ssh-ed25519'), sshStr(rawSig)])

        this.pendingKeys = {
          c2sIv: deriveKey(kMpint, H, 'A', this.sessionId, 12),
          s2cIv: deriveKey(kMpint, H, 'B', this.sessionId, 12),
          c2sKey: deriveKey(kMpint, H, 'C', this.sessionId, 32),
          s2cKey: deriveKey(kMpint, H, 'D', this.sessionId, 32),
        }

        this._sendPacket(Buffer.concat([
          Buffer.from([MSG.KEX_ECDH_REPLY]),
          sshStr(hostKeyBlob),
          sshStr(serverPubRaw),
          sshStr(sigBlob),
        ]))
        this._sendPacket(Buffer.from([MSG.NEWKEYS]))
        this.txCipher = { key: this.pendingKeys.s2cKey, baseIv: this.pendingKeys.s2cIv, startSeq: this.txSeq }
        if (this.clientWantsExtInfo) {
          this._sendPacket(Buffer.concat([
            Buffer.from([MSG.EXT_INFO]),
            u32(1),
            sshStr('server-sig-algs'),
            sshStr('ssh-ed25519,rsa-sha2-512,rsa-sha2-256'),
          ]))
        }
        return
      }
      case MSG.NEWKEYS: {
        if (this.pendingKeys) {
          this.rxCipher = { key: this.pendingKeys.c2sKey, baseIv: this.pendingKeys.c2sIv, startSeq: this.rxSeq }
          this.pendingKeys = null
        }
        return
      }
      case MSG.SERVICE_REQUEST: {
        const svc = r.utf8()
        if (svc === 'ssh-userauth') {
          this._sendPacket(Buffer.concat([Buffer.from([MSG.SERVICE_ACCEPT]), sshStr(svc)]))
        } else {
          this.close()
        }
        return
      }
      case MSG.USERAUTH_REQUEST: {
        const user = r.utf8()
        const service = r.utf8()
        const method = r.utf8()
        if (method === 'none' && (this.server.allowNoAuth || Boolean(this.socket.chronologActor))) {
          const guest = await this.server.resolveGuestUser({ login: user, actor: this.socket.chronologActor || null })
          if (guest !== null) {
            this.authenticated = true
            this.username = guest.label ?? this.socket.chronologActor ?? user
            this.guestUser = guest.user
            this._sendPacket(Buffer.from([MSG.USERAUTH_SUCCESS]))
            return
          }
        }
        if (method === 'publickey') {
          const hasSig = r.bool()
          const alg = r.utf8()
          const blob = r.str()
          const allowed = await this.server.isKeyAuthorized({ user, alg, blob })
          if (!allowed) {
            this._sendPacket(Buffer.concat([Buffer.from([MSG.USERAUTH_FAILURE]), sshStr('publickey'), Buffer.from([0])]))
            return
          }
          if (!hasSig) {
            this._sendPacket(Buffer.concat([Buffer.from([MSG.USERAUTH_PK_OK]), sshStr(alg), sshStr(blob)]))
            return
          }
          const sigWrap = r.str()
          const sr = new Reader(sigWrap)
          const sigAlg = sr.utf8()
          const rawSig = sr.str()
          if (!SUPPORTED_USERAUTH_ALGS.has(sigAlg)) {
            this._sendPacket(Buffer.concat([Buffer.from([MSG.USERAUTH_FAILURE]), sshStr('publickey'), Buffer.from([0])]))
            return
          }
          const signedData = Buffer.concat([
            sshStr(this.sessionId),
            Buffer.from([MSG.USERAUTH_REQUEST]),
            sshStr(user),
            sshStr(service),
            sshStr('publickey'),
            Buffer.from([1]),
            sshStr(alg),
            sshStr(blob),
          ])
          if (verifySshSignature(sigAlg, signedData, blob, rawSig)) {
            const guest = await this.server.resolveGuestUser({ login: user, actor: null, keyBlob: blob })
            if (guest !== null) {
              this.authenticated = true
              this.username = guest.label ?? user
              this.guestUser = guest.user
              this._sendPacket(Buffer.from([MSG.USERAUTH_SUCCESS]))
              return
            }
          }
        }
        const methods = (this.server.allowNoAuth || Boolean(this.socket.chronologActor)) ? 'publickey,none' : 'publickey'
        this._sendPacket(Buffer.concat([Buffer.from([MSG.USERAUTH_FAILURE]), sshStr(methods), Buffer.from([0])]))
        return
      }
      case MSG.GLOBAL_REQUEST: {
        const _name = r.utf8()
        const wantReply = r.bool()
        if (wantReply) this._sendPacket(Buffer.from([MSG.REQUEST_FAILURE]))
        return
      }
      case MSG.CHANNEL_OPEN: {
        if (!this.authenticated) return this.close()
        const chType = r.utf8()
        const senderId = r.u32()
        const initWin = r.u32()
        const maxPkt = r.u32()
        const localId = this.nextChannelId++

        if (chType === 'session') {
          const ch = {
            localId,
            remoteId: senderId,
            type: 'session',
            cols: 96,
            rows: 28,
            env: {},
            pty: null,
            sftp: null,
          }
          this.channels.set(localId, ch)
          this._sendPacket(Buffer.concat([
            Buffer.from([MSG.CHANNEL_OPEN_CONFIRMATION]),
            u32(senderId), u32(localId), u32(2 * 1024 * 1024), u32(32768),
          ]))
          return
        }

        if (chType === 'direct-tcpip') {
          const host = r.utf8()
          const port = r.u32()
          try {
            const { stream, initialBytes } = await this.server.machine.connectGuestPort(port, { host })
            const ch = { localId, remoteId: senderId, type: 'direct-tcpip', vsockStream: stream }
            this.channels.set(localId, ch)
            this._sendPacket(Buffer.concat([
              Buffer.from([MSG.CHANNEL_OPEN_CONFIRMATION]),
              u32(senderId), u32(localId), u32(2 * 1024 * 1024), u32(32768),
            ]))
            if (initialBytes?.length) this._sendChannelData(ch, initialBytes)
            stream.on('data', d => this._sendChannelData(ch, d))
            stream.on('end', () => this._sendChannelEof(ch))
            stream.on('close', () => this._closeChannel(ch))
          } catch (err) {
            this._sendPacket(Buffer.concat([
              Buffer.from([MSG.CHANNEL_OPEN_FAILURE]),
              u32(senderId), u32(2), sshStr(err?.message ?? 'connect failed'), sshStr('en'),
            ]))
          }
          return
        }

        void initWin; void maxPkt
        this._sendPacket(Buffer.concat([
          Buffer.from([MSG.CHANNEL_OPEN_FAILURE]),
          u32(senderId), u32(3), sshStr(`Unsupported channel ${chType}`), sshStr('en'),
        ]))
        return
      }
      case MSG.CHANNEL_REQUEST: {
        const localId = r.u32()
        const reqType = r.utf8()
        const wantReply = r.bool()
        const ch = this.channels.get(localId)
        if (!ch) return

        if (reqType === 'pty-req') {
          const term = r.utf8()
          ch.cols = r.u32() || 96
          ch.rows = r.u32() || 28
          ch.env.TERM = term || 'xterm-256color'
          if (wantReply) this._sendPacket(Buffer.concat([Buffer.from([MSG.CHANNEL_SUCCESS]), u32(ch.remoteId)]))
          return
        }
        if (reqType === 'window-change') {
          ch.cols = r.u32() || ch.cols
          ch.rows = r.u32() || ch.rows
          ch.pty?.resize(ch.cols, ch.rows)
          return
        }
        if (reqType === 'env') {
          const k = r.utf8()
          const v = r.utf8()
          ch.env[k] = v
          if (wantReply) this._sendPacket(Buffer.concat([Buffer.from([MSG.CHANNEL_SUCCESS]), u32(ch.remoteId)]))
          return
        }
        if (reqType === 'shell') {
          if (wantReply) this._sendPacket(Buffer.concat([Buffer.from([MSG.CHANNEL_SUCCESS]), u32(ch.remoteId)]))
          const pty = await this.server.machine.openPty({
            cols: ch.cols, rows: ch.rows, env: ch.env, user: this.guestUser, from: this.username,
          })
          ch.pty = pty
          pty.on('data', d => this._sendChannelData(ch, d))
          pty.on('exit', code => {
            this._sendExitStatus(ch, code)
            this._sendChannelEof(ch)
            this._closeChannel(ch)
          })
          pty.on('close', () => this._closeChannel(ch))
          return
        }
        if (reqType === 'exec') {
          const cmd = r.utf8()
          if (wantReply) this._sendPacket(Buffer.concat([Buffer.from([MSG.CHANNEL_SUCCESS]), u32(ch.remoteId)]))
          const res = await this.server.machine.exec({ cmd, env: ch.env, user: this.guestUser })
          if (res.stdout) this._sendChannelData(ch, Buffer.from(res.stdout, 'utf8'))
          if (res.stderr) this._sendChannelExtData(ch, 1, Buffer.from(res.stderr, 'utf8'))
          this._sendExitStatus(ch, res.exitCode ?? 0)
          this._sendChannelEof(ch)
          this._closeChannel(ch)
          return
        }
        if (reqType === 'subsystem') {
          const name = r.utf8()
          // Zero-VM SFTP bypasses Linux permissions (it serves the VFS directly), so only root gets it.
          if (name === 'sftp' && this.guestUser === 'root') {
            if (wantReply) this._sendPacket(Buffer.concat([Buffer.from([MSG.CHANNEL_SUCCESS]), u32(ch.remoteId)]))
            // ZERO-VM SFTP directly over Chronolog Prolly VFS (works even while Linux is hibernated!)
            ch.sftp = new ZeroVmSftpSession({
              app: this.server.app,
              vfsTopic: this.server.vfsTopic,
              sendData: buf => this._sendChannelData(ch, buf),
              onClose: () => this._closeChannel(ch),
            })
            return
          }
          if (wantReply) this._sendPacket(Buffer.concat([Buffer.from([MSG.CHANNEL_FAILURE]), u32(ch.remoteId)]))
          return
        }
        if (wantReply) this._sendPacket(Buffer.concat([Buffer.from([MSG.CHANNEL_FAILURE]), u32(ch.remoteId)]))
        return
      }
      case MSG.CHANNEL_DATA: {
        const localId = r.u32()
        const data = r.str()
        const ch = this.channels.get(localId)
        if (!ch) return
        if (ch.pty) ch.pty.write(data)
        else if (ch.sftp) ch.sftp.feed(data)
        else if (ch.vsockStream) ch.vsockStream.write(data)
        return
      }
      case MSG.CHANNEL_EOF: {
        const localId = r.u32()
        const ch = this.channels.get(localId)
        if (!ch) return
        if (ch.vsockStream) ch.vsockStream.end()
        if (ch.sftp) {
          await ch.sftp._queue
          this._sendExitStatus(ch, 0)
          this._sendChannelEof(ch)
          this._closeChannel(ch)
        }
        return
      }
      case MSG.CHANNEL_CLOSE: {
        const localId = r.u32()
        const ch = this.channels.get(localId)
        if (ch) this._closeChannel(ch)
        return
      }
      case MSG.CHANNEL_WINDOW_ADJUST:
        return
      default:
        return
    }
  }

  _sendChannelData(ch, data) {
    const b = Buffer.isBuffer(data) ? data : Buffer.from(data)
    for (let off = 0; off < b.length; off += 32_768) {
      const slice = b.subarray(off, Math.min(b.length, off + 32_768))
      this._sendPacket(Buffer.concat([Buffer.from([MSG.CHANNEL_DATA]), u32(ch.remoteId), sshStr(slice)]))
    }
  }

  _sendChannelExtData(ch, dataType, data) {
    const b = Buffer.isBuffer(data) ? data : Buffer.from(data)
    this._sendPacket(Buffer.concat([Buffer.from([MSG.CHANNEL_EXTENDED_DATA]), u32(ch.remoteId), u32(dataType), sshStr(b)]))
  }

  _sendExitStatus(ch, code) {
    this._sendPacket(Buffer.concat([
      Buffer.from([MSG.CHANNEL_REQUEST]),
      u32(ch.remoteId),
      sshStr('exit-status'),
      Buffer.from([0]),
      u32(code >>> 0),
    ]))
  }

  _sendChannelEof(ch) {
    if (ch.eofSent) return
    ch.eofSent = true
    this._sendPacket(Buffer.concat([Buffer.from([MSG.CHANNEL_EOF]), u32(ch.remoteId)]))
  }

  _closeChannel(ch) {
    if (!this.channels.has(ch.localId)) return
    this.channels.delete(ch.localId)
    try { ch.pty?.close() } catch {}
    try { ch.vsockStream?.close() } catch {}
    this._sendPacket(Buffer.concat([Buffer.from([MSG.CHANNEL_CLOSE]), u32(ch.remoteId)]))
  }

  _cleanupChannels() {
    for (const ch of [...this.channels.values()]) {
      try { ch.pty?.close() } catch {}
      try { ch.vsockStream?.close() } catch {}
    }
    this.channels.clear()
  }

  close() {
    this._cleanupChannels()
    this.socket.destroy()
  }
}

/** Guest account names execd accepts (it creates them on first use). */
export const GUEST_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/

/**
 * Default login -> guest account policy. A key login runs as the account it names
 * (`ssh alice@box.tendril` is Linux user `alice`; any authorized key may name any account, root
 * included, so pass `authorizeKey`/`guestUser` to pin keys to accounts). A session that arrives
 * over page signals (`actor`) runs as root, since the page already admitted it as a writer.
 */
export function defaultGuestUser({ login, actor }) {
  return actor ? 'root' : login
}

/**
 * A guest account name from the name a participant chose on the page: lowercase ASCII letters,
 * digits and dashes, at most 24 characters, else `anon-<first 4 hex of their key>`.
 */
export function guestAccountName(displayName, actor = '') {
  const slug = String(displayName ?? '')
    .normalize('NFKD').replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^[^a-z]+|-+$/gu, '').slice(0, 24).replace(/-+$/u, '')
  if (slug && GUEST_USER_RE.test(slug) && slug !== 'root') return slug
  const tag = String(actor).replace(/[^0-9a-f]/giu, '').slice(0, 4).toLowerCase()
  return tag ? `anon-${tag}` : 'anon'
}

/**
 * The principal a guest account records: an account id or device key as is when the guest takes it
 * (at most 128 of `[A-Za-z0-9_.-]`), else its SHA-256 (a 3904-hex ML-DSA key, `kind:id` account ids).
 */
export function guestPrincipal(id) {
  const text = String(id)
  return /^[A-Za-z0-9_.-]{1,128}$/u.test(text) ? text : `sha256-${crypto.createHash('sha256').update(text).digest('hex')}`
}

/** Who a page participant is, from a Chronolog session's member list: `{ accountId, displayName }` or null. */
export function describeMemberFromApp(app) {
  return async actor => {
    const members = typeof app?.members === 'function' ? await app.members() : []
    const m = (members ?? []).find(x => x.principalHex === actor)
    return m ? { accountId: m.accountId ?? null, displayName: m.displayName ?? null } : null
  }
}

/**
 * Login policy for a machine its page's participants share. Key logins run as the account they name
 * (`defaultGuestUser`). A participant arriving over page signals runs as root only when `isOwner`
 * says so (the machine's host, the page's administrators); everyone else gets their own guest
 * account, keyed by their Chronolog account id when the page knows one (one account across a
 * person's devices), else by their device key, and named after the name they chose on the page
 * (`describe(actor)` -> `{ accountId, displayName }`). The principal is stored with the account in
 * the guest (`machine.listGuestAccounts()`), and `chronolog who` shows the participant's name.
 */
export function participantGuestUser({ machine, isOwner = async () => false, describe = async () => null }) {
  return async ({ login, actor, keyBlob }) => {
    if (!actor) return defaultGuestUser({ login, actor, keyBlob })
    if (await isOwner(actor)) return { user: 'root', label: 'owner' }
    const who = (await describe(actor)) ?? {}
    const principal = guestPrincipal(who.accountId ?? actor)
    const { user } = await machine.ensureGuestAccount({
      principal,
      name: guestAccountName(who.displayName, actor),
      displayName: who.displayName ?? null,
    })
    return { user, label: who.displayName || user }
  }
}

export class TendrilSshServer {
  constructor({
    machine,
    app = machine?.app,
    vfsTopic = machine?.vfsTopic ?? 'vfs',
    hostKey = null,
    authorizedKeys = [],
    authorizeKey = null,
    allowNoAuth = false,
    guestUser = defaultGuestUser,
  }) {
    this.machine = machine
    this.app = app
    this.vfsTopic = vfsTopic
    this.hostKey = hostKey ?? crypto.generateKeyPairSync('ed25519')
    this.hostKeyBlob = encodeOpenSshEd25519PublicKey(this.hostKey.publicKey)
    this.authorizedKeyBlobs = authorizedKeys.map(k =>
      Buffer.isBuffer(k) ? k : (typeof k === 'string' ? parseAuthorizedKeyLine(k) : encodeOpenSshEd25519PublicKey(k)),
    ).filter(Boolean)
    this._authorizeKey = authorizeKey
    this.allowNoAuth = allowNoAuth
    this._guestUser = guestUser
    this._server = null
    this._conns = new Set()
    this.port = 0
    this.host = '127.0.0.1'
  }

  /**
   * The guest Linux account an authenticated login runs as, `{ user, label }` (`label` names the
   * session in `chronolog who`), or `null` to refuse it. The `guestUser` policy returns a user name
   * or `{ user, label }`; anything but `'root'` or a valid account name (`GUEST_USER_RE`) refuses.
   */
  async resolveGuestUser({ login, actor = null, keyBlob = null }) {
    const answer = await this._guestUser({ login, actor, keyBlob })
    const user = typeof answer === 'string' ? answer : answer?.user
    const label = typeof answer === 'object' && answer && typeof answer.label === 'string' ? answer.label.slice(0, 64) : null
    if (user === 'root' || (typeof user === 'string' && GUEST_USER_RE.test(user))) return { user, label }
    return null
  }

  async isKeyAuthorized({ user, alg, blob }) {
    if (!SUPPORTED_USERAUTH_ALGS.has(alg)) return false
    if (this._authorizeKey) {
      return Boolean(await this._authorizeKey({ user, alg, blob }))
    }
    return this.authorizedKeyBlobs.some(k => k.equals(blob))
  }

  /** Attach an arbitrary duplex stream (e.g. from `ProxyCommand` over `ephemeral-shared` or Unix socket). */
  handleStream(socket) {
    const conn = new SshConnection(socket, this)
    this._conns.add(conn)
    socket.on('close', () => this._conns.delete(conn))
    return conn
  }

  async listen({ host = '127.0.0.1', port = 0, unixSocketPath = null } = {}) {
    this.host = host
    this._server = net.createServer(sock => this.handleStream(sock))
    await new Promise((resolveListen, rejectListen) => {
      this._server.once('error', rejectListen)
      if (unixSocketPath) this._server.listen(unixSocketPath, () => resolveListen())
      else this._server.listen(port, host, () => resolveListen())
    })
    const addr = this._server.address()
    this.port = typeof addr === 'object' && addr ? addr.port : 0
    return {
      host: this.host,
      port: this.port,
      unixSocketPath,
      hostKeyPublicLine: formatOpenSshPublicKey(this.hostKey.publicKey, 'chronolog-host'),
    }
  }

  /** Generate ready-to-paste `~/.ssh/config` snippet using `ProxyCommand` for zero-config `ssh <slug>.tendril`. */
  formatSshConfig({ slug = 'default', proxyCommand = null } = {}) {
    const cmd = proxyCommand ?? `tendril ssh-proxy %h`
    return [
      `Host ${slug}.tendril`,
      `  User root`,
      `  ProxyCommand ${cmd}`,
      `  StrictHostKeyChecking no`,
      `  UserKnownHostsFile /dev/null`,
    ].join('\n')
  }

  async close() {
    for (const c of [...this._conns]) c.close()
    this._conns.clear()
    if (this._server) {
      const s = this._server
      this._server = null
      await new Promise(r => s.close(r))
    }
  }
}
