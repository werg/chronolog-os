// SPDX-License-Identifier: MIT
// structuredClone.
const refuse = value => { throw Object.assign(new Error(`${typeof value === 'function' || typeof value === 'symbol' ? String(value) : Object.prototype.toString.call(value)} could not be cloned.`), { name: 'DataCloneError' }) }
function structuredClone(input) {
  const seen = new Map()
  const copy = value => {
    if (typeof value === 'function' || typeof value === 'symbol') refuse(value)
    if (value === null || typeof value !== 'object') return value
    if (seen.has(value)) return seen.get(value)
    const type = Object.prototype.toString.call(value).slice(8, -1)
    let out
    if (Array.isArray(value)) out = new Array(value.length)
    else if (type === 'Date') out = new Date(value.getTime())
    else if (type === 'RegExp') out = new RegExp(value.source, value.flags)
    else if (type === 'ArrayBuffer') out = value.slice(0)
    else if (ArrayBuffer.isView(value)) out = new (globalThis[type])(copy(value.buffer), value.byteOffset, type === 'DataView' ? value.byteLength : value.length)
    else if (type === 'Map') out = new Map()
    else if (type === 'Set') out = new Set()
    else if (type === 'Error') {
      const Type = { EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError }[value.name] ?? Error
      out = new Type(value.message)
      out.stack = value.stack
      if ('cause' in value) out.cause = copy(value.cause)
    } else if (type === 'Number' || type === 'String' || type === 'Boolean') out = new (globalThis[type])(value.valueOf())
    else if (type === 'Object') out = {}
    else refuse(value)
    seen.set(value, out)
    if (type === 'Map') for (const [k, v] of value) out.set(copy(k), copy(v))
    else if (type === 'Set') for (const v of value) out.add(copy(v))
    else if (type === 'Object' || Array.isArray(value)) for (const key of Object.keys(value)) out[key] = copy(value[key])
    return out
  }
  return copy(input)
}
exports.structuredClone = structuredClone
