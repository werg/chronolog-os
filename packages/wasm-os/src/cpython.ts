// SPDX-License-Identifier: MIT
// Host-side builder. No network, toolchain or native imports enter the guest.
import { readFileSync } from 'node:fs'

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

// The chronolog module (chronolog.py): /dev/chronolog's calls from Python.
const bridge = readFileSync(new URL('./chronolog.py', import.meta.url))

// The IPython session driver imports IPython only when used. Mount the pinned
// IPython libraries (the python preset does) to run `python3 -m chronolog_ipython`.
const ipythonDriver = readFileSync(new URL('./chronolog_ipython.py', import.meta.url))
// The notebook kernel (`python3 -m chronolog_kernel`, notebook-kernel.ts) uses
// IPython when it is mounted and the standard library otherwise.
const kernelDriver = readFileSync(new URL('./chronolog_kernel.py', import.meta.url))
const source = (name: string) => readFileSync(new URL(name, import.meta.url))

/**
 * The Chronolog modules every /pkg/python3 adds to its standard library, by path below lib/: the
 * chronolog module, the IPython and kernel drivers, pip's adapter, the site hook that loads it, and what that hook adapts.
 */
export const PYTHON_DRIVERS = Object.freeze({
  'python3.13/chronolog.py': bridge, 'python3.13/chronolog_ipython.py': ipythonDriver, 'python3.13/chronolog_kernel.py': kernelDriver,
  'python3.13/chronolog_pip.py': source('./chronolog_pip.py'), 'python3.13/sitecustomize.py': source('./sitecustomize.py'),
  'python3.13/chronolog_pytest.py': source('./chronolog_pytest.py'),
  'python3.13/chronolog_hot.py': source('./chronolog_hot.py'),
  'python3.13/chronolog_jit.py': source('./chronolog_jit.py'),
  'python3.13/chronolog_kernels.py': source('./chronolog_kernels.py'),
  'python3.13/chronolog_adapt.py': source('./chronolog_adapt.py'),
})

/** Where site finds the image's libraries: one `.pth` in /pkg/python3's site-packages. */
export const PYTHON_LIBRARIES_PTH = 'python3.13/site-packages/chronolog-image.pth'

/**
 * The `.pth` that puts each library mount (/pkg/<name>/lib) on every Python's path, after the
 * standard library and the user site (where pip installs), so importlib.metadata and pip see the
 * libraries' dist-info as installed.
 */
export function librariesPth(names: Iterable<string>) {
  return Buffer.from(['# The image\'s Python libraries, each mounted at /pkg/<name>/lib.',
    ...[...new Set(names)].sort().map(name => `/pkg/${name}/lib`), ''].join('\n'))
}
