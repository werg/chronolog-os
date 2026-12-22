//! The 9P2000.L wire codec, runnable in the reducer sandbox.
//! Spec: Linux v9fs 9P2000.L (`include/net/9p/9p.h`).

import { utf8Decode, utf8Encode } from './bytes.mjs'

export const P9_TYPE = Object.freeze({
  Tlerror: 6, Rlerror: 7,
  Tstatfs: 8, Rstatfs: 9,
  Tlopen: 12, Rlopen: 13,
  Tlcreate: 14, Rlcreate: 15,
  Tsymlink: 16, Rsymlink: 17,
  Treadlink: 22, Rreadlink: 23,
  Tgetattr: 24, Rgetattr: 25,
  Tsetattr: 26, Rsetattr: 27,
  Treaddir: 40, Rreaddir: 41,
  Tfsync: 50, Rfsync: 51,
  Tlock: 52, Rlock: 53,
  Tgetlock: 54, Rgetlock: 55,
  Tlink: 70, Rlink: 71,
  Tmkdir: 72, Rmkdir: 73,
  Trenameat: 74, Rrenameat: 75,
  Tunlinkat: 76, Runlinkat: 77,
  Tversion: 100, Rversion: 101,
  Tattach: 104, Rattach: 105,
  Tflush: 108, Rflush: 109,
  Twalk: 110, Rwalk: 111,
  Tread: 116, Rread: 117,
  Twrite: 118, Rwrite: 119,
  Tclunk: 120, Rclunk: 121,
})

export const P9_QID_TYPE = Object.freeze({
  DIR: 0x80,
  SYMLINK: 0x02,
  FILE: 0x00,
})

export const P9_ERRNO = Object.freeze({
  EPERM: 1,
  ENOENT: 2,
  EIO: 5,
  EACCES: 13,
  EEXIST: 17,
  ENOTDIR: 20,
  EISDIR: 21,
  EINVAL: 22,
  EROFS: 30,
  ENOTEMPTY: 39,
  EOPNOTSUPP: 95,
})

/** @typedef {typeof P9_TYPE} T */
/** @typedef {{ type: number, version: number, path: bigint | number }} Qid `type`: a `P9_QID_TYPE` */
/**
 * One `Rreaddir` entry, named by `name` or its UTF-8 `nameBytes`.
 * @typedef {{ qid: Qid, offset: bigint, type: number, name?: string, nameBytes?: Uint8Array }} DirEntry
 */
/**
 * A message to encode, by `type`; an optional field has a default on the wire.
 * @typedef {{ tag?: number } & (
 *   | { type: T['Tversion'] | T['Rversion'], msize: number, version: string }
 *   | { type: T['Tattach'], fid: number, afid?: number, uname?: string, aname?: string, nUname?: number }
 *   | { type: T['Rattach'] | T['Rsymlink'] | T['Rmkdir'], qid: Qid }
 *   | { type: T['Twalk'], fid: number, newfid: number, wnames: string[] }
 *   | { type: T['Rwalk'], qids: Qid[] }
 *   | { type: T['Tlopen'], fid: number, flags?: number }
 *   | { type: T['Rlopen'] | T['Rlcreate'], qid: Qid, iounit?: number }
 *   | { type: T['Tlcreate'], fid: number, name: string, flags?: number, mode?: number, gid?: number }
 *   | { type: T['Tread'] | T['Treaddir'], fid: number, offset: bigint | number, count: number }
 *   | { type: T['Rread'], data: Uint8Array }
 *   | { type: T['Twrite'], fid: number, offset: bigint | number, data: Uint8Array }
 *   | { type: T['Rwrite'], count: number }
 *   | { type: T['Tgetattr'], fid: number, requestMask?: bigint }
 *   | { type: T['Rgetattr'], qid: Qid, mode: number, size: bigint, valid?: bigint, uid?: number, gid?: number, nlink?: bigint, mtimeSec?: bigint }
 *   | { type: T['Tsetattr'], fid: number, valid: number, mode: number, uid: number, gid: number, size: bigint }
 *   | { type: T['Tstatfs'] | T['Treadlink'] | T['Tclunk'], fid: number }
 *   | { type: T['Rreadlink'], target?: string }
 *   | { type: T['Tfsync'], fid: number, datasync?: number }
 *   | { type: T['Tflush'], oldtag: number }
 *   | { type: T['Rreaddir'], entries?: DirEntry[] }
 *   | { type: T['Tsymlink'], fid: number, name: string, symtgt: string, gid?: number }
 *   | { type: T['Tlock'], fid: number, lockType?: number, flags?: number, start?: bigint, length?: bigint, procId?: number, clientId?: string }
 *   | { type: T['Rlock'], status?: number }
 *   | { type: T['Tgetlock'], fid: number, lockType?: number, start?: bigint, length?: bigint, procId?: number, clientId?: string }
 *   | { type: T['Rgetlock'], lockType?: number, start?: bigint, length?: bigint, procId?: number, clientId?: string }
 *   | { type: T['Tlink'], dfid: number, fid: number, name: string }
 *   | { type: T['Tmkdir'], dfid: number, name: string, mode?: number, gid?: number }
 *   | { type: T['Trenameat'], olddirfid: number, oldname: string, newdirfid: number, newname: string }
 *   | { type: T['Tunlinkat'], dfid: number, name: string, flags?: number }
 *   | { type: T['Rstatfs'] | T['Rsetattr'] | T['Rfsync'] | T['Rflush'] | T['Rlink'] | T['Rrenameat'] | T['Runlinkat'] | T['Rclunk'] }
 *   | { type: T['Rlerror'], ecode: number }
 * )} P9Message
 */
/**
 * A decoded message: every field its type carries on the wire.
 * @typedef {P9Message extends infer M ? M extends unknown ? Required<M> : never : never} DecodedP9Message
 */

class Writer {
  constructor(initialCap = 256) {
    this.buf = new Uint8Array(initialCap)
    this.dv = new DataView(this.buf.buffer)
    this.pos = 7
  }
  /** @param {number} extra */
  #ensure(extra) {
    const need = this.pos + extra
    if (need <= this.buf.byteLength) return
    let cap = this.buf.byteLength
    while (cap < need) cap *= 2
    const next = new Uint8Array(cap)
    next.set(this.buf.subarray(0, this.pos), 0)
    this.buf = next
    this.dv = new DataView(next.buffer)
  }
  /** @param {number} v */
  u8(v) { this.#ensure(1); this.buf[this.pos++] = v & 0xff }
  /** @param {number} v */
  u16(v) { this.#ensure(2); this.dv.setUint16(this.pos, v, true); this.pos += 2 }
  /** @param {number} v */
  u32(v) { this.#ensure(4); this.dv.setUint32(this.pos, v >>> 0, true); this.pos += 4 }
  /** @param {number | bigint} v */
  u64(v) { this.#ensure(8); this.dv.setBigUint64(this.pos, typeof v === 'bigint' ? v : BigInt(v), true); this.pos += 8 }
  /** @param {Uint8Array} u8 */
  bytes(u8) { const n = u8.byteLength; this.#ensure(n); this.buf.set(u8, this.pos); this.pos += n }
  /** @param {string} s */
  str(s) { const b = utf8Encode(s); this.u16(b.byteLength); this.bytes(b) }
  /** @param {Qid} q */
  qid(q) { this.u8(q.type); this.u32(q.version); this.u64(q.path) }
  /**
   * @param {number} type
   * @param {number} tag
   */
  finish(type, tag) {
    const total = this.pos
    this.dv.setUint32(0, total, true)
    this.buf[4] = type
    this.dv.setUint16(5, tag, true)
    return this.buf.subarray(0, total)
  }
}

class Reader {
  /** @param {Uint8Array} buf */
  constructor(buf) { this.buf = buf; this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength); this.pos = 0 }
  u8() { return this.buf[this.pos++] }
  u16() { const v = this.dv.getUint16(this.pos, true); this.pos += 2; return v }
  u32() { const v = this.dv.getUint32(this.pos, true); this.pos += 4; return v }
  u64() { const v = this.dv.getBigUint64(this.pos, true); this.pos += 8; return v }
  /** @param {number} n */
  bytes(n) { const s = this.buf.subarray(this.pos, this.pos + n); this.pos += n; return s }
  str() { const n = this.u16(); const s = utf8Decode(this.buf.subarray(this.pos, this.pos + n)); this.pos += n; return s }
  qid() { return { type: this.u8(), version: this.u32(), path: this.u64() } }
}

/** @param {P9Message} msg */
export function encodeP9Message(msg) {
  let cap = 256
  if (msg.type === P9_TYPE.Rread) cap = 11 + msg.data.byteLength
  else if (msg.type === P9_TYPE.Twrite) cap = 23 + msg.data.byteLength
  else if (msg.type === P9_TYPE.Rreaddir) cap = Math.max(256, 11 + (msg.entries?.length ?? 0) * 48)
  const w = new Writer(cap)
  switch (msg.type) {
    case P9_TYPE.Tversion:
    case P9_TYPE.Rversion:
      w.u32(msg.msize); w.str(msg.version); break
    case P9_TYPE.Tattach:
      w.u32(msg.fid); w.u32(msg.afid ?? 0xffffffff); w.str(msg.uname ?? 'root'); w.str(msg.aname ?? ''); w.u32(msg.nUname ?? 0); break
    case P9_TYPE.Rattach:
      w.qid(msg.qid); break
    case P9_TYPE.Twalk:
      w.u32(msg.fid); w.u32(msg.newfid); w.u16(msg.wnames.length)
      for (const n of msg.wnames) w.str(n)
      break
    case P9_TYPE.Rwalk:
      w.u16(msg.qids.length)
      for (const q of msg.qids) w.qid(q)
      break
    case P9_TYPE.Tlopen:
      w.u32(msg.fid); w.u32(msg.flags ?? 0); break
    case P9_TYPE.Rlopen:
    case P9_TYPE.Rlcreate:
      w.qid(msg.qid); w.u32(msg.iounit ?? 65536); break
    case P9_TYPE.Tlcreate:
      w.u32(msg.fid); w.str(msg.name); w.u32(msg.flags ?? 0); w.u32(msg.mode ?? 0o644); w.u32(msg.gid ?? 0); break
    case P9_TYPE.Tread:
      w.u32(msg.fid); w.u64(msg.offset); w.u32(msg.count); break
    case P9_TYPE.Rread:
      w.u32(msg.data.byteLength); w.bytes(msg.data); break
    case P9_TYPE.Twrite:
      w.u32(msg.fid); w.u64(msg.offset); w.u32(msg.data.byteLength); w.bytes(msg.data); break
    case P9_TYPE.Rwrite:
      w.u32(msg.count); break
    case P9_TYPE.Tgetattr:
      w.u32(msg.fid); w.u64(msg.requestMask ?? 0x7ffn); break
    case P9_TYPE.Rgetattr:
      w.u64(msg.valid ?? 0x7ffn); w.qid(msg.qid); w.u32(msg.mode); w.u32(msg.uid ?? 0); w.u32(msg.gid ?? 0)
      w.u64(msg.nlink ?? 1n); w.u64(0n); w.u64(msg.size); w.u64(4096n); w.u64(BigInt(Math.ceil(Number(msg.size) / 512)))
      w.u64(msg.mtimeSec ?? 0n); w.u64(0n); w.u64(msg.mtimeSec ?? 0n); w.u64(0n); w.u64(msg.mtimeSec ?? 0n); w.u64(0n)
      w.u64(0n); w.u64(0n); w.u64(0n); w.u64(BigInt(msg.qid.version ?? 0))
      break
    case P9_TYPE.Rstatfs:
      w.u32(0x01021997); w.u32(4096); w.u64(1048576n); w.u64(524288n); w.u64(524288n)
      w.u64(65536n); w.u64(32768n); w.u64(0n); w.u32(255)
      break
    case P9_TYPE.Treadlink:
      w.u32(msg.fid); break
    case P9_TYPE.Rreadlink:
      w.str(msg.target ?? '')
      break
    case P9_TYPE.Tfsync:
      w.u32(msg.fid); w.u32(msg.datasync ?? 0); break
    case P9_TYPE.Rreaddir: {
      const countPos = w.pos
      w.u32(0)
      const dataStart = w.pos
      for (const e of msg.entries ?? []) {
        w.qid(e.qid)
        w.u64(e.offset)
        w.u8(e.type)
        const name = e.nameBytes ?? utf8Encode(/** @type {string} */ (e.name))
        w.u16(name.byteLength); w.bytes(name)
      }
      w.dv.setUint32(countPos, w.pos - dataStart, true)
      break
    }
    case P9_TYPE.Tsymlink:
      w.u32(msg.fid); w.str(msg.name); w.str(msg.symtgt); w.u32(msg.gid ?? 0); break
    case P9_TYPE.Rsymlink:
      w.qid(msg.qid); break
    case P9_TYPE.Tlock:
      w.u32(msg.fid); w.u8(msg.lockType ?? 1); w.u32(msg.flags ?? 0); w.u64(msg.start ?? 0n); w.u64(msg.length ?? 0n); w.u32(msg.procId ?? 0); w.str(msg.clientId ?? ''); break
    case P9_TYPE.Rlock:
      w.u8(msg.status ?? 0); break
    case P9_TYPE.Tgetlock:
      w.u32(msg.fid); w.u8(msg.lockType ?? 2); w.u64(msg.start ?? 0n); w.u64(msg.length ?? 0n); w.u32(msg.procId ?? 0); w.str(msg.clientId ?? ''); break
    case P9_TYPE.Rgetlock:
      w.u8(msg.lockType ?? 2); w.u64(msg.start ?? 0n); w.u64(msg.length ?? 0n); w.u32(msg.procId ?? 0); w.str(msg.clientId ?? ''); break
    case P9_TYPE.Tlink:
      w.u32(msg.dfid); w.u32(msg.fid); w.str(msg.name); break
    case P9_TYPE.Tmkdir:
      w.u32(msg.dfid); w.str(msg.name); w.u32(msg.mode ?? 0o755); w.u32(msg.gid ?? 0); break
    case P9_TYPE.Rmkdir:
      w.qid(msg.qid); break
    case P9_TYPE.Trenameat:
      w.u32(msg.olddirfid); w.str(msg.oldname); w.u32(msg.newdirfid); w.str(msg.newname); break
    case P9_TYPE.Tunlinkat:
      w.u32(msg.dfid); w.str(msg.name); w.u32(msg.flags ?? 0); break
    case P9_TYPE.Rsetattr:
    case P9_TYPE.Rfsync:
    case P9_TYPE.Rflush:
    case P9_TYPE.Rlink:
    case P9_TYPE.Rrenameat:
    case P9_TYPE.Runlinkat:
    case P9_TYPE.Rclunk:
      break
    case P9_TYPE.Tclunk:
      w.u32(msg.fid); break
    case P9_TYPE.Rlerror:
      w.u32(msg.ecode); break
    default:
      throw new Error(`P9_ENCODE_UNSUPPORTED:${msg.type}`)
  }
  return w.finish(msg.type, msg.tag ?? 0)
}

/**
 * @param {Uint8Array} buf
 * @returns {DecodedP9Message}
 */
export function decodeP9Message(buf) {
  const r = new Reader(buf)
  const size = r.u32()
  if (size > buf.byteLength) throw new Error(`P9_SIZE_MISMATCH:${size}>${buf.byteLength}`)
  const type = r.u8()
  const tag = r.u16()
  switch (type) {
    case P9_TYPE.Tversion:
    case P9_TYPE.Rversion:
      return { type, tag, msize: r.u32(), version: r.str() }
    case P9_TYPE.Tattach:
      return { type, tag, fid: r.u32(), afid: r.u32(), uname: r.str(), aname: r.str(), nUname: r.u32() }
    case P9_TYPE.Rattach:
      return { type, tag, qid: r.qid() }
    case P9_TYPE.Twalk: {
      const fid = r.u32(), newfid = r.u32(), nw = r.u16()
      /** @type {string[]} */
      const wnames = []
      for (let i = 0; i < nw; i++) wnames.push(r.str())
      return { type, tag, fid, newfid, wnames }
    }
    case P9_TYPE.Rwalk: {
      const nq = r.u16()
      /** @type {Qid[]} */
      const qids = []
      for (let i = 0; i < nq; i++) qids.push(r.qid())
      return { type, tag, qids }
    }
    case P9_TYPE.Tlopen:
      return { type, tag, fid: r.u32(), flags: r.u32() }
    case P9_TYPE.Rlopen:
    case P9_TYPE.Rlcreate:
      return { type, tag, qid: r.qid(), iounit: r.u32() }
    case P9_TYPE.Tlcreate:
      return { type, tag, fid: r.u32(), name: r.str(), flags: r.u32(), mode: r.u32(), gid: r.u32() }
    case P9_TYPE.Tread:
      return { type, tag, fid: r.u32(), offset: r.u64(), count: r.u32() }
    case P9_TYPE.Rread: {
      const len = r.u32()
      return { type, tag, data: r.bytes(len) }
    }
    case P9_TYPE.Twrite: {
      const fid = r.u32(), offset = r.u64(), len = r.u32()
      return { type, tag, fid, offset, data: r.bytes(len) }
    }
    case P9_TYPE.Rwrite:
      return { type, tag, count: r.u32() }
    case P9_TYPE.Tgetattr:
      return { type, tag, fid: r.u32(), requestMask: r.u64() }
    case P9_TYPE.Tstatfs:
      return { type, tag, fid: r.u32() }
    case P9_TYPE.Treadlink:
      return { type, tag, fid: r.u32() }
    case P9_TYPE.Rreadlink:
      return { type, tag, target: r.str() }
    case P9_TYPE.Tsetattr: {
      const fid = r.u32(), valid = r.u32(), mode = r.u32(), uid = r.u32(), gid = r.u32(), size = r.u64()
      return { type, tag, fid, valid, mode, uid, gid, size }
    }
    case P9_TYPE.Treaddir:
      return { type, tag, fid: r.u32(), offset: r.u64(), count: r.u32() }
    case P9_TYPE.Tfsync:
      return { type, tag, fid: r.u32(), datasync: r.u32() }
    case P9_TYPE.Tflush:
      return { type, tag, oldtag: r.u16() }
    case P9_TYPE.Rgetattr: {
      const valid = r.u64(), qid = r.qid(), mode = r.u32(), uid = r.u32(), gid = r.u32()
      const nlink = r.u64(); r.u64()
      const size = r.u64(); r.u64(); r.u64()
      const mtimeSec = r.u64()
      return { type, tag, valid, qid, mode, uid, gid, nlink, size, mtimeSec }
    }
    case P9_TYPE.Tsymlink:
      return { type, tag, fid: r.u32(), name: r.str(), symtgt: r.str(), gid: r.u32() }
    case P9_TYPE.Rsymlink:
      return { type, tag, qid: r.qid() }
    case P9_TYPE.Tlock:
      return { type, tag, fid: r.u32(), lockType: r.u8(), flags: r.u32(), start: r.u64(), length: r.u64(), procId: r.u32(), clientId: r.str() }
    case P9_TYPE.Rlock:
      return { type, tag, status: r.u8() }
    case P9_TYPE.Tgetlock:
      return { type, tag, fid: r.u32(), lockType: r.u8(), start: r.u64(), length: r.u64(), procId: r.u32(), clientId: r.str() }
    case P9_TYPE.Rgetlock:
      return { type, tag, lockType: r.u8(), start: r.u64(), length: r.u64(), procId: r.u32(), clientId: r.str() }
    case P9_TYPE.Tlink:
      return { type, tag, dfid: r.u32(), fid: r.u32(), name: r.str() }
    case P9_TYPE.Tmkdir:
      return { type, tag, dfid: r.u32(), name: r.str(), mode: r.u32(), gid: r.u32() }
    case P9_TYPE.Rmkdir:
      return { type, tag, qid: r.qid() }
    case P9_TYPE.Trenameat:
      return { type, tag, olddirfid: r.u32(), oldname: r.str(), newdirfid: r.u32(), newname: r.str() }
    case P9_TYPE.Tunlinkat:
      return { type, tag, dfid: r.u32(), name: r.str(), flags: r.u32() }
    case P9_TYPE.Rsetattr:
    case P9_TYPE.Rfsync:
    case P9_TYPE.Rflush:
    case P9_TYPE.Rlink:
    case P9_TYPE.Rrenameat:
    case P9_TYPE.Runlinkat:
    case P9_TYPE.Rclunk:
      return { type, tag }
    case P9_TYPE.Tclunk:
      return { type, tag, fid: r.u32() }
    case P9_TYPE.Rlerror:
      return { type, tag, ecode: r.u32() }
    default:
      throw new Error(`P9_DECODE_UNSUPPORTED:${type}`)
  }
}
