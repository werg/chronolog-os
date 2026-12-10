// SPDX-License-Identifier: MIT
// Text-oriented, synchronous WASI APIs. No network, host clock, or module search outside the guest.
(() => {
  const fs = globalThis.fs = {
    readFileSync: p => chronolog.readFile(String(p)),
    writeFileSync: (p, text) => chronolog.writeFile(String(p), String(text)),
    readdirSync: p => chronolog.readdir(String(p ?? '.')),
    existsSync: p => chronolog.exists(String(p)),
  }
  const path = globalThis.path = {
    sep: '/', delimiter: ':',
    isAbsolute: p => p.startsWith('/'),
    normalize(p) {
      const abs = p.startsWith('/')
      const parts = []
      for (const part of p.split('/')) {
        if (!part || part === '.') continue
        if (part === '..') {
          if (parts.length && parts.at(-1) !== '..') parts.pop()
          else if (!abs) parts.push('..')
        } else parts.push(part)
      }
      return (abs ? '/' : '') + (parts.join('/') || (abs ? '' : '.'))
    },
    join: (...parts) => path.normalize(parts.filter(Boolean).join('/')),
    resolve(...parts) {
      let p = process.cwd()
      for (const part of parts) p = part.startsWith('/') ? part : p + '/' + part
      return path.normalize(p)
    },
    basename(p, suffix) {
      const name = p.replace(/\/+$/u, '').split('/').pop()
      return suffix && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name
    },
    dirname(p) {
      const s = p.replace(/\/+$/u, '')
      const i = s.lastIndexOf('/')
      return i < 0 ? (p.startsWith('/') ? '/' : '.') : i === 0 ? '/' : s.slice(0, i)
    },
    extname(p) {
      const name = path.basename(p)
      const i = name.lastIndexOf('.')
      return i <= 0 || name === '..' ? '' : name.slice(i)
    },
  }
  process.cwd = () => process.env.PWD || '/mnt'
  process.platform = 'wasi'
  process.arch = 'wasm32'
  globalThis.TextEncoder = class TextEncoder {
    encode(value = '') {
      const bytes = []
      for (const ch of String(value)) {
        let n = ch.codePointAt(0)
        if (n >= 0xd800 && n <= 0xdfff) n = 0xfffd
        if (n < 128) bytes.push(n)
        else if (n < 2048) bytes.push(192 | n >> 6, 128 | n & 63)
        else if (n < 65536) bytes.push(224 | n >> 12, 128 | n >> 6 & 63, 128 | n & 63)
        else bytes.push(240 | n >> 18, 128 | n >> 12 & 63, 128 | n >> 6 & 63, 128 | n & 63)
      }
      return new Uint8Array(bytes)
    }
  }
  globalThis.TextDecoder = class TextDecoder {
    decode(bytes = []) {
      let text = ''
      const b = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes)
      for (let i = 0; i < b.length;) {
        const first = b[i++]
        if (first < 128) { text += String.fromCharCode(first); continue }
        const len = first < 194 || first > 244 ? 0 : first < 224 ? 1 : first < 240 ? 2 : 3
        let cp = first & (63 >> len)
        let read = 0
        while (read < len && (b[i] & 192) === 128) {
          cp = (cp << 6) | (b[i++] & 63)
          read++
        }
        const valid = len && read === len && cp >= [0, 128, 2048, 65536][len] &&
          cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
        text += String.fromCodePoint(valid ? cp : 0xfffd)
      }
      return text
    }
  }
  const Buffer = globalThis.Buffer = class Buffer extends Uint8Array {
    static isBuffer(b) { return b instanceof Buffer }
    static alloc(n, fill = 0) { return new Buffer(n).fill(fill) }
    static from(value, encoding = 'utf8') {
      if (typeof value !== 'string') return new Buffer(value)
      if (encoding === 'hex') return new Buffer((value.match(/../gu) ?? []).map(s => parseInt(s, 16)))
      if (!/^utf-?8$/iu.test(encoding)) throw new Error('Unsupported encoding: ' + encoding)
      return new Buffer(new TextEncoder().encode(value))
    }
    toString(encoding = 'utf8') {
      if (encoding === 'hex') return Array.from(this, n => n.toString(16).padStart(2, '0')).join('')
      if (!/^utf-?8$/iu.test(encoding)) throw new Error('Unsupported encoding: ' + encoding)
      return new TextDecoder().decode(this)
    }
  }
  globalThis.crypto = {
    createHash(algorithm) {
      if (algorithm !== 'sha256') throw new Error('Only sha256 is available')
      let data = ''
      return {
        update(s) {
          if (typeof s !== 'string') throw new TypeError('Expected a text string')
          data += s
          return this
        },
        digest(encoding) {
          const hex = chronolog.sha256(data)
          if (encoding === 'hex') return hex
          if (encoding === undefined) return Buffer.from(hex, 'hex')
          throw new Error('Unsupported hash encoding: ' + encoding)
        },
      }
    },
  }
  const modules = JSON.parse(process.env.CHRONOLOG_JS_MODULES || '{}')
  globalThis.__modulePath = (base, name) => {
    if (name.startsWith('node:')) return name
    if (name.startsWith('.') || name.startsWith('/')) return path.resolve(path.dirname(base), name)
    if (Object.hasOwn(modules, name)) return modules[name]
    throw new Error('Unmapped module: ' + name)
  }
})()
