//! Host-side VirtIO-Vsock (`AF_VSOCK`, Host CID 2 <-> Guest CID 3) stream multiplexer.
//!
//! Speaks the standard Linux `virtio_vsock_hdr` (44-byte little-endian) protocol over
//! `PersistentNativeRiscvJet.vsockPushRx()` / `vsockDrainTx()`:
//! - Host-initiated streams (`connect(guestPort)`) -> `chronolog-execd` (exec, PTY, TCP port forward, MCP/LSP)
//! - Guest-initiated streams (`listen(hostPort, handler)`) -> Filtered `SSH_AUTH_SOCK` (port 2022) & Egress Proxy (port 2080)

import { EventEmitter } from 'node:events'

export const VMADDR_CID_HOST = 2n
export const VMADDR_CID_GUEST = 3n

export const VSOCK_TYPE_STREAM = 1

export const VSOCK_OP = Object.freeze({
  INVALID: 0,
  REQUEST: 1,
  RESPONSE: 2,
  RST: 3,
  SHUTDOWN: 4,
  RW: 5,
  CREDIT_UPDATE: 6,
  CREDIT_REQUEST: 7,
})

const HDR_LEN = 44
const DEFAULT_BUF_ALLOC = 262_144
const MAX_CHUNK_BYTES = 16_384

export function encodeVsockPacket({
  srcCid = VMADDR_CID_HOST,
  dstCid = VMADDR_CID_GUEST,
  srcPort,
  dstPort,
  op,
  flags = 0,
  bufAlloc = DEFAULT_BUF_ALLOC,
  fwdCnt = 0,
  payload = new Uint8Array(0),
}) {
  const out = new Uint8Array(HDR_LEN + payload.byteLength)
  const dv = new DataView(out.buffer)
  dv.setBigUint64(0, BigInt(srcCid), true)
  dv.setBigUint64(8, BigInt(dstCid), true)
  dv.setUint32(16, srcPort >>> 0, true)
  dv.setUint32(20, dstPort >>> 0, true)
  dv.setUint32(24, payload.byteLength >>> 0, true)
  dv.setUint16(28, VSOCK_TYPE_STREAM, true)
  dv.setUint16(30, op & 0xffff, true)
  dv.setUint32(32, flags >>> 0, true)
  dv.setUint32(36, bufAlloc >>> 0, true)
  dv.setUint32(40, fwdCnt >>> 0, true)
  if (payload.byteLength > 0) out.set(payload, HDR_LEN)
  return out
}

export function decodeVsockPacket(buf) {
  if (buf.byteLength < HDR_LEN) return null
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const len = dv.getUint32(24, true)
  return {
    srcCid: dv.getBigUint64(0, true),
    dstCid: dv.getBigUint64(8, true),
    srcPort: dv.getUint32(16, true),
    dstPort: dv.getUint32(20, true),
    len,
    type: dv.getUint16(28, true),
    op: dv.getUint16(30, true),
    flags: dv.getUint32(32, true),
    bufAlloc: dv.getUint32(36, true),
    fwdCnt: dv.getUint32(40, true),
    payload: len > 0 ? buf.subarray(HDR_LEN, Math.min(buf.byteLength, HDR_LEN + len)) : new Uint8Array(0),
  }
}

export class VsockStream extends EventEmitter {
  constructor(mux, { localPort, remotePort, guestCid = VMADDR_CID_GUEST }) {
    super()
    this._mux = mux
    this.localPort = localPort >>> 0
    this.remotePort = remotePort >>> 0
    this.guestCid = guestCid
    this.state = 'connecting' // connecting | open | closed
    this.fwdCnt = 0
    this._lastCreditSent = 0
    this.peerBufAlloc = DEFAULT_BUF_ALLOC
    this.peerFwdCnt = 0
    this.txCnt = 0
    this._writeQueue = []
  }

  get key() {
    return `${this.localPort}:${this.remotePort}`
  }

  write(data) {
    if (this.state === 'closed') return false
    const bytes = data instanceof Uint8Array ? data : typeof data === 'string' ? new TextEncoder().encode(data) : Uint8Array.from(data)
    if (bytes.byteLength === 0) return true
    for (let off = 0; off < bytes.byteLength; off += MAX_CHUNK_BYTES) {
      const chunk = bytes.subarray(off, Math.min(bytes.byteLength, off + MAX_CHUNK_BYTES))
      this._writeQueue.push(chunk.slice())
    }
    this._flushWrites()
    return true
  }

  _flushWrites() {
    if (this.state !== 'open') return
    while (this._writeQueue.length > 0) {
      const next = this._writeQueue[0]
      const peerFree = this.peerBufAlloc - ((this.txCnt - this.peerFwdCnt) >>> 0)
      if (peerFree < next.byteLength && peerFree > 0) {
        const part = next.subarray(0, peerFree)
        this._writeQueue[0] = next.subarray(peerFree)
        this.txCnt = (this.txCnt + part.byteLength) >>> 0
        this._sendPacket(VSOCK_OP.RW, part)
        break
      }
      if (peerFree <= 0) break
      this._writeQueue.shift()
      this.txCnt = (this.txCnt + next.byteLength) >>> 0
      this._sendPacket(VSOCK_OP.RW, next)
    }
  }

  end(data) {
    if (data) this.write(data)
    if (this.state === 'open') {
      this._sendPacket(VSOCK_OP.SHUTDOWN, new Uint8Array(0), 2) // SHUTDOWN_SEND
    }
  }

  close() {
    if (this.state === 'closed') return
    this.state = 'closed'
    this._sendPacket(VSOCK_OP.RST)
    this._mux._removeStream(this)
    this.emit('close')
  }

  _sendPacket(op, payload = new Uint8Array(0), flags = 0) {
    const pkt = encodeVsockPacket({
      srcCid: VMADDR_CID_HOST,
      dstCid: this.guestCid,
      srcPort: this.localPort,
      dstPort: this.remotePort,
      op,
      flags,
      bufAlloc: DEFAULT_BUF_ALLOC,
      fwdCnt: this.fwdCnt,
      payload,
    })
    this._mux._emitToGuest(pkt)
  }

  _onGuestData(payload) {
    if (payload.byteLength === 0) return
    this.fwdCnt = (this.fwdCnt + payload.byteLength) >>> 0
    // A Buffer in Node (callers read it as one), plain bytes in a browser
    this.emit('data', globalThis.Buffer ? globalThis.Buffer.from(payload) : payload.slice())
    if (((this.fwdCnt - this._lastCreditSent) >>> 0) >= 65_536) {
      this._lastCreditSent = this.fwdCnt
      this._sendPacket(VSOCK_OP.CREDIT_UPDATE)
    }
  }
}

export class VsockHostMux {
  constructor({ sendToGuest, guestCid = VMADDR_CID_GUEST }) {
    this._sendToGuest = sendToGuest
    this._guestCid = BigInt(guestCid)
    this._streams = new Map() // `${localPort}:${remotePort}` -> VsockStream
    this._listeners = new Map() // hostPort -> fn(stream)
    this._nextEphemeralPort = 40_000 + Math.floor(Math.random() * 20_000)
    this._pendingConnects = new Map() // key -> { resolve, reject, timer }
  }

  _emitToGuest(pkt) {
    this._sendToGuest(pkt)
  }

  _removeStream(stream) {
    this._streams.delete(stream.key)
  }

  /** Register a host listener on `hostPort` (Host CID 2) for guest-initiated `AF_VSOCK` connections. */
  listen(hostPort, handler) {
    this._listeners.set(hostPort >>> 0, handler)
    return () => this._listeners.delete(hostPort >>> 0)
  }

  /** Open a host -> guest `AF_VSOCK` stream to `(guestCid, guestPort)`. */
  connect(guestPort, { timeoutMs = 10_000 } = {}) {
    const localPort = this._nextEphemeralPort++
    if (this._nextEphemeralPort > 65_000) this._nextEphemeralPort = 40_000
    const stream = new VsockStream(this, {
      localPort,
      remotePort: guestPort >>> 0,
      guestCid: this._guestCid,
    })
    this._streams.set(stream.key, stream)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pendingConnects.delete(stream.key)) {
          stream.close()
          reject(new Error(`VSOCK_CONNECT_TIMEOUT:port=${guestPort}`))
        }
      }, timeoutMs)
      timer.unref?.()
      this._pendingConnects.set(stream.key, { resolve, reject, timer, stream })
      stream._sendPacket(VSOCK_OP.REQUEST)
    })
  }

  /** Process one raw 44-byte-header `virtio_vsock_pkt` transmitted by the Linux guest. */
  handleGuestPacket(rawPkt) {
    const pkt = decodeVsockPacket(rawPkt)
    if (!pkt || pkt.type !== VSOCK_TYPE_STREAM) return
    const key = `${pkt.dstPort}:${pkt.srcPort}`

    if (pkt.op === VSOCK_OP.REQUEST) {
      const handler = this._listeners.get(pkt.dstPort)
      if (!handler) {
        this._emitToGuest(encodeVsockPacket({
          srcCid: VMADDR_CID_HOST,
          dstCid: pkt.srcCid,
          srcPort: pkt.dstPort,
          dstPort: pkt.srcPort,
          op: VSOCK_OP.RST,
        }))
        return
      }
      const stream = new VsockStream(this, {
        localPort: pkt.dstPort,
        remotePort: pkt.srcPort,
        guestCid: pkt.srcCid,
      })
      stream.state = 'open'
      stream.peerBufAlloc = pkt.bufAlloc || DEFAULT_BUF_ALLOC
      stream.peerFwdCnt = pkt.fwdCnt
      this._streams.set(stream.key, stream)
      stream._sendPacket(VSOCK_OP.RESPONSE)
      try {
        handler(stream)
      } catch {
        stream.close()
      }
      return
    }

    const stream = this._streams.get(key)
    if (!stream) {
      if (pkt.op !== VSOCK_OP.RST) {
        this._emitToGuest(encodeVsockPacket({
          srcCid: VMADDR_CID_HOST,
          dstCid: pkt.srcCid,
          srcPort: pkt.dstPort,
          dstPort: pkt.srcPort,
          op: VSOCK_OP.RST,
        }))
      }
      return
    }

    stream.peerBufAlloc = pkt.bufAlloc || stream.peerBufAlloc
    stream.peerFwdCnt = pkt.fwdCnt

    switch (pkt.op) {
      case VSOCK_OP.RESPONSE: {
        stream.state = 'open'
        const pending = this._pendingConnects.get(key)
        if (pending) {
          clearTimeout(pending.timer)
          this._pendingConnects.delete(key)
          pending.resolve(stream)
        }
        stream._flushWrites()
        break
      }
      case VSOCK_OP.RW: {
        stream._onGuestData(pkt.payload)
        break
      }
      case VSOCK_OP.CREDIT_UPDATE: {
        stream._flushWrites()
        break
      }
      case VSOCK_OP.CREDIT_REQUEST: {
        stream._lastCreditSent = stream.fwdCnt
        stream._sendPacket(VSOCK_OP.CREDIT_UPDATE)
        break
      }
      case VSOCK_OP.SHUTDOWN: {
        stream.emit('end')
        if ((pkt.flags & 3) === 3 || stream.state === 'closed') {
          stream.state = 'closed'
          this._streams.delete(key)
          stream._sendPacket(VSOCK_OP.RST)
          stream.emit('close')
        }
        break
      }
      case VSOCK_OP.RST: {
        const pending = this._pendingConnects.get(key)
        if (pending) {
          clearTimeout(pending.timer)
          this._pendingConnects.delete(key)
          pending.reject(new Error(`VSOCK_CONNECTION_REFUSED:port=${stream.remotePort}`))
        }
        stream.state = 'closed'
        this._streams.delete(key)
        stream.emit('close')
        break
      }
      default:
        break
    }
  }

  closeAll() {
    for (const pending of this._pendingConnects.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('VSOCK_MUX_CLOSED'))
    }
    this._pendingConnects.clear()
    for (const s of [...this._streams.values()]) {
      s.state = 'closed'
      s.emit('close')
    }
    this._streams.clear()
  }
}
