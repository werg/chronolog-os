// SPDX-License-Identifier: MIT
// node:querystring.
const escape = s => encodeURIComponent(s)
const unescape = s => { try { return decodeURIComponent(s) } catch { return s } }
function parse(text, sep = '&', eq = '=') {
  const out = Object.create(null)
  for (const part of String(text).split(sep)) {
    if (!part) continue
    const at = part.indexOf(eq)
    const key = unescape((at < 0 ? part : part.slice(0, at)).replace(/\+/g, ' '))
    const value = at < 0 ? '' : unescape(part.slice(at + eq.length).replace(/\+/g, ' '))
    if (!(key in out)) out[key] = value
    else if (Array.isArray(out[key])) out[key].push(value)
    else out[key] = [out[key], value]
  }
  return out
}
const stringify = (object, sep = '&', eq = '=') => Object.entries(object ?? {})
  .flatMap(([k, v]) => [v].flat().map(item => `${escape(k)}${eq}${escape(item ?? '')}`)).join(sep)
Object.assign(exports, { parse, decode: parse, stringify, encode: stringify, escape, unescape })
