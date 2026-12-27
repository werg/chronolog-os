// SPDX-License-Identifier: MIT
// What is changed of CPython's Wasm file before it ships.

// Strip custom sections (names, DWARF) at packaging time, before hashing or chunking. The
// regular WASI instrumenter drops them too.
export function stripCustomSections(wasm: Buffer) {
  const parts = [wasm.subarray(0, 8)]
  for (let pos = 8; pos < wasm.length;) {
    const start = pos
    const id = wasm[pos++]
    let size = 0
    for (let shift = 0; ; shift += 7) {
      if (shift > 28 || pos === wasm.length) throw new Error('CPYTHON_WASM_SECTION')
      const b = wasm[pos++]
      if (b === undefined) throw new Error('CPYTHON_WASM_SECTION')
      size += (b & 127) * 2 ** shift
      if ((b & 128) === 0) break
    }
    pos += size
    if (pos > wasm.length) throw new Error('CPYTHON_WASM_SECTION')
    if (id !== 0) parts.push(wasm.subarray(start, pos))
  }
  const result = Buffer.concat(parts)
  if (!WebAssembly.validate(result)) throw new Error('CPYTHON_WASM_INVALID')
  return result
}

const leb = (bytes: Uint8Array, pos: number): [value: number, next: number] => {
  let value = 0
  for (let shift = 0; ; shift += 7) {
    if (shift > 28 || pos >= bytes.length) throw new Error('CPYTHON_WASM_SECTION')
    const b = bytes[pos++]
    if (b === undefined) throw new Error('CPYTHON_WASM_SECTION')
    value += (b & 127) * 2 ** shift
    if ((b & 128) === 0) return [value, pos]
  }
}
const uleb = (n: number) => { const out: number[] = []; do { let b = n & 127; n = Math.floor(n / 128); if (n) b |= 128; out.push(b) } while (n); return out }

/**
 * Export the function the name section calls `name` as `exportName` (unchanged when it is already
 * exported or has no such function). CPython's libc `raise` is exported this way so that a job
 * delivers SIGINT to its handler (`WASM_CONTINUATION_SIGNAL_EXPORT` of Chronolog's resumable compiler).
 */
export function exportNamedFunction(wasm: Buffer, name: string, exportName = name) {
  const sections: { id: number, start: number, body: number, end: number }[] = []
  let index: number | null = null
  for (let pos = 8; pos < wasm.length;) {
    const start = pos
    const id = wasm[pos++]
    if (id === undefined) throw new Error('CPYTHON_WASM_SECTION')
    const [size, body] = leb(wasm, pos)
    pos = body + size
    if (pos > wasm.length) throw new Error('CPYTHON_WASM_SECTION')
    sections.push({ id, start, body, end: pos })
    if (id !== 0) continue
    const [nameLen, at] = leb(wasm, body)
    if (Buffer.from(wasm.subarray(at, at + nameLen)).toString('utf8') !== 'name') continue
    for (let sub = at + nameLen; sub < pos;) {
      const kind = wasm[sub++]
      const [len, data] = leb(wasm, sub)
      sub = data + len
      if (kind !== 1) continue
      let [count, p] = leb(wasm, data)
      for (; count > 0; count--) {
        let idx, n
        ;[idx, p] = leb(wasm, p)
        ;[n, p] = leb(wasm, p)
        if (Buffer.from(wasm.subarray(p, p + n)).toString('utf8') === name) index ??= idx
        p += n
      }
    }
  }
  if (index === null) return wasm
  const exports = sections.find(s => s.id === 7)
  if (!exports) throw new Error('CPYTHON_WASM_EXPORTS')
  let [count, p] = leb(wasm, exports.body)
  const entries = p
  for (let i = 0; i < count; i++) {
    let n
    ;[n, p] = leb(wasm, p)
    if (Buffer.from(wasm.subarray(p, p + n)).toString('utf8') === exportName) return wasm
    p += n + 1
    ;[, p] = leb(wasm, p)
  }
  const label = Buffer.from(exportName, 'utf8')
  const body = Buffer.concat([Buffer.from(uleb(count + 1)), wasm.subarray(entries, exports.end),
    Buffer.from(uleb(label.length)), label, Buffer.from([0, ...uleb(index)])])
  const result = Buffer.concat([wasm.subarray(0, exports.start), Buffer.from([7, ...uleb(body.length)]), body, wasm.subarray(exports.end)])
  if (!WebAssembly.validate(result)) throw new Error('CPYTHON_WASM_INVALID')
  return result
}

/** The interpreter as it ships: a job delivers Ctrl-C through libc's `raise`, so that is exported; names and debug sections stay behind. */
export function shippedInterpreter(wasm: Buffer) {
  const out = stripCustomSections(exportNamedFunction(wasm, 'raise'))
  if (!WebAssembly.Module.exports(new WebAssembly.Module(new Uint8Array(out))).some(e => e.name === 'raise' && e.kind === 'function')) {
    throw new Error('PYTHON_IMAGE_NO_RAISE: export libc raise (link with -Wl,--export=raise, or keep the name section)')
  }
  return out
}
