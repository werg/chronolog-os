//! Guest display helpers: VirtIO-GPU scanout (BGRA) -> RGBA and PNG, with no image dependencies.

import { deflateSync } from 'node:zlib'

/** BGRA scanout bytes -> opaque RGBA (the guest's X channel is undefined). */
export function bgraToRgba(bgra) {
  const out = new Uint8Array(bgra.byteLength)
  for (let i = 0; i + 3 < bgra.byteLength; i += 4) {
    out[i] = bgra[i + 2]
    out[i + 1] = bgra[i + 1]
    out[i + 2] = bgra[i]
    out[i + 3] = 255
  }
  return out
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'ascii')
  Buffer.from(data).copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

/** Encode an RGBA image as a PNG (8-bit RGBA, no filtering). */
export function encodePng({ width, height, rgba }) {
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// Linux input keycodes (linux/input-event-codes.h) for US-layout text entry.
const KEY_ROWS = [
  [2, '1234567890-='], [16, 'qwertyuiop[]'], [30, "asdfghjkl;'`"], [43, '\\zxcvbnm,./'],
]
const SHIFTED = { '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
  _: '-', '+': '=', '{': '[', '}': ']', ':': ';', '"': "'", '~': '`', '|': '\\', '<': ',', '>': '.', '?': '/' }
const KEYCODES = new Map([[' ', 57], ['\n', 28], ['\t', 15]])
for (const [first, chars] of KEY_ROWS) [...chars].forEach((ch, i) => KEYCODES.set(ch, first + i))
export const KEY_LEFTSHIFT = 42

/** Key press/release events (`chronolog-execd` `input` op) that type `text` on a US layout. */
export function keysForText(text) {
  const events = []
  for (const ch of text) {
    const lower = ch >= 'A' && ch <= 'Z' ? ch.toLowerCase() : SHIFTED[ch] ?? ch
    const code = KEYCODES.get(lower)
    if (code === undefined) throw new Error(`NO_KEYCODE:${JSON.stringify(ch)}`)
    const shift = lower !== ch
    if (shift) events.push({ kind: 'key', code: KEY_LEFTSHIFT, down: true })
    events.push({ kind: 'key', code, down: true }, { kind: 'key', code, down: false })
    if (shift) events.push({ kind: 'key', code: KEY_LEFTSHIFT, down: false })
  }
  return events
}
