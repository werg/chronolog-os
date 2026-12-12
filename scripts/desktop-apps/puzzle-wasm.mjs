// SPDX-License-Identifier: MIT
// The pinned toolchain emits a sealed module with internally defined numeric
// globals. Export the mutable globals without changing their indices or code.
export function exposeWasmGlobals(wasm) {
  const original = new WebAssembly.Module(wasm)
  if (WebAssembly.Module.imports(original).some(({ kind }) => kind !== 'function')) {
    throw new Error('Checkpoint requires internally defined Wasm memory, globals and table')
  }
  const leb = value => {
    const bytes = []
    do {
      const digit = value & 127
      value >>>= 7
      bytes.push(digit | (value ? 128 : 0))
    } while (value)
    return Buffer.from(bytes)
  }
  let offset = 8
  function u32() {
    let value = 0
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = wasm[offset++]
      value += (byte & 127) * 2 ** shift
      if (!(byte & 128)) return value
    }
    throw new Error('Invalid Wasm section integer')
  }
  function skipLeb() {
    while (wasm[offset++] & 128) {}
  }
  const globals = []
  const sections = [wasm.subarray(0, 8)]
  const knownTypes = new Map([[0x7f, 'i32'], [0x7e, 'i64'], [0x7d, 'f32'], [0x7c, 'f64']])
  let exported = false
  while (offset < wasm.length) {
    const start = offset
    const section = wasm[offset++]
    const length = u32()
    const end = offset + length
    if (section === 6) {
      const count = u32()
      for (let index = 0; index < count; index++) {
        const type = knownTypes.get(wasm[offset++])
        const mutable = wasm[offset++]
        if (!type || mutable > 1) throw new Error('Unsupported Wasm global declaration')
        const opcode = wasm[offset++]
        if (opcode === 0x41 || opcode === 0x42 || opcode === 0x23) skipLeb()
        else if (opcode === 0x43) offset += 4
        else if (opcode === 0x44) offset += 8
        else throw new Error('Unsupported Wasm global initializer')
        if (wasm[offset++] !== 0x0b) throw new Error('Unsupported Wasm global initializer expression')
        if (mutable) globals.push({ name: `__chronolog_global_${index}`, type, index })
      }
      if (offset !== end) throw new Error('Unexpected bytes in Wasm global section')
    }
    if (section === 7) {
      const count = u32()
      const additions = globals.flatMap(({ name, index }) => [leb(name.length), Buffer.from(name), Buffer.from([3]), leb(index)])
      const payload = Buffer.concat([leb(count + globals.length), wasm.subarray(offset, end), ...additions])
      sections.push(Buffer.from([7]), leb(payload.length), payload)
      exported = true
    } else {
      sections.push(wasm.subarray(start, end))
    }
    offset = end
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
export function wasmCheckpoint(memory, exports, descriptors, refreshViews) {
  const types = {
    i32: ['getInt32', 'setInt32'], i64: ['getBigInt64', 'setBigInt64'],
    f32: ['getFloat32', 'setFloat32'], f64: ['getFloat64', 'setFloat64'],
  }
  const globals = descriptors.map(([name, type]) => [exports[name], ...types[type]])
  return {
    save() {
      const values = new Uint8Array(globals.length * 8)
      const view = new DataView(values.buffer)
      globals.forEach(([global, , set], index) => view[set](index * 8, global.value, true))
      return { memory: new Uint8Array(memory.buffer).slice(), globals: values }
    },
    validate(bytes, values) {
      return bytes.byteLength >= memory.buffer.byteLength && bytes.byteLength % 65536 === 0 &&
        values.byteLength === globals.length * 8
    },
    restore(bytes, values) {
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
