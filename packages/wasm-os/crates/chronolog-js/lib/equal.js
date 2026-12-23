// SPDX-License-Identifier: MIT
// Deep equality, strict (prototypes, types, symbol keys) and loose.
const tag = v => Object.prototype.toString.call(v)
function deep(a, b, strict, seen = new Map()) {
  if (Object.is(a, b)) return true
  if (!strict && a == b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return !strict && Number.isNaN(a) && Number.isNaN(b)
  if (strict && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
  const type = tag(a)
  if (type !== tag(b) || Array.isArray(a) !== Array.isArray(b)) return false
  if (seen.get(a) === b) return true
  seen.set(a, b)
  if (type === '[object Date]' && !Object.is(a.getTime(), b.getTime())) return false
  if (type === '[object RegExp]' && String(a) !== String(b)) return false
  if (type === '[object Error]' && (a.message !== b.message || a.name !== b.name)) return false
  if (/\[object (Number|String|Boolean)\]/.test(type) && !Object.is(a.valueOf(), b.valueOf())) return false
  if (Array.isArray(a) && a.length !== b.length) return false
  if (ArrayBuffer.isView(a) || type === '[object ArrayBuffer]') {
    const x = new Uint8Array(a.buffer ?? a, a.byteOffset ?? 0, a.byteLength), y = new Uint8Array(b.buffer ?? b, b.byteOffset ?? 0, b.byteLength)
    return x.length === y.length && x.every((v, i) => v === y[i])
  }
  if (type === '[object Set]') {
    if (a.size !== b.size) return false
    for (const item of a) if (!b.has(item) && ![...b].some(other => deep(item, other, strict, seen))) return false
  }
  if (type === '[object Map]') {
    if (a.size !== b.size) return false
    for (const [key, v] of a) {
      if (b.has(key)) { if (!deep(v, b.get(key), strict, seen)) return false }
      else if (![...b].some(([k, w]) => deep(key, k, strict, seen) && deep(v, w, strict, seen))) return false
    }
  }
  const keys = o => {
    const out = Object.keys(o)
    if (strict) for (const s of Object.getOwnPropertySymbols(o)) if (Object.prototype.propertyIsEnumerable.call(o, s)) out.push(s)
    return out
  }
  const ka = keys(a), kb = keys(b)
  return ka.length === kb.length && ka.every(k => Object.prototype.propertyIsEnumerable.call(b, k) && deep(a[k], b[k], strict, seen))
}
exports.deep = deep
