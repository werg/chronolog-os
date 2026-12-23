// SPDX-License-Identifier: MIT
// node:punycode (RFC 3492).
const BASE = 36, TMIN = 1, TMAX = 26, SKEW = 38, DAMP = 700, MAX = 0x7fffffff
const overflow = () => { throw new RangeError('Overflow: input needs wider integers to process') }
function adapt(delta, points, first) {
  let k = 0
  delta = first ? Math.floor(delta / DAMP) : delta >> 1
  for (delta += Math.floor(delta / points); delta > (BASE - TMIN) * TMAX >> 1; k += BASE) delta = Math.floor(delta / (BASE - TMIN))
  return Math.floor(k + (BASE - TMIN + 1) * delta / (delta + SKEW))
}
const threshold = (k, bias) => k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias
const digit = d => String.fromCharCode(d + (d < 26 ? 97 : 22))
const ucs2 = { decode: text => Array.from(text, c => c.codePointAt(0)), encode: points => String.fromCodePoint(...points) }
function encode(text) {
  const points = ucs2.decode(text)
  let out = points.filter(p => p < 128).map(p => String.fromCharCode(p)).join('')
  const basic = out.length
  let done = basic, n = 128, delta = 0, bias = 72
  if (basic) out += '-'
  while (done < points.length) {
    const next = Math.min(...points.filter(p => p >= n))
    if (next - n > Math.floor((MAX - delta) / (done + 1))) overflow()
    delta += (next - n) * (done + 1)
    n = next
    for (const p of points) {
      if (p < n && ++delta > MAX) overflow()
      if (p !== n) continue
      let q = delta
      for (let k = BASE; ; k += BASE) {
        const t = threshold(k, bias)
        if (q < t) break
        out += digit(t + (q - t) % (BASE - t))
        q = Math.floor((q - t) / (BASE - t))
      }
      out += digit(q)
      bias = adapt(delta, done + 1, done === basic)
      delta = 0
      done++
    }
    delta++
    n++
  }
  return out
}
function decode(text) {
  const basic = Math.max(text.lastIndexOf('-'), 0)
  const out = []
  for (let i = 0; i < basic; i++) { if (text.charCodeAt(i) >= 128) throw new RangeError('Illegal input >= 0x80 (not a basic code point)'); out.push(text.charCodeAt(i)) }
  let n = 128, i = 0, bias = 72
  for (let at = basic > 0 ? basic + 1 : 0; at < text.length;) {
    const old = i
    for (let w = 1, k = BASE; ; k += BASE) {
      const c = text.charCodeAt(at++)
      const d = c >= 48 && c < 58 ? c - 22 : c >= 65 && c < 91 ? c - 65 : c >= 97 && c < 123 ? c - 97 : BASE
      if (d >= BASE) throw new RangeError('Invalid input')
      if (d > Math.floor((MAX - i) / w)) overflow()
      i += d * w
      const t = threshold(k, bias)
      if (d < t) break
      if (w > Math.floor(MAX / (BASE - t))) overflow()
      w *= BASE - t
    }
    bias = adapt(i - old, out.length + 1, old === 0)
    n += Math.floor(i / (out.length + 1))
    i %= out.length + 1
    out.splice(i++, 0, n)
  }
  return String.fromCodePoint(...out)
}
function labels(text, map) {
  const at = text.indexOf('@')
  return text.slice(0, at + 1) + text.slice(at + 1).replace(/[\u3002\uff0e\uff61]/g, '.').split('.').map(map).join('.')
}
Object.assign(exports, { version: '2.1.0', ucs2, encode, decode,
  toASCII: text => labels(text, label => /[^\0-\x7f]/.test(label) ? 'xn--' + encode(label) : label),
  toUnicode: text => labels(text, label => label.startsWith('xn--') ? decode(label.slice(4).toLowerCase()) : label) })
