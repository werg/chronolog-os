// SPDX-License-Identifier: MIT
// Build-time Wasm inspection for Emscripten capture. The runtime half lives in
// capture.ts and never parses binaries.

const valueTypes = new Map([[0x7f, 'i32'], [0x7e, 'i64'], [0x7d, 'f32'], [0x7c, 'f64'], [0x7b, 'v128'],
  [0x70, 'funcref'], [0x6f, 'externref']])
const kinds = ['function', 'table', 'memory', 'global', 'tag']

function reader(wasm: Uint8Array) {
  let offset = 0
  const r = {
    get offset() { return offset },
    set offset(value) { offset = value },
    byte() {
      if (offset >= wasm.length) throw new Error('Truncated Wasm module')
      return wasm[offset++]!
    },
    u32() {
      let value = 0
      for (let shift = 0; shift < 35; shift += 7) {
        const byte = r.byte()
        value += (byte & 127) * 2 ** shift
        if (!(byte & 128)) return value
      }
      throw new Error('Invalid Wasm section integer')
    },
    skipLeb() { while (r.byte() & 128) {} },
    name() {
      const length = r.u32()
      const text = new TextDecoder('utf-8', { fatal: true }).decode(wasm.subarray(offset, offset + length))
      offset += length
      return text
    },
    limits() {
      const flags = r.byte()
      const minimum = r.u32()
      const maximum = flags & 1 ? r.u32() : null
      return { minimum, maximum, shared: !!(flags & 2), memory64: !!(flags & 4) }
    },
    valueType() {
      const code = r.byte()
      const type = valueTypes.get(code)
      if (!type) throw new Error(`Unsupported Wasm value type 0x${code.toString(16)}`)
      return type
    },
  }
  return r
}

// Lists the module's types, imports with their signatures, globals and exports.
export function parseWasm(wasm: Uint8Array) {
  wasm = Uint8Array.from(wasm)
  if (wasm.length < 8 || wasm[0] !== 0 || wasm[1] !== 0x61 || wasm[2] !== 0x73 || wasm[3] !== 0x6d) {
    throw new Error('Not a Wasm module')
  }
  const r = reader(wasm)
  r.offset = 8
  const types: { params: string[]; results: string[]; }[] = []
  const imports: { module: string; name: string; kind: string; type?: { params: string[]; results: string[] } | string; limits?: { minimum: number; maximum: number | null; shared: boolean; memory64: boolean }; mutable?: boolean }[] = []
  const globals: { index: number; type: string; mutable: boolean; }[] = []
  const exports: { name: string; kind: string; index: number; }[] = []
  let importedGlobals = 0
  let table: { minimum: number; maximum: number | null; shared: boolean; memory64: boolean } | null = null
  let memory: { minimum: number; maximum: number | null; shared: boolean; memory64: boolean } | null = null
  let start: number | null = null
  while (r.offset < wasm.length) {
    const id = r.byte()
    const length = r.u32()
    const end = r.offset + length
    if (id === 1) {
      for (let count = r.u32(), i = 0; i < count; i++) {
        if (r.byte() !== 0x60) throw new Error('Unsupported Wasm type form')
        const params = Array.from({ length: r.u32() }, () => r.valueType())
        const results = Array.from({ length: r.u32() }, () => r.valueType())
        types.push({ params, results })
      }
    } else if (id === 2) {
      for (let count = r.u32(), i = 0; i < count; i++) {
        const module = r.name(), name = r.name(), kind = kinds[r.byte()] ?? ''
        const entry: (typeof imports)[number] = { module, name, kind }
        if (kind === 'function') entry.type = types[r.u32()]
        else if (kind === 'table') { r.valueType(); entry.limits = r.limits() }
        else if (kind === 'memory') entry.limits = r.limits()
        else if (kind === 'global') { entry.type = r.valueType(); entry.mutable = !!r.byte(); importedGlobals++ }
        else throw new Error(`Unsupported Wasm import kind for ${module}.${name}`)
        imports.push(entry)
      }
    } else if (id === 4) {
      const count = r.u32()
      if (count) { r.valueType(); table = r.limits() }
    } else if (id === 5) {
      const count = r.u32()
      if (count) memory = r.limits()
    } else if (id === 6) {
      for (let count = r.u32(), i = 0; i < count; i++) {
        const type = r.valueType()
        const mutable = r.byte()
        if (mutable > 1) throw new Error('Unsupported Wasm global declaration')
        const opcode = r.byte()
        if (opcode === 0x41 || opcode === 0x42 || opcode === 0x23) r.skipLeb()
        else if (opcode === 0x43) r.offset += 4
        else if (opcode === 0x44) r.offset += 8
        else throw new Error('Unsupported Wasm global initializer')
        if (r.byte() !== 0x0b) throw new Error('Unsupported Wasm global initializer expression')
        globals.push({ index: importedGlobals + i, type, mutable: !!mutable })
      }
      if (r.offset !== end) throw new Error('Unexpected bytes in Wasm global section')
    } else if (id === 7) {
      for (let count = r.u32(), i = 0; i < count; i++) {
        exports.push({ name: r.name(), kind: kinds[r.byte()] ?? '', index: r.u32() })
      }
    } else if (id === 8) {
      start = r.u32()
    }
    r.offset = end
  }
  return { types, imports, globals, exports, table, memory, start }
}

// The pinned toolchain emits a sealed module with internally defined numeric
// globals. Export the mutable globals without changing their indices or code.
export function exposeWasmGlobals(wasm: Uint8Array) {
  const buf = Buffer.from(wasm)
  const parsed = parseWasm(buf)
  if (parsed.imports.some(({ kind }) => kind !== 'function')) {
    throw new Error('Checkpoint requires internally defined Wasm memory, globals and table')
  }
  const globals = parsed.globals.filter(({ mutable, type }) => {
    if (!['i32', 'i64', 'f32', 'f64'].includes(type)) throw new Error('Unsupported Wasm global declaration')
    return mutable
  }).map(({ index, type }) => ({ name: `__chronolog_global_${index}`, type, index }))
  const leb = (value: number) => {
    const bytes: number[] = []
    do {
      const digit = value & 127
      value >>>= 7
      bytes.push(digit | (value ? 128 : 0))
    } while (value)
    return Buffer.from(bytes)
  }
  const r = reader(buf)
  r.offset = 8
  const sections = [buf.subarray(0, 8)]
  let exported = false
  while (r.offset < buf.length) {
    const start = r.offset
    const section = r.byte()
    const length = r.u32()
    const end = r.offset + length
    if (section === 7) {
      const count = r.u32()
      const additions = globals.flatMap(({ name, index }) => [leb(name.length), Buffer.from(name), Buffer.from([3]), leb(index)])
      const payload = Buffer.concat([leb(count + globals.length), buf.subarray(r.offset, end), ...additions])
      sections.push(Buffer.from([7]), leb(payload.length), payload)
      exported = true
    } else {
      sections.push(buf.subarray(start, end))
    }
    r.offset = end
  }
  if (!exported) throw new Error('Wasm module has no export section')
  const binary = Buffer.concat(sections)
  const checked = new WebAssembly.Module(binary)
  const exports = WebAssembly.Module.exports(checked)
  if (!exports.some(({ kind }) => kind === 'memory') || globals.some(({ name }) =>
    !exports.some(entry => entry.kind === 'global' && entry.name === name))) {
    throw new Error('Wasm checkpoint exports are incomplete')
  }
  return { binary, globals: globals.map(({ name, type }) => [name, type]) }
}

// Embedded into each game. Save bytes and typed mutable globals separately so
// an adapter can add host resources without using game-level serialization.
type WasmGlobalType = 'i32' | 'i64' | 'f32' | 'f64'
type DataViewGetter = 'getInt32' | 'getBigInt64' | 'getFloat32' | 'getFloat64'
type DataViewSetter = 'setInt32' | 'setBigInt64' | 'setFloat32' | 'setFloat64'

export function wasmCheckpoint(
  memory: WebAssembly.Memory,
  exports: Record<string, WebAssembly.Global>,
  descriptors: [string, WasmGlobalType][],
  refreshViews: () => void,
) {
  const types: Record<WasmGlobalType, [DataViewGetter, DataViewSetter]> = {
    i32: ['getInt32', 'setInt32'], i64: ['getBigInt64', 'setBigInt64'],
    f32: ['getFloat32', 'setFloat32'], f64: ['getFloat64', 'setFloat64'],
  }
  const globals: [WebAssembly.Global, DataViewGetter, DataViewSetter][] = descriptors.map(([name, type]) => {
    const g = exports[name]
    if (!g) throw new Error(`Missing exported global ${name}`)
    return [g, ...types[type]]
  })
  return {
    save() {
      const values = new Uint8Array(globals.length * 8)
      const view = new DataView(values.buffer)
      globals.forEach(([global, , set], index) => {
        if (set === 'setBigInt64') view.setBigInt64(index * 8, global.value as bigint, true)
        else view[set](index * 8, global.value as number, true)
      })
      return { memory: new Uint8Array(memory.buffer).slice(), globals: values }
    },
    validate(bytes: Uint8Array, values: Uint8Array) {
      return bytes.byteLength >= memory.buffer.byteLength && bytes.byteLength % 65536 === 0 &&
        values.byteLength === globals.length * 8
    },
    restore(bytes: Uint8Array, values: Uint8Array) {
      if (!this.validate(bytes, values)) throw new Error('Invalid Wasm memory or global state')
      const growth = (bytes.byteLength - memory.buffer.byteLength) / 65536
      if (growth) {
        memory.grow(growth)
        refreshViews()
      }
      new Uint8Array(memory.buffer).set(bytes)
      const view = new DataView(values.buffer, values.byteOffset, values.byteLength)
      globals.forEach(([global, get], index) => { global.value = view[get](index * 8, true) })
    },
  }
}
