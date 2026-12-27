// SPDX-License-Identifier: MIT
// The `WebAssembly` object: what its interface asks of arguments, over the functions of webassembly.cc, which gets this function's result.
// A handle is what `native` has for a module, an instance or something of one; every object here has one.
(native, js) => {
  'use strict'
  const { defineProperty, defineProperties, freeze, create, getOwnPropertyDescriptor } = Object
  const { construct, apply } = Reflect
  const secret = {} // the first argument of a constructor that is given a handle

  const errorType = (name) => {
    const type = { [name]: function (message, options) { return construct(Error, options === undefined ? (message === undefined ? [] : [message]) : [message, options], new.target ?? type) } }[name]
    Object.setPrototypeOf(type, Error)
    type.prototype = create(Error.prototype, { constructor: { value: type, writable: true, configurable: true }, name: { value: name, writable: true, configurable: true }, message: { value: '', writable: true, configurable: true } })
    defineProperty(type, 'prototype', { writable: false, enumerable: false })
    defineProperty(type, 'length', { value: 1, configurable: true })
    return type
  }
  const CompileError = errorType('CompileError'), LinkError = errorType('LinkError'), RuntimeError = errorType('RuntimeError')

  // ---- arguments ----
  const lengthOf = getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get
  const detachedOf = getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get
  // `--no-harmony-sharedarraybuffer` leaves the name out
  const sharedLengthOf = typeof SharedArrayBuffer === 'undefined' ? null : getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength').get
  const is = (get, v) => { try { apply(get, v, []); return true } catch { return false } }
  const bytesOf = (v, where) => {
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
    if (v !== null && typeof v === 'object' && (is(lengthOf, v) || is(sharedLengthOf, v))) return new Uint8Array(v)
    throw new TypeError(`${where}: Argument 0 must be a buffer source`)
  }
  const isObject = (v) => (typeof v === 'object' && v !== null) || typeof v === 'function'
  const u32 = (v, where, what, max = 0xffffffff) => { // [EnforceRange] unsigned long
    const n = typeof v === 'bigint' ? Number(v) : +v
    if (n !== n || n === Infinity || n === -Infinity) throw new TypeError(`${where}: ${what} must be convertible to a valid number`)
    const i = Math.trunc(n)
    if (i < 0) throw new TypeError(`${where}: ${what} must be non-negative`)
    if (i > max) throw new TypeError(`${where}: ${what} is above the upper bound`)
    return i
  }
  const limits = (d, where, most) => {
    let min = d.initial
    if (d.minimum !== undefined) { if (min !== undefined) throw new TypeError(`${where}: The properties 'initial' and 'minimum' are not allowed at the same time`); min = d.minimum }
    if (min === undefined) throw new TypeError(`${where}: Property 'initial' is required`)
    if (d.address !== undefined && String(d.address) !== 'i32') throw new TypeError(`${where}: Only the address type 'i32' is supported`)
    min = u32(min, where, "Property 'initial'", most)
    const max = d.maximum === undefined ? undefined : u32(d.maximum, where, "Property 'maximum'")
    if (max !== undefined && max < min) throw new RangeError(`${where}: Property 'maximum': value ${max} is below the lower bound ${min}`)
    return [min, max ?? -1]
  }
  const kinds = { i32: 0, i64: 1, f32: 2, f64: 3, v128: 4, externref: 128, anyfunc: 129, funcref: 129, exnref: 130 }
  const kindOf = (v, text) => { const k = String(v); if (!Object.hasOwn(kinds, k)) throw new TypeError(text); return kinds[k] }

  // ---- objects for handles: one for each thing, as long as it is in use ----
  const objects = new Map(), gone = new FinalizationRegistry(({ id, ref }) => { if (objects.get(id) === ref) objects.delete(id) })
  const functions = new WeakMap() // of exported functions: their handles
  const remember = (handle, object) => { const id = native.id(handle), ref = new WeakRef(object); objects.set(id, ref); gone.register(object, { id, ref }); return object }
  const objectFor = (handle, make) => objects.get(native.id(handle))?.deref() ?? remember(handle, make(handle))
  const functionFor = (handle) => objectFor(handle, (h) => { const f = native.functionNew(h); functions.set(f, h); return f })
  const made = (type) => (handle) => objectFor(handle, (h) => new type(secret, h))

  class Module {
    #h
    constructor (bytes) {
      if (bytes === secret) { this.#h = arguments[1]; return }
      this.#h = native.compile(bytesOf(bytes, 'WebAssembly.Module()'), 'WebAssembly.Module(): ')
    }

    static #of (v, where) { if (!isObject(v) || !(#h in v)) throw new TypeError(`${where}: Argument 0 must be a WebAssembly.Module`); return v.#h }
    static exports (module) { return native.exports(Module.#of(module, 'WebAssembly.Module.exports()')).map(([name, kind]) => ({ name, kind })) }
    static imports (module) { return native.imports(Module.#of(module, 'WebAssembly.Module.imports()')).map(([module, name, kind]) => ({ module, name, kind })) }
    static customSections (module, name) {
      const h = Module.#of(module, 'WebAssembly.Module.customSections()')
      if (name === undefined) throw new TypeError('WebAssembly.Module.customSections(): Argument 1 is required')
      return native.customSections(h, String(name))
    }

    static { js.moduleHandle = (v) => isObject(v) && #h in v ? v.#h : undefined; js.moduleOf = (h) => new Module(secret, h) }
  }

  const link = (handle, imports, where) => {
    const wanted = native.imports(handle)
    if (imports !== undefined && !isObject(imports)) throw new TypeError(`${where}: Argument 1 must be an object`)
    if (wanted.length > 0 && imports === undefined) throw new TypeError(`${where}: Imports argument must be present and must be an object`)
    const given = wanted.map(([module, name, kind, type, mutable], i) => {
      const at = `${where}: Import #${i} "${module}"`, from = imports[module]
      if (!isObject(from)) throw new TypeError(`${at}: module is not an object or function`)
      const v = from[name], wrong = (text) => new LinkError(`${at} "${name}": ${text}`)
      switch (kind) {
        case 'function': if (typeof v !== 'function') throw wrong('function import requires a callable'); return functions.get(v) ?? native.importNew(handle, i, v)
        case 'memory': return js.memoryHandle(v) ?? (() => { throw wrong('memory import must be a WebAssembly.Memory object') })()
        case 'table': return js.tableHandle(v) ?? (() => { throw wrong('table import requires a WebAssembly.Table') })()
        case 'tag': return js.tagHandle(v) ?? (() => { throw wrong('tag import requires a WebAssembly.Tag') })()
        default: {
          const h = js.globalHandle(v); if (h) return h
          if (mutable) throw wrong('imported mutable global must be a WebAssembly.Global object')
          if (type === 1 ? typeof v !== 'bigint' : type < 4 && typeof v !== 'number') throw wrong(type === 1 ? 'global import must be a BigInt' : 'global import must be a number, valid Wasm reference, or WebAssembly.Global object')
          if (type === 4 || type === 130 || (type === 129 && v !== null && !functions.has(v))) throw wrong('imported global does not match the expected type')
          return native.globalNew(type, false, v)
        }
      }
    })
    const got = native.instantiate(handle, given, where + ': '), exports = create(null)
    native.exports(handle).forEach(([name, kind], i) => {
      const h = got[i]
      defineProperty(exports, name, { value: kind === 'function' ? functionFor(h) : kind === 'memory' ? js.memoryOf(h) : kind === 'table' ? js.tableOf(h) : kind === 'global' ? js.globalOf(h) : js.tagOf(h), enumerable: true, writable: true, configurable: true })
    })
    return freeze(exports)
  }

  class Instance {
    #exports
    constructor (module, imports) {
      if (module === secret) { this.#exports = link(arguments[1], arguments[2], 'WebAssembly.instantiate()'); return }
      const h = js.moduleHandle(module)
      if (!h) throw new TypeError('WebAssembly.Instance(): Argument 0 must be a WebAssembly.Module')
      this.#exports = link(h, imports, 'WebAssembly.Instance()')
    }

    get exports () { return this.#exports }
  }

  class Memory {
    #h; #buffer
    constructor (descriptor) {
      if (descriptor === secret) { this.#h = arguments[1]; return }
      if (!isObject(descriptor)) throw new TypeError('WebAssembly.Memory(): Argument 0 must be a memory descriptor')
      const [min, max] = limits(descriptor, 'WebAssembly.Memory()', 65536), shared = !!descriptor.shared
      if (max > 65536) throw new TypeError("WebAssembly.Memory(): Property 'maximum' is above the upper bound")
      if (shared && max < 0) throw new TypeError("WebAssembly.Memory(): If shared is true, maximum property should be specified.")
      const h = native.memoryNew(min, max, shared)
      if (!h) throw new RangeError('WebAssembly.Memory(): could not allocate memory')
      remember(this.#h = h, this)
    }

    grow (delta) {
      const h = this.#h, by = u32(delta, 'WebAssembly.Memory.grow()', 'Argument 0'), had = native.memoryGrow(h, by)
      if (had < 0) throw new RangeError('WebAssembly.Memory.grow(): Unable to grow instance memory')
      return had
    }

    get buffer () { // the one it gave last, unless a growth of the memory has detached it
      const had = this.#buffer
      return had !== undefined && had.byteLength !== 0 ? had : this.#fetch()
    }

    #fetch () { const b = native.memoryBuffer(this.#h); if (!is(sharedLengthOf, b)) this.#buffer = b; return b }
    static { js.memoryHandle = (v) => isObject(v) && #h in v ? v.#h : undefined; js.memoryOf = made(Memory) }
  }

  class Table {
    #h; #kind
    constructor (descriptor, value) {
      if (descriptor === secret) { this.#h = value; this.#kind = native.tableKind(value); return }
      if (!isObject(descriptor)) throw new TypeError('WebAssembly.Table(): Argument 0 must be a table descriptor')
      const kind = kindOf(descriptor.element, "WebAssembly.Table(): Descriptor property 'element' must be a WebAssembly reference type")
      if (kind < 128) throw new TypeError("WebAssembly.Table(): Descriptor property 'element' must be a WebAssembly reference type")
      const [min, max] = limits(descriptor, 'WebAssembly.Table()', 10000000)
      const h = native.tableNew(kind, min, max, arguments.length > 1 && value !== undefined ? Table.#element(kind, value, 'WebAssembly.Table(): Argument 2') : kind === 129 ? null : undefined)
      if (!h) throw new RangeError('WebAssembly.Table(): could not allocate table')
      this.#kind = kind; remember(this.#h = h, this)
    }

    static #element (kind, value, where) {
      if (kind === 129 && value !== null && !functions.has(value)) throw new TypeError(`${where} is invalid for table: function-typed object expected`)
      if (kind === 130) throw new TypeError(`${where} is invalid for table: exnref values cannot come from JavaScript`)
      return value
    }

    get length () { return native.tableSize(this.#h) }
    get (index) {
      const h = this.#h, i = u32(index, 'WebAssembly.Table.get()', 'Argument 0')
      if (i >= native.tableSize(h)) throw new RangeError(`WebAssembly.Table.get(): invalid address ${i} in ${this.#kind === 129 ? 'funcref' : 'externref'} table of size ${native.tableSize(h)}`)
      return native.tableGet(h, i)
    }

    set (index, value) {
      const h = this.#h, i = u32(index, 'WebAssembly.Table.set()', 'Argument 0')
      const v = arguments.length < 2 ? (this.#kind === 129 ? null : undefined) : Table.#element(this.#kind, value, 'WebAssembly.Table.set(): Argument 1')
      if (i >= native.tableSize(h)) throw new RangeError(`WebAssembly.Table.set(): invalid address ${i} in ${this.#kind === 129 ? 'funcref' : 'externref'} table of size ${native.tableSize(h)}`)
      native.tableSet(h, i, v)
    }

    grow (delta, value) {
      const h = this.#h, by = u32(delta, 'WebAssembly.Table.grow()', 'Argument 0'), had = native.tableSize(h)
      const v = arguments.length < 2 || value === undefined ? (this.#kind === 129 ? null : undefined) : Table.#element(this.#kind, value, 'WebAssembly.Table.grow(): Argument 1')
      if (!native.tableGrow(h, by, v)) throw new RangeError('WebAssembly.Table.grow(): failed to grow table by ' + by)
      return had
    }

    static { js.tableHandle = (v) => isObject(v) && #h in v ? v.#h : undefined; js.tableOf = made(Table) }
  }

  class Global {
    #h; #kind; #mutable
    constructor (descriptor, value) {
      if (descriptor === secret) { this.#h = value; [this.#kind, this.#mutable] = native.globalType(value); return }
      if (!isObject(descriptor)) throw new TypeError('WebAssembly.Global(): Argument 0 must be a global descriptor')
      const mutable = !!descriptor.mutable, text = "WebAssembly.Global(): Descriptor property 'value' must be a WebAssembly type"
      const kind = kindOf(descriptor.value, text)
      if (kind === 130) throw new TypeError(text)
      if (kind === 4 && value !== undefined) throw new TypeError("WebAssembly.Global(): Invalid value for v128")
      const v = value !== undefined || (kind === 128 && arguments.length > 1) ? Global.#valid(kind, value, 'WebAssembly.Global(): Argument 1') : kind === 1 ? 0n : kind < 4 ? 0 : kind === 129 ? null : undefined
      this.#kind = kind; this.#mutable = mutable
      remember(this.#h = native.globalNew(kind, mutable, v), this)
    }

    static #valid (kind, v, where) {
      if (kind === 129 && v !== null && !functions.has(v)) throw new TypeError(`${where}: The value of funcref globals must be null or an exported function`)
      return v
    }

    #get (where) { if (this.#kind === 4 || this.#kind === 130) throw new TypeError(`${where}: Can't get the value of ${this.#kind === 4 ? 's128' : 'exnref'} WebAssembly.Global`); return native.globalGet(this.#h) }
    get value () { return this.#get('get WebAssembly.Global.value') }
    set value (v) {
      const h = this.#h
      if (!this.#mutable) throw new TypeError("set WebAssembly.Global.value: Can't set the value of an immutable global.")
      if (this.#kind === 4 || this.#kind === 130) throw new TypeError(`set WebAssembly.Global.value: Can't set the value of ${this.#kind === 4 ? 's128' : 'exnref'} WebAssembly.Global`)
      native.globalSet(h, this.#kind, Global.#valid(this.#kind, v, 'set WebAssembly.Global.value: Argument 0'))
    }

    valueOf () { return this.#get('WebAssembly.Global.valueOf()') }
    static { js.globalHandle = (v) => isObject(v) && #h in v ? v.#h : undefined; js.globalOf = made(Global) }
  }

  class Tag {
    #h
    constructor (type) {
      if (type === secret) { this.#h = arguments[1]; return }
      if (!isObject(type)) throw new TypeError('WebAssembly.Tag(): Argument 0 must be a tag type')
      if (!isObject(type.parameters)) throw new TypeError("WebAssembly.Tag(): Argument 0 must be a tag type with 'parameters'")
      const params = [...type.parameters].map((p, i) => kindOf(p, `WebAssembly.Tag(): Argument 0 parameter type at index #${i} must be a value type`))
      remember(this.#h = native.tagNew(params), this)
    }

    static { js.tagHandle = (v) => isObject(v) && #h in v ? v.#h : undefined; js.tagOf = made(Tag) }
  }

  class Exception {
    #h
    constructor (tag, payload, options) {
      if (tag === secret) { this.#h = payload; return }
      const t = js.tagHandle(tag)
      if (!t) throw new TypeError('WebAssembly.Exception(): Argument 0 must be a WebAssembly tag')
      if (t === native.jsTag) throw new TypeError('WebAssembly.Exception(): Argument 0 cannot be WebAssembly.JSTag')
      const types = native.tagTypes(t), values = [...payload]
      if (values.length !== types.length) throw new TypeError(`WebAssembly.Exception(): Number of exception values does not match signature length`)
      if (types.some((k) => k === 4 || k === 130)) throw new TypeError('WebAssembly.Exception(): Invalid type v128')
      this.#h = native.exnNew(t, types, values)
      if (isObject(options) && options.traceStack) defineProperty(this, 'stack', { value: new Error().stack, writable: true, configurable: true })
      remember(this.#h, this)
    }

    is (tag) {
      const t = js.tagHandle(tag), h = this.#h
      if (!t) throw new TypeError('WebAssembly.Exception.is(): Argument 0 must be a WebAssembly tag')
      return native.id(native.exnTag(h)) === native.id(t)
    }

    getArg (tag, index) {
      const h = this.#h
      if (!this.is(tag)) throw new TypeError('WebAssembly.Exception.getArg(): First argument does not match the exception tag')
      const i = u32(index, 'WebAssembly.Exception.getArg()', 'Index'), types = native.tagTypes(js.tagHandle(tag))
      if (i >= types.length) throw new RangeError('WebAssembly.Exception.getArg(): Index must be convertible to a valid number')
      if (types[i] === 4 || types[i] === 130) throw new TypeError('WebAssembly.Exception.getArg(): Invalid type v128')
      return native.exnValues(h)[i]
    }

    static { js.exnHandle = (v) => isObject(v) && #h in v ? v.#h : undefined; js.exnOf = made(Exception) }
  }

  // ---- what webassembly.cc calls ----
  const traps = new WeakSet() // errors of traps: no handler of a module gets one that passes through it again
  js.functionFor = functionFor
  js.functionHandle = (v) => typeof v === 'function' ? functions.get(v) : undefined
  js.error = (kind, message) => {
    if (kind === 0) return new CompileError(message); if (kind === 1) return new LinkError(message)
    const e = kind === 2 ? new RuntimeError(message) : new RangeError(message); traps.add(e); return e
  }
  js.thrown = (v) => isObject(v) ? js.exnHandle(v) ?? (traps.has(v) || undefined) : undefined
  js.list = (v, n) => {
    if (!isObject(v) || typeof v[Symbol.iterator] !== 'function') throw new TypeError('multi-return value must be iterable')
    const a = [...v]; if (a.length !== n) throw new TypeError('multi-return length mismatch'); return a
  }
  const asInt64 = BigInt.asIntN
  js.int64 = (v) => asInt64(64, v)
  js.toMessage = (v) => {
    const module = js.moduleHandle(v), memory = js.memoryHandle(v)
    if (module) return [native.moduleBytes(module)]
    const most = memory ? native.memoryMost(memory) : -1
    return most < 0 ? undefined : [native.memoryBuffer(memory), most]
  }
  js.fromMessage = ([buffer, most]) => {
    if (most === undefined) return new Module(new Uint8Array(buffer))
    const h = native.memoryOver(new Uint8Array(buffer), most)
    if (!h) throw new TypeError('the message has no WebAssembly.Memory')
    return js.memoryOf(h)
  }

  // ---- the namespace ----
  const later = async (f) => f() // what goes wrong is the promise's
  const response = async (source) => {
    const r = await source, fail = (code, text) => { const e = new TypeError(text); e.code = code; return e }
    if (!isObject(r) || typeof r.arrayBuffer !== 'function' || !isObject(r.headers)) throw fail('ERR_INVALID_ARG_TYPE', 'The "source" argument must be an instance of Response or an Promise resolving to Response.')
    const type = r.headers.get('Content-Type')
    if (type !== 'application/wasm') throw fail('ERR_WEBASSEMBLY_RESPONSE', `WebAssembly response has unsupported MIME type '${type}'`)
    if (!r.ok) throw fail('ERR_WEBASSEMBLY_RESPONSE', `WebAssembly response has status code ${r.status}`)
    if (r.bodyUsed) throw fail('ERR_WEBASSEMBLY_RESPONSE', 'WebAssembly response body has already been used')
    return r.body && typeof r.body.getReader === 'function' ? chunksOf(r.body) : new Uint8Array(await r.arrayBuffer())
  }
  // Each chunk is checked as it arrives: a stream that yields something else need not end
  const chunksOf = async (stream) => {
    const reader = stream.getReader(), chunks = []
    let length = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = chunkOf(value).slice() // the source may use its buffer again
        chunks.push(chunk)
        length += chunk.length
      }
    } catch (error) {
      reader.cancel(error).catch(() => {})
      throw error
    }
    const all = new Uint8Array(length)
    let at = 0
    for (const chunk of chunks) { all.set(chunk, at); at += chunk.length }
    return all
  }
  const chunkOf = (v) => {
    const fail = (code, text) => { const e = new TypeError(text); e.code = code; return e }
    let buffer = v
    if (ArrayBuffer.isView(v)) buffer = v.buffer
    else if (!(v !== null && typeof v === 'object' && (is(lengthOf, v) || is(sharedLengthOf, v)))) throw fail('ERR_INVALID_ARG_TYPE', 'chunk must be an ArrayBufferView or an ArrayBuffer') // Node's words
    // A detached buffer reads as no bytes, and a stream of nothing else would never end. A shared one cannot be detached.
    if (detachedOf && is(detachedOf, buffer) && apply(detachedOf, buffer, [])) throw fail('ERR_INVALID_STATE', 'Underlying ArrayBuffer has been detached from the view or out-of-bounds')
    return bytesOf(v, 'WebAssembly.compileStreaming()')
  }
  const compiled = (bytes, where) => js.moduleOf(native.compile(bytes, where + ': '))
  const both = (bytes, imports) => { const module = compiled(bytes, 'WebAssembly.instantiate()'); return { module, instance: new Instance(secret, js.moduleHandle(module), imports) } }
  const copy = (bytes, where) => bytesOf(bytes, where).slice() // the caller may change them before the promise's turn
  const functionsOf = {
    compile (bytes) { return later(() => { const b = copy(bytes, 'WebAssembly.compile()'); return later(async () => { await null; return compiled(b, 'WebAssembly.compile()') }) }) },
    validate (bytes) { return native.validate(bytesOf(bytes, 'WebAssembly.validate()')) },
    instantiate (source, imports) {
      return later(async () => {
        const h = js.moduleHandle(source)
        if (imports !== undefined && !isObject(imports)) throw new TypeError('WebAssembly.instantiate(): Argument 1 must be an object')
        if (h) { await null; return new Instance(secret, h, imports) }
        const b = copy(source, 'WebAssembly.instantiate()'); await null
        return both(b, imports)
      })
    },
    compileStreaming (source) { return later(async () => compiled(await response(source), 'WebAssembly.compileStreaming()')) },
    instantiateStreaming (source, imports) { return later(async () => both(await response(source), imports)) }
  }
  const WebAssembly = {}
  const types = { Module, Instance, Memory, Table, Global, Tag, Exception }
  for (const [name, type] of Object.entries(types)) {
    for (const on of [type, type.prototype]) for (const key of Object.getOwnPropertyNames(on)) { // methods are enumerable, as in every interface of the web
      if (key === 'constructor' || key === 'prototype' || key === 'length' || key === 'name') { if (!(on === type.prototype && key === 'length')) continue }
      defineProperty(on, key, { ...getOwnPropertyDescriptor(on, key), enumerable: true })
    }
    defineProperty(type.prototype, Symbol.toStringTag, { value: `WebAssembly.${name}`, configurable: true })
    defineProperty(type, 'length', { value: 1, configurable: true })
  }
  for (const [name, f] of Object.entries(functionsOf)) defineProperty(WebAssembly, name, { value: f, writable: true, enumerable: true, configurable: true })
  for (const [name, type] of Object.entries({ ...types, CompileError, LinkError, RuntimeError })) defineProperty(WebAssembly, name, { value: type, writable: true, enumerable: false, configurable: true })
  defineProperties(WebAssembly, { JSTag: { value: js.tagOf(native.jsTag), writable: false, enumerable: false, configurable: false }, [Symbol.toStringTag]: { value: 'WebAssembly', configurable: true } })
  return WebAssembly
}
