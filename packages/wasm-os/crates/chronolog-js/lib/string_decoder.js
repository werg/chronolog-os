// SPDX-License-Identifier: MIT
// node:string_decoder: characters split across chunks wait for the rest.
const { Buffer } = load('buffer')
class StringDecoder {
  constructor(encoding = 'utf8') { this.encoding = String(encoding).toLowerCase().replace('-', ''); this.held = Buffer.alloc(0) }
  write(chunk) {
    if (typeof chunk === 'string') return chunk
    const data = this.held.length ? Buffer.concat([this.held, chunk]) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    let end = data.length
    if (this.encoding === 'utf8') {
      for (let back = 1; back <= Math.min(3, data.length); back++) {
        const b = data[data.length - back]
        if ((b & 0xc0) === 0x80) continue
        const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1
        if (need > back) end = data.length - back
        break
      }
    } else if (this.encoding === 'utf16le' || this.encoding === 'ucs2') end -= end % 2
    else if (this.encoding === 'base64') end -= end % 3
    this.held = Buffer.from(data.subarray(end))
    return data.toString(this.encoding, 0, end)
  }
  end(chunk) {
    const out = chunk ? this.write(chunk) : ''
    const rest = this.held.length ? this.held.toString(this.encoding) : ''
    this.held = Buffer.alloc(0)
    return out + rest
  }
}
exports.StringDecoder = StringDecoder
