// WebAssembly, over the interpreter in wasm.h. Modules, functions, memories, tables and globals are numbers
// there; the objects here stand for them, one object for each.
const { wasm } = native
const KINDS = ['function', 'table', 'memory', 'global']
const TYPES = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c, anyfunc: 0x70, funcref: 0x70, externref: 0x6f }
const NAMES = { 0x7f: 'i32', 0x7e: 'i64', 0x7d: 'f32', 0x7c: 'f64', 0x70: 'funcref', 0x6f: 'externref' }
const FUNC = 0x70, EXTERN = 0x6f, NONE = 0xffffffff
class CompileError extends Error {}
class LinkError extends Error {}
class RuntimeError extends Error {}
for (const E of [CompileError, LinkError, RuntimeError]) Object.defineProperty(E.prototype, 'name', { configurable: true, writable: true, value: E.name })

const at = new WeakMap(), objects = new Map()
const known = (Class, number) => {
  let object = objects.get(number)
  if (!object) { object = Object.create(Class.prototype); at.set(object, number); objects.set(number, object) }
  return object
}
const own = (object, number) => { at.set(object, number); objects.set(number, object) }
const the = (Class, value, what) => {
  if (!(value instanceof Class) || !at.has(value)) throw new TypeError(`${what}: Receiver is not a WebAssembly.${Class.name}`)
  return at.get(value)
}

// Values the interpreter keeps for a program: it holds their places here
const externs = [null], places = new Map()
function toRef(value, type) {
  if (value === null) return 0
  if (type === FUNC) {
    if (value === undefined || typeof value !== 'function' || !at.has(value)) throw new TypeError('WebAssembly objects are opaque: function-typed object must be null (if nullable) or a Wasm function object')
    return at.get(value)
  }
  let place = places.get(value)
  if (place === undefined) { place = externs.push(value) - 1; places.set(value, place) }
  return place
}
const fromRef = (number, type) => type === FUNC ? number ? functionOf(number) : null : externs[number]
const isRef = type => type === FUNC || type === EXTERN

/** What a call threw, as the program sees it: a trap is a RuntimeError with the engine's words. */
function call(number, args) {
  try { return wasm(10, number, ...args) } catch (error) {
    if (error !== null && typeof error === 'object' && Object.hasOwn(error, 'wasm')) throw trap(error.wasm)
    throw error
  }
}
const trap = text => {
  // A function of a large module is checked when it is first called
  const error = text.startsWith('Compiling') ? new CompileError(text) : new RuntimeError(text)
  Error.captureStackTrace?.(error, call)
  return error
}
function functionOf(number) {
  let fn = objects.get(number)
  if (fn) return fn
  const [params, results, index] = wasm(11, number)
  const plain = ![...params, ...results].some(isRef)
  const run = plain ? (...args) => call(number, args) : (...args) => {
    const out = call(number, params.map((type, i) => isRef(type) ? toRef(args[i], type) : args[i]))
    return results.length > 1 ? out.map((value, i) => isRef(results[i]) ? fromRef(value, results[i]) : value) : results.length && isRef(results[0]) ? fromRef(out, results[0]) : out
  }
  Object.defineProperties(run, { name: { configurable: true, value: String(index) }, length: { configurable: true, value: params.length } })
  own(run, number)
  return run
}
/** A program's function as the module calls it: several results come as anything that can be gone through. */
const hosted = (fn, params, results) => (...args) => {
  const out = fn(...args.map((value, i) => isRef(params[i]) ? fromRef(value, params[i]) : value))
  if (results.length === 0) return undefined
  if (results.length === 1) return isRef(results[0]) ? toRef(out, results[0]) : out
  const list = [...out]
  if (list.length !== results.length) throw new TypeError('multi-return length mismatch')
  return list.map((value, i) => isRef(results[i]) ? toRef(value, results[i]) : value)
}

const bytesOf = (source, what) => {
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source) || typeof SharedArrayBuffer !== 'undefined' && source instanceof SharedArrayBuffer) return ArrayBuffer.isView(source) ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : new Uint8Array(source)
  throw new TypeError(`${what}: Argument 0 must be a buffer source`)
}
const about = new WeakMap()
class Module {
  constructor(source) {
    const bytes = bytesOf(source, 'WebAssembly.Module()')
    if (bytes.byteLength === 0) throw new CompileError('WebAssembly.Module(): BufferSource argument is empty')
    const parsed = wasm(0, bytes)
    if (typeof parsed === 'string') throw new CompileError('WebAssembly.Module(): ' + parsed)
    const [number, imports, exports] = parsed
    own(this, number)
    about.set(this, { imports, exports, bytes: bytes.slice() })
  }
  static imports(module) { return info(module, 'imports').imports.map(([from, name, kind]) => ({ module: from, name, kind: KINDS[kind] })) }
  static exports(module) { return info(module, 'exports').exports.map(([name, kind]) => ({ name, kind: KINDS[kind] })) }
  static customSections(module, name) {
    const { bytes } = info(module, 'customSections'), out = []
    if (name === undefined) throw new TypeError('WebAssembly.Module.customSections(): Argument 1 is required')
    let i = 8
    const number = () => { let n = 0, shift = 0, b; do { b = bytes[i++]; n += (b & 127) * 2 ** shift; shift += 7 } while (b & 128); return n }
    while (i < bytes.length) {
      const id = bytes[i++], size = number(), end = i + size
      if (id === 0) { const length = number(), title = native.decode(bytes.subarray(i, i + length)); if (title === String(name)) out.push(bytes.slice(i + length, end).buffer) }
      i = end
    }
    return out
  }
}
const info = (module, what) => { if (!about.has(module)) throw new TypeError(`WebAssembly.Module.${what}(): Argument 0 must be a WebAssembly.Module`); return about.get(module) }

class Instance {
  constructor(module, imports) {
    if (!about.has(module)) throw new TypeError('WebAssembly.Instance(): Argument 0 must be a WebAssembly.Module')
    link(this, module, imports, 'WebAssembly.Instance()')
  }
}
function link(instance, module, imports, what) {
  const { imports: wanted, exports: given } = about.get(module), number = at.get(module)
  if (imports !== undefined && (imports === null || typeof imports !== 'object' && typeof imports !== 'function')) throw new TypeError(`${what}: Argument 1 must be an object`)
  if (wanted.length && imports === undefined) throw new TypeError(`${what}: Imports argument must be present and must be an object`)
  const named = i => `${what}: Import #${i} "${wanted[i][0]}"`
  const values = wanted.map(([from, name, kind, detail], i) => {
    const group = imports[from]
    if (group === null || typeof group !== 'object' && typeof group !== 'function') throw new TypeError(`${named(i)}: module is not an object or function`)
    const value = group[name], bad = why => new LinkError(`${named(i)} "${name}": ${why}`)
    if (kind === 0) {
      if (typeof value !== 'function') throw bad('function import requires a callable')
      if (at.has(value)) return at.get(value)
      let fn = value
      const host = wasm(1, number, i, (...args) => fn(...args))
      const [params, results] = wasm(11, host)
      if (![...params, ...results].some(isRef) && results.length < 2) return wasm(1, number, i, value)
      fn = hosted(value, params, results)
      return host
    }
    if (kind === 1) { if (!(value instanceof Table) || !at.has(value)) throw bad('table import requires a WebAssembly.Table'); return at.get(value) }
    if (kind === 2) { if (!(value instanceof Memory) || !at.has(value)) throw bad('memory import must be a WebAssembly.Memory object'); return at.get(value) }
    if (value instanceof Global && at.has(value)) return at.get(value)
    const type = detail & 255
    if (detail >> 8) throw bad('imported mutable global must be a WebAssembly.Global object')
    if (type === TYPES.i64 ? typeof value !== 'bigint' : isRef(type) ? false : typeof value !== 'number') throw bad(type === TYPES.i64 ? 'global import must be a BigInt' : 'global import must be a number, valid Wasm reference, or WebAssembly.Global object')
    return wasm(7, type, false, isRef(type) ? toRef(value, type) : value)
  })
  const [made, start] = wasm(9, number, values)
  if (typeof made === 'string') {
    if (start !== undefined) throw new LinkError(`${named(start)} "${wanted[start][1]}": ${made}`)
    if (made.startsWith('Out of memory')) throw new RangeError(`${what}: ${made}`)
    throw new RuntimeError(`${what}: ${made}`)
  }
  const exports = Object.create(null)
  given.forEach(([name, kind], i) => Object.defineProperty(exports, name, { enumerable: true, value: kind === 0 ? functionOf(made[i]) : known([, Table, Memory, Global][kind], made[i]) }))
  Object.defineProperty(instance, 'exports', { configurable: true, enumerable: true, value: Object.freeze(exports) })
  if (start) call(start, [])
}

const limit = (object, key, what, most, fallback) => {
  const value = object[key]
  if (value === undefined && fallback !== undefined) return fallback
  if (value === undefined) throw new TypeError(`${what}: Property '${key}' is required`)
  const number = Number(value)
  if (!Number.isFinite(number)) throw new TypeError(`${what}: Property '${key}': value ${value} is ${Number.isNaN(number) ? 'not a number' : 'above the upper bound'}`)
  if (number < 0 || Math.trunc(number) > most) throw new TypeError(`${what}: Property '${key}': value ${value} is ${number < 0 ? 'below the lower bound' : 'above the upper bound'}`)
  return Math.trunc(number)
}
const described = (value, what) => { if (value === null || typeof value !== 'object' && typeof value !== 'function') throw new TypeError(`${what}: Argument 0 must be a ${/(\w+)\(/.exec(what)[1].toLowerCase()} descriptor`); return value }
const amount = (value, what) => { const n = Number(value); if (!Number.isFinite(n) || n < 0 || n > NONE) throw new TypeError(`${what}: Argument 0 must be convertible to a valid number`); return Math.trunc(n) }

class Memory {
  constructor(descriptor) {
    const what = 'WebAssembly.Memory()'
    described(descriptor, what)
    const initial = limit(descriptor, 'initial', what, 65536), maximum = limit(descriptor, 'maximum', what, 65536, NONE)
    if (maximum < initial) throw new RangeError(`${what}: Property 'maximum': value ${maximum} is below the lower bound ${initial}`)
    if (descriptor.shared) throw new TypeError(`${what}: shared memory is not in this sandbox's WebAssembly`)
    const number = wasm(2, initial, maximum)
    if (!number) throw new RangeError(`${what}: could not allocate memory`)
    own(this, number)
  }
  get buffer() { return wasm(3, the(Memory, this, 'WebAssembly.Memory.buffer')) }
  grow(delta) {
    const number = the(Memory, this, 'WebAssembly.Memory.grow()'), old = wasm(4, number, amount(delta, 'WebAssembly.Memory.grow()'))
    if (old < 0) throw new RangeError('WebAssembly.Memory.grow(): Maximum memory size exceeded')
    return old
  }
}
class Table {
  constructor(descriptor, fill) {
    const what = 'WebAssembly.Table()'
    described(descriptor, what)
    const type = TYPES[descriptor.element]
    if (!isRef(type)) throw new TypeError(`${what}: Descriptor property 'element' must be a WebAssembly reference type`)
    const initial = limit(descriptor, 'initial', what, 10000000), maximum = limit(descriptor, 'maximum', what, NONE, NONE)
    if (maximum < initial) throw new RangeError(`${what}: Property 'maximum': value ${maximum} is below the lower bound ${initial}`)
    own(this, wasm(5, type, initial, maximum, arguments.length < 2 || fill === undefined && type === FUNC ? 0 : toRef(fill, type)))
  }
  get length() { return wasm(6, the(Table, this, 'WebAssembly.Table.length'))[1] }
  get(index) {
    const number = the(Table, this, 'WebAssembly.Table.get()'), i = amount(index, 'WebAssembly.Table.get()'), [type, size] = wasm(6, number)
    if (i >= size) throw new RangeError(`WebAssembly.Table.get(): invalid address ${i} in ${NAMES[type]} table of size ${size}`)
    return fromRef(wasm(6, number, i), type)
  }
  set(index, value) {
    const number = the(Table, this, 'WebAssembly.Table.set()'), i = amount(index, 'WebAssembly.Table.set()'), [type, size] = wasm(6, number)
    if (i >= size) throw new RangeError(`WebAssembly.Table.set(): invalid address ${i} in ${NAMES[type]} table of size ${size}`)
    if (type === FUNC && value != null && !at.has(value)) throw new TypeError("WebAssembly.Table.set(): Argument 1 is invalid for table: function-typed object must be null (if nullable) or a Wasm function object")
    wasm(6, number, i, arguments.length < 2 || value === undefined && type === FUNC ? 0 : toRef(value, type))
  }
  grow(delta, fill) {
    const number = the(Table, this, 'WebAssembly.Table.grow()'), [type] = wasm(6, number)
    const old = wasm(6, number, amount(delta, 'WebAssembly.Table.grow()'), arguments.length < 2 || fill === undefined && type === FUNC ? 0 : toRef(fill, type), true)
    if (old < 0) throw new RangeError('WebAssembly.Table.grow(): failed to grow table by ' + delta)
    return old
  }
}
class Global {
  constructor(descriptor, value) {
    const what = 'WebAssembly.Global()'
    described(descriptor, what)
    const type = TYPES[descriptor.value]
    if (type === undefined) throw new TypeError(`${what}: Descriptor property 'value' must be a WebAssembly type`)
    own(this, wasm(7, type, Boolean(descriptor.mutable), isRef(type) ? toRef(value ?? null, type) : value ?? (type === TYPES.i64 ? 0n : 0)))
  }
  get value() { const number = the(Global, this, 'get WebAssembly.Global.value'), type = wasm(12, number) & 255, value = wasm(8, number); return isRef(type) ? fromRef(value, type) : value }
  set value(value) {
    const number = the(Global, this, 'set WebAssembly.Global.value'), kind = wasm(12, number), type = kind & 255
    if (!(kind >> 8)) throw new TypeError("set WebAssembly.Global.value: Can't set the value of an immutable global.")
    wasm(8, number, isRef(type) ? toRef(value, type) : value)
  }
  valueOf() { return this.value }
}

const compiled = (source, what) => {
  try { return new Module(bytesOf(source, what)) } catch (error) { error.message = error.message.replace('WebAssembly.Module()', what); throw error }
}
const linked = (module, imports) => { const instance = Object.create(Instance.prototype); link(instance, module, imports, 'WebAssembly.instantiate()'); return instance }
const fetched = async (source, what) => {
  const response = await source
  if (!(response instanceof Response)) throw new TypeError(`${what}: Argument 0 must be a Response or a Promise resolving to a Response`)
  if (!response.ok) throw new TypeError(`${what}: HTTP status code is not ok`)
  const type = response.headers.get('content-type')
  if (type?.split(';')[0].trim().toLowerCase() !== 'application/wasm') throw new TypeError(`${what}: Incorrect response MIME type. Expected 'application/wasm'.`)
  return response.arrayBuffer()
}
const WebAssembly = {
  validate(source) { const bytes = bytesOf(source, 'WebAssembly.validate()'); return bytes.byteLength > 0 && typeof wasm(0, bytes) !== 'string' },
  async compile(source) { return compiled(source, 'WebAssembly.compile()') },
  async instantiate(source, imports) {
    if (about.has(source)) return linked(source, imports)
    const module = compiled(source, 'WebAssembly.instantiate()')
    return { module, instance: linked(module, imports) }
  },
  async compileStreaming(source) { return compiled(await fetched(source, 'WebAssembly.compileStreaming()'), 'WebAssembly.compileStreaming()') },
  async instantiateStreaming(source, imports) {
    const module = compiled(await fetched(source, 'WebAssembly.instantiateStreaming()'), 'WebAssembly.instantiateStreaming()')
    return { module, instance: linked(module, imports) }
  },
}
for (const value of Object.values(WebAssembly)) void value
for (const [name, value] of Object.entries({ Module, Instance, Memory, Table, Global, CompileError, LinkError, RuntimeError })) Object.defineProperty(WebAssembly, name, { configurable: true, writable: true, value })
for (const C of [Module, Instance, Memory, Table, Global]) Object.defineProperty(C.prototype, Symbol.toStringTag, { configurable: true, value: 'WebAssembly.' + C.name })
Object.defineProperty(WebAssembly, Symbol.toStringTag, { configurable: true, value: 'WebAssembly' })
module.exports = WebAssembly
