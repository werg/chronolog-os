//! Per-user desktops over RFB (VNC): a small RFB 3.8 client, and a bridge that serves each page
//! participant their own desktop over an ephemeral channel.
//!
//! A guest user's desktop is their own X display (`machine.openDesktop`), so a participant sees and
//! drives only their session. The bridge carries RFB bytes between the participant's device and the
//! host, point to point; any RFB client works at the far end (noVNC in a page, `RfbClient` here).

import { EventEmitter } from 'node:events'

const SECURITY_NONE = 1
const ENC_RAW = 0
const ENC_COPYRECT = 1
const ENC_DESKTOP_SIZE = -223

/** X keysyms for keys `RfbClient.typeText` sends that are not their own character code. */
export const KEYSYM = Object.freeze({
  Return: 0xff0d, Tab: 0xff09, BackSpace: 0xff08, Escape: 0xff1b, Delete: 0xffff,
  Left: 0xff51, Up: 0xff52, Right: 0xff53, Down: 0xff54, Shift_L: 0xffe1, Control_L: 0xffe3,
})

/**
 * An RFB 3.8 client over any byte stream (`write(bytes)`, `'data'`/`'close'` events): security
 * None, 32-bit RGBX pixels, Raw and CopyRect rectangles, resizes and clipboard text. It keeps the
 * whole framebuffer (`rgba`, `width`, `height`) and emits `'update'` after each framebuffer update
 * and `'clipboard'` with text the server's user copied.
 */
export class RfbClient extends EventEmitter {
  constructor(stream, { initialBytes = null } = {}) {
    super()
    this.stream = stream
    this.width = 0
    this.height = 0
    this.name = ''
    this.rgba = new Uint8Array(0)
    this.updates = 0
    this.closed = false
    this._buf = Buffer.alloc(0)
    this._wanted = null
    stream.on('data', chunk => this._feed(chunk))
    stream.on('close', () => this._close())
    stream.on('end', () => this._close())
    if (initialBytes?.length) this._feed(initialBytes)
  }

  /** Run the handshake; resolves `{ width, height, name }`, then keeps reading server messages. */
  async connect({ shared = true } = {}) {
    const version = (await this._read(12)).toString('latin1')
    if (!/^RFB 003\.\d{3}\n$/.test(version)) throw new Error(`RFB_BAD_VERSION:${JSON.stringify(version)}`)
    this._write(Buffer.from('RFB 003.008\n', 'latin1'))
    const count = (await this._read(1))[0]
    if (count === 0) throw new Error(`RFB_REFUSED:${await this._readString()}`)
    const types = [...(await this._read(count))]
    if (!types.includes(SECURITY_NONE)) throw new Error(`RFB_NO_NONE_SECURITY:${types}`)
    this._write(Buffer.from([SECURITY_NONE]))
    if ((await this._read(4)).readUInt32BE(0) !== 0) throw new Error(`RFB_SECURITY_FAILED:${await this._readString()}`)
    this._write(Buffer.from([shared ? 1 : 0]))
    const init = await this._read(24)
    this._resize(init.readUInt16BE(0), init.readUInt16BE(2))
    this.name = (await this._read(init.readUInt32BE(20))).toString('utf8')

    // 32 bpp, depth 24, little-endian true colour with red in the lowest byte: R,G,B,X in memory.
    const pf = Buffer.alloc(20)
    pf[0] = 0
    pf.set([32, 24, 0, 1], 4)
    pf.writeUInt16BE(255, 8); pf.writeUInt16BE(255, 10); pf.writeUInt16BE(255, 12)
    pf.set([0, 8, 16], 14)
    this._write(pf)
    const encodings = [ENC_RAW, ENC_COPYRECT, ENC_DESKTOP_SIZE]
    const se = Buffer.alloc(4 + 4 * encodings.length)
    se[0] = 2
    se.writeUInt16BE(encodings.length, 2)
    encodings.forEach((e, i) => se.writeInt32BE(e, 4 + 4 * i))
    this._write(se)
    void this._loop().catch(err => { if (!this.closed) this.emit('error', err) })
    this.requestUpdate(false)
    return { width: this.width, height: this.height, name: this.name }
  }

  /** Ask for the screen (`incremental` = only what changed since the last update). */
  requestUpdate(incremental = true, x = 0, y = 0, w = this.width, h = this.height) {
    const m = Buffer.alloc(10)
    m[0] = 3
    m[1] = incremental ? 1 : 0
    m.writeUInt16BE(x, 2); m.writeUInt16BE(y, 4); m.writeUInt16BE(w, 6); m.writeUInt16BE(h, 8)
    this._write(m)
  }

  /** Resolve after the next framebuffer update (requesting one); `timeoutMs` rejects. */
  nextUpdate({ incremental = true, timeoutMs = 30_000 } = {}) {
    return new Promise((resolveUpdate, rejectUpdate) => {
      const timer = setTimeout(() => { this.off('update', done); rejectUpdate(new Error('RFB_UPDATE_TIMEOUT')) }, timeoutMs)
      const done = () => { clearTimeout(timer); resolveUpdate() }
      this.once('update', done)
      this.requestUpdate(incremental)
    })
  }

  key(keysym, down) {
    const m = Buffer.alloc(8)
    m[0] = 4
    m[1] = down ? 1 : 0
    m.writeUInt32BE(keysym, 4)
    this._write(m)
  }

  /** Move the pointer; `buttons` is the RFB mask (1 left, 2 middle, 4 right, 8/16 wheel up/down). */
  pointer(x, y, buttons = 0) {
    const m = Buffer.alloc(6)
    m[0] = 5
    m[1] = buttons
    m.writeUInt16BE(x, 2); m.writeUInt16BE(y, 4)
    this._write(m)
  }

  click(x, y, button = 1) {
    this.pointer(x, y, 0)
    this.pointer(x, y, button)
    this.pointer(x, y, 0)
  }

  /** Type text: printable Latin-1 characters and `\n` (Return), `\t`, `\b`. */
  typeText(text) {
    for (const ch of text) {
      const code = ch === '\n' ? KEYSYM.Return : ch === '\t' ? KEYSYM.Tab : ch === '\b' ? KEYSYM.BackSpace : ch.codePointAt(0)
      if (code > 0xff && code < 0xff00) throw new Error(`RFB_UNTYPABLE:${ch}`)
      this.key(code, true)
      this.key(code, false)
    }
  }

  /** Put `text` (Latin-1, as RFB's legacy clipboard carries) on the user's clipboard. */
  setClipboard(text) {
    const body = Buffer.from(text, 'latin1')
    const m = Buffer.alloc(8 + body.length)
    m[0] = 6
    m.writeUInt32BE(body.length, 4)
    body.copy(m, 8)
    this._write(m)
  }

  /** `[r, g, b]` of one pixel. */
  pixel(x, y) {
    const i = (y * this.width + x) * 4
    return [this.rgba[i], this.rgba[i + 1], this.rgba[i + 2]]
  }

  close() {
    this.stream.close?.()
    this._close()
  }

  _write(bytes) {
    if (!this.closed) this.stream.write(bytes)
  }

  _close() {
    if (this.closed) return
    this.closed = true
    if (this._wanted) this._wanted.reject(new Error('RFB_CLOSED'))
    this._wanted = null
    this.emit('close')
  }

  _feed(chunk) {
    this._buf = this._buf.length ? Buffer.concat([this._buf, Buffer.from(chunk)]) : Buffer.from(chunk)
    this._satisfy()
  }

  _satisfy() {
    const w = this._wanted
    if (w && this._buf.length >= w.n) {
      const out = this._buf.subarray(0, w.n)
      this._buf = this._buf.subarray(w.n)
      this._wanted = null
      w.resolve(Buffer.from(out))
    }
  }

  _read(n) {
    if (this.closed) return Promise.reject(new Error('RFB_CLOSED'))
    return new Promise((resolve, reject) => {
      this._wanted = { n, resolve, reject }
      this._satisfy()
    })
  }

  async _readString() {
    return (await this._read((await this._read(4)).readUInt32BE(0))).toString('utf8')
  }

  _resize(width, height) {
    const next = new Uint8Array(width * height * 4)
    for (let y = 0; y < Math.min(height, this.height); y++) {
      next.set(this.rgba.subarray(y * this.width * 4, (y * this.width + Math.min(width, this.width)) * 4), y * width * 4)
    }
    this.width = width
    this.height = height
    this.rgba = next
  }

  async _loop() {
    while (!this.closed) {
      const type = (await this._read(1))[0]
      if (type === 0) {
        const count = (await this._read(3)).readUInt16BE(1)
        for (let r = 0; r < count; r++) {
          const h = await this._read(12)
          const [x, y, w, hh, enc] = [h.readUInt16BE(0), h.readUInt16BE(2), h.readUInt16BE(4), h.readUInt16BE(6), h.readInt32BE(8)]
          if (enc === ENC_RAW) {
            const px = await this._read(w * hh * 4)
            for (let row = 0; row < hh; row++) {
              const dst = ((y + row) * this.width + x) * 4
              this.rgba.set(px.subarray(row * w * 4, (row + 1) * w * 4), dst)
              for (let i = 0; i < w; i++) this.rgba[dst + i * 4 + 3] = 255
            }
          } else if (enc === ENC_COPYRECT) {
            const src = await this._read(4)
            const sx = src.readUInt16BE(0)
            const sy = src.readUInt16BE(2)
            const copy = new Uint8Array(w * hh * 4)
            for (let row = 0; row < hh; row++) copy.set(this.rgba.subarray(((sy + row) * this.width + sx) * 4, ((sy + row) * this.width + sx + w) * 4), row * w * 4)
            for (let row = 0; row < hh; row++) this.rgba.set(copy.subarray(row * w * 4, (row + 1) * w * 4), ((y + row) * this.width + x) * 4)
          } else if (enc === ENC_DESKTOP_SIZE) {
            this._resize(w, hh)
          } else {
            throw new Error(`RFB_UNEXPECTED_ENCODING:${enc}`)
          }
        }
        this.updates += 1
        this.emit('update')
      } else if (type === 1) {
        const n = (await this._read(5)).readUInt16BE(3)
        await this._read(n * 6)
      } else if (type === 2) {
        this.emit('bell')
      } else if (type === 3) {
        await this._read(3)
        const len = (await this._read(4)).readUInt32BE(0)
        this.emit('clipboard', (await this._read(len)).toString('latin1'))
      } else {
        throw new Error(`RFB_UNEXPECTED_MESSAGE:${type}`)
      }
    }
  }
}

/** Open `user`'s desktop on `machine` and connect an `RfbClient` to it (handshake done). */
export async function connectDesktop(machine, { user, width, height, shared = true } = {}) {
  const { stream, initialBytes } = await machine.openDesktop({ user, width, height })
  const client = new RfbClient(stream, { initialBytes })
  await client.connect({ shared })
  return client
}

// --- Desktops over an ephemeral channel -----------------------------------------------------------
// Frames: { kind: 'rfb-open', sessionId, width, height }, { kind: 'rfb-c2s' | 'rfb-s2c', sessionId,
// seq, b64 }, { kind: 'rfb-close', sessionId, reason? }. Each direction numbers its data frames so
// the receiver restores their order and closes the session on loss: signals are best effort.
const MAX_FRAME_BYTES = 12 * 1024 // stays under the 16 KiB signal cap once base64-encoded
const REORDER_LIMIT = 512

/** Split `bytes` into numbered data frames for `sessionId`, continuing from `state.seq`. */
function* dataFrames(kind, sessionId, state, bytes) {
  const buf = Buffer.from(bytes)
  for (let off = 0; off < buf.length; off += MAX_FRAME_BYTES) {
    yield { kind, sessionId, seq: state.seq++, b64: buf.subarray(off, off + MAX_FRAME_BYTES).toString('base64') }
  }
}

/** Restores the order of numbered frames; `push` returns the payloads now deliverable, or null on loss. */
class Reorderer {
  constructor() {
    this.next = 0
    this.pending = new Map()
  }

  push(seq, bytes) {
    if (!Number.isInteger(seq) || seq < this.next) return []
    this.pending.set(seq, bytes)
    if (this.pending.size > REORDER_LIMIT) return null
    const out = []
    while (this.pending.has(this.next)) {
      out.push(this.pending.get(this.next))
      this.pending.delete(this.next++)
    }
    return out
  }
}

/**
 * Serve page participants their own desktops over `channel` (`send(data, { to })`, `onFrame(fn)`,
 * frames stamped with `authorId`). A participant `authorizeAuthor` admits gets the desktop of the
 * account `guestUser({ actor })` names (a user name, or `{ user }`; `participantGuestUser` fits,
 * with `isOwner` false: root has no per-user desktop), on a session only they can feed. Returns
 * `{ close() }`.
 */
export function attachDesktopsToChannel({ machine, channel, guestUser, authorizeAuthor = null }) {
  const sessions = new Map() // sessionId -> { actor, stream, out, inbound }
  const reply = (actor, data) => void channel.send(data, actor ? { to: actor } : undefined)

  const closeSession = (sessionId, reason = null, notify = true) => {
    const s = sessions.get(sessionId)
    if (!s) return
    sessions.delete(sessionId)
    s.stream?.close()
    if (notify) reply(s.actor, { kind: 'rfb-close', sessionId, ...(reason ? { reason } : {}) })
  }

  const open = async (msg, actor) => {
    const session = { actor, stream: null, out: { seq: 0 }, inbound: new Reorderer(), early: [] }
    sessions.set(msg.sessionId, session)
    try {
      if (authorizeAuthor && !(await authorizeAuthor(actor))) throw new Error('ADMISSION_DENIED')
      const answer = await guestUser({ actor, login: null, keyBlob: null })
      const user = typeof answer === 'string' ? answer : answer?.user
      if (!user || user === 'root') throw new Error('NO_DESKTOP_ACCOUNT')
      const { stream, initialBytes } = await machine.openDesktop({ user, width: msg.width, height: msg.height })
      if (!sessions.has(msg.sessionId)) return stream.close()
      session.stream = stream
      const send = bytes => {
        for (const f of dataFrames('rfb-s2c', msg.sessionId, session.out, bytes)) reply(actor, f)
      }
      if (initialBytes?.length) send(initialBytes)
      stream.on('data', send)
      stream.on('close', () => closeSession(msg.sessionId))
      for (const bytes of session.early) stream.write(bytes)
      session.early = null
    } catch (err) {
      closeSession(msg.sessionId, String(err?.message ?? err).split(':')[0])
    }
  }

  const unsub = channel.onFrame(frame => {
    const msg = frame?.data
    const actor = frame?.authorId ?? null
    if (!msg || typeof msg !== 'object' || typeof msg.sessionId !== 'string') return
    const s = sessions.get(msg.sessionId)
    if (msg.kind === 'rfb-open') {
      if (!s) void open(msg, actor)
      return
    }
    if (!s || s.actor !== actor) return // unknown, or another identity's session
    if (msg.kind === 'rfb-c2s' && typeof msg.b64 === 'string') {
      const ready = s.inbound.push(msg.seq, Buffer.from(msg.b64, 'base64'))
      if (ready === null) return closeSession(msg.sessionId, 'LOST_FRAMES')
      for (const bytes of ready) {
        if (s.stream) s.stream.write(bytes)
        else s.early.push(bytes)
      }
    } else if (msg.kind === 'rfb-close') {
      closeSession(msg.sessionId, null, false)
    }
  })

  return {
    sessions,
    close() {
      unsub?.()
      for (const id of [...sessions.keys()]) closeSession(id)
    },
  }
}

/**
 * The participant's end: a byte stream (`write`, `close`, `'data'`/`'close'` events) to their own
 * desktop through `channel`, for `RfbClient` or a page's RFB viewer. `to` is the host's author id.
 */
export function openDesktopOverChannel({ channel, to = null, sessionId = `rfb-${Math.random().toString(36).slice(2)}`, width = 1024, height = 768 }) {
  const stream = new EventEmitter()
  const out = { seq: 0 }
  const inbound = new Reorderer()
  let closed = false
  const send = data => void channel.send(data, to ? { to } : undefined)
  const finish = reason => {
    if (closed) return
    closed = true
    unsub?.()
    stream.closeReason = reason ?? null
    stream.emit('close')
  }
  const unsub = channel.onFrame(frame => {
    const msg = frame?.data
    if (!msg || msg.sessionId !== sessionId || (to && frame.authorId !== to)) return
    if (msg.kind === 'rfb-s2c' && typeof msg.b64 === 'string') {
      const ready = inbound.push(msg.seq, Buffer.from(msg.b64, 'base64'))
      if (ready === null) {
        send({ kind: 'rfb-close', sessionId })
        return finish('LOST_FRAMES')
      }
      for (const bytes of ready) stream.emit('data', bytes)
    } else if (msg.kind === 'rfb-close') {
      finish(msg.reason)
    }
  })
  stream.sessionId = sessionId
  stream.write = bytes => {
    if (closed) return false
    for (const f of dataFrames('rfb-c2s', sessionId, out, bytes)) send(f)
    return true
  }
  stream.close = () => {
    if (closed) return
    send({ kind: 'rfb-close', sessionId })
    finish(null)
  }
  send({ kind: 'rfb-open', sessionId, width, height })
  return stream
}
