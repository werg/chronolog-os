//! The host side of one `chronolog-execd` conversation over virtio-vsock, driven synchronously by the
//! guest's packets: connect to the guest's port 2000, send one JSON request line, read one JSON
//! answer line, close. No timers and no event loop: what the host sends depends only on what the
//! guest sent, so the conversation is part of the machine's deterministic run.

import { concatBytes, utf8Decode, utf8Encode } from './bytes.mjs'

const HDR = 44
const CID_HOST = 2n
const CID_GUEST = 3n
const OP = { REQUEST: 1, RESPONSE: 2, RST: 3, SHUTDOWN: 4, RW: 5, CREDIT_UPDATE: 6, CREDIT_REQUEST: 7 }
const BUF_ALLOC = 262_144
const CHUNK = 16_384
export const EXECD_PORT = 2000

/**
 * The one JSON request line a conversation sends: a command, or a liveness ping.
 * @typedef {{ op: 'ping' } | {
 *   op: 'exec', argv?: string[], cmd?: string, env: Record<string, string>, cwd?: string,
 *   account?: { user: string, uid: number }, stdinB64?: string, timeoutMs: number
 * }} ExecRequest
 */
/** @typedef {{ ok?: boolean, error?: string, exitCode?: number, stdoutB64?: string, stderrB64?: string }} ExecAnswer `chronolog-execd`'s answer line */

/**
 * @typedef {object} EncodeVsockOptions
 * @property {number} srcPort
 * @property {number} dstPort
 * @property {number} op
 * @property {number} [flags]
 * @property {number} [fwdCnt]
 * @property {Uint8Array} [payload]
 * @property {bigint} [srcCid]
 * @property {bigint} [dstCid]
 */
export function encodeVsock(/** @type {EncodeVsockOptions} */ { srcPort, dstPort, op, flags = 0, fwdCnt = 0, payload = new Uint8Array(0), srcCid = CID_HOST, dstCid = CID_GUEST }) {
  const out = new Uint8Array(HDR + payload.byteLength)
  const dv = new DataView(out.buffer)
  dv.setBigUint64(0, srcCid, true)
  dv.setBigUint64(8, dstCid, true)
  dv.setUint32(16, srcPort >>> 0, true)
  dv.setUint32(20, dstPort >>> 0, true)
  dv.setUint32(24, payload.byteLength >>> 0, true)
  dv.setUint16(28, 1, true) // stream
  dv.setUint16(30, op, true)
  dv.setUint32(32, flags >>> 0, true)
  dv.setUint32(36, BUF_ALLOC, true)
  dv.setUint32(40, fwdCnt >>> 0, true)
  out.set(payload, HDR)
  return out
}

/** @param {Uint8Array} b */
export function decodeVsock(b) {
  if (b.byteLength < HDR) return null
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const len = dv.getUint32(24, true)
  return {
    srcCid: dv.getBigUint64(0, true),
    srcPort: dv.getUint32(16, true),
    dstPort: dv.getUint32(20, true),
    type: dv.getUint16(28, true),
    op: dv.getUint16(30, true),
    flags: dv.getUint32(32, true),
    bufAlloc: dv.getUint32(36, true),
    fwdCnt: dv.getUint32(40, true),
    payload: b.subarray(HDR, Math.min(b.byteLength, HDR + len)),
  }
}

/** @typedef {NonNullable<ReturnType<typeof decodeVsock>>} VsockPacket */

export class ExecCall {
  /** `send(pkt)` queues a packet for the guest. */
  constructor(/** @type {{ localPort: number, request: ExecRequest, send: (packet: Uint8Array) => void }} */ { localPort, request, send }) {
    this.localPort = localPort
    this.send = send
    this.state = 'connecting'
    this.done = false
    /** @type {ExecAnswer | null} */
    this.answer = null
    /** @type {Error | null} */
    this.error = null
    this.fwdCnt = 0
    this.lastCredit = 0
    this.txCnt = 0
    this.peerBufAlloc = BUF_ALLOC
    this.peerFwdCnt = 0
    /** @type {Uint8Array[]} */
    this.queue = []
    /** @type {Uint8Array[]} */
    this.received = []
    const bytes = utf8Encode(`${JSON.stringify(request)}\n`)
    for (let o = 0; o < bytes.byteLength; o += CHUNK) this.queue.push(bytes.subarray(o, Math.min(bytes.byteLength, o + CHUNK)))
    this.#packet(OP.REQUEST)
  }

  /**
   * @param {number} op
   * @param {Uint8Array} [payload]
   */
  #packet(op, payload, flags = 0) {
    this.send(encodeVsock({ srcPort: this.localPort, dstPort: EXECD_PORT, op, flags, fwdCnt: this.fwdCnt, payload }))
  }

  #flushWrites() {
    while (this.state === 'open' && this.queue.length > 0) {
      const free = this.peerBufAlloc - ((this.txCnt - this.peerFwdCnt) >>> 0)
      if (free <= 0) return
      const next = this.queue[0]
      const part = next.byteLength <= free ? next : next.subarray(0, free)
      if (part === next) this.queue.shift()
      else this.queue[0] = next.subarray(free)
      this.txCnt = (this.txCnt + part.byteLength) >>> 0
      this.#packet(OP.RW, part)
    }
  }

  /** @param {Error | null} error */
  #finish(error) {
    if (this.done) return
    this.done = true
    if (error) this.error = error
    if (this.state !== 'closed') {
      this.state = 'closed'
      this.#packet(OP.RST)
    }
  }

  /**
   * A packet from the guest for this conversation's port.
   * @param {VsockPacket} p
   */
  onPacket(p) {
    this.peerBufAlloc = p.bufAlloc || this.peerBufAlloc
    this.peerFwdCnt = p.fwdCnt
    switch (p.op) {
      case OP.RESPONSE:
        this.state = 'open'
        this.#flushWrites()
        return
      case OP.RW: {
        if (p.payload.byteLength === 0 || this.done) return
        this.fwdCnt = (this.fwdCnt + p.payload.byteLength) >>> 0
        this.received.push(p.payload.slice())
        if (((this.fwdCnt - this.lastCredit) >>> 0) >= 65_536) {
          this.lastCredit = this.fwdCnt
          this.#packet(OP.CREDIT_UPDATE)
        }
        if (p.payload.indexOf(0x0a) >= 0) {
          const all = concatBytes(this.received)
          const line = utf8Decode(all.subarray(0, all.indexOf(0x0a)))
          try { this.answer = JSON.parse(line) } catch (e) { this.#finish(new Error('EXECD_BAD_ANSWER')); return }
          this.#finish(null)
        }
        return
      }
      case OP.CREDIT_UPDATE:
        this.#flushWrites()
        return
      case OP.CREDIT_REQUEST:
        this.lastCredit = this.fwdCnt
        this.#packet(OP.CREDIT_UPDATE)
        return
      case OP.SHUTDOWN:
      case OP.RST:
        this.state = 'closed'
        if (!this.done) this.#finish(new Error(p.op === OP.RST ? 'EXECD_REFUSED' : 'EXECD_CLOSED'))
        return
      default:
    }
  }
}

/**
 * Answer a packet for no conversation of ours (a guest-initiated connection, a stale port) with RST.
 * @param {VsockPacket} p
 * @param {(packet: Uint8Array) => void} send
 */
export function refuse(p, send) {
  if (p.op === OP.RST) return
  send(encodeVsock({ srcPort: p.dstPort, dstPort: p.srcPort, op: OP.RST, dstCid: p.srcCid }))
}
