import { casRef, computeBlobDagHash, parseCasRef, putBlobDag, readBlobDag } from '@chronolog/peer-session/kernel'
import { bytesToHex, sha256Sync } from '../bytes.mjs'
import { fail } from './common.mjs'

export const RTLD_LOCAL = 0, RTLD_NOW = 2, RTLD_GLOBAL = 256
const align = (n, power) => Math.ceil(n / (2 ** power)) * (2 ** power)

// LLVM's dylink.0 WASM_DYLINK_MEM_INFO: sizes and log2 alignments.
function layout(module) {
  const [section] = WebAssembly.Module.customSections(module, 'dylink.0')
  if (!section) return [65536, 4, 1, 0]
  const bytes = new Uint8Array(section)
  let pos = 0
  function leb() {
    let n = 0
    for (let shift = 0; shift < 35 && pos < bytes.length; shift += 7) {
      const b = bytes[pos++]
      n += (b & 127) * 2 ** shift
      if (!(b & 128) && n <= 0xffffffff) return n
    }
    fail('ENOEXEC')
  }
  if (leb() !== 1) fail('ENOEXEC')
  const length = leb(), start = pos
  const info = [leb(), leb(), leb(), leb()]
  if (pos - start !== length || info[1] > 31 || info[3] > 31) fail('ENOEXEC')
  return info
}

export function createDynamicLinker({ memory, table, stackPointer, memoryBase = memory.buffer.byteLength,
  tableBase = Math.max(1, table.length), imports = {}, vfs } = {}) {
  const handles = new Map(), loaded = new Map()
  let nextHandle = 1, error = null
  const stack = stackPointer ?? new WebAssembly.Global({ value: 'i32', mutable: true }, memoryBase)
  function reject(message) { error = message; return null }
  function lookup(name) {
    if (Object.hasOwn(imports.env ?? {}, name)) return imports.env[name]
    for (const record of handles.values()) {
      if (record.global && Object.hasOwn(record.exports, name)) return record.exports[name]
    }
  }
  function dlsym(handle, name) {
    const value = handle === 0 ? lookup(name) : handles.get(handle)?.exports[name]
    return value ?? reject('undefined symbol: ' + name)
  }
  function dlopen(path, flags = RTLD_NOW, bytes) {
    if ((flags & ~(RTLD_NOW | RTLD_GLOBAL)) !== 0) return reject('invalid flags')
    const global = Boolean(flags & RTLD_GLOBAL)
    if (loaded.has(path)) {
      const record = loaded.get(path)
      record.refs++
      record.global ||= global
      return record.handle
    }
    try {
      const module = new WebAssembly.Module(bytes ?? vfs.read(path))
      const [size, alignment, slots, slotAlignment] = layout(module)
      const base = align(memoryBase, alignment), index = align(tableBase, slotAlignment)
      if (base + size > 2 ** 32 || index + slots > 2 ** 32) fail('ENOMEM')
      const env = Object.assign(Object.create(null), imports.env, { memory, __indirect_function_table: table,
        __stack_pointer: stack, __memory_base: base, __table_base: index })
      const bindings = { ...imports, env, 'GOT.func': Object.create(null), 'GOT.mem': Object.create(null) }
      const got = []
      for (const { module: ns, name } of WebAssembly.Module.imports(module)) {
        if (ns === 'GOT.mem' || ns === 'GOT.func') {
          const slot = new WebAssembly.Global({ value: 'i32', mutable: true }, 0)
          bindings[ns][name] = slot
          got.push({ ns, name, slot })
        } else if (ns === 'env' && !Object.hasOwn(env, name)) {
          env[name] = lookup(name) ?? fail('ENOEXEC')
        } else if (!Object.hasOwn(bindings, ns) || !Object.hasOwn(bindings[ns], name)) fail('ENOEXEC')
      }
      const extra = Math.ceil((base + size - memory.buffer.byteLength) / 65536)
      if (extra > 0) memory.grow(extra)
      if (index + slots > table.length) table.grow(index + slots - table.length)
      const { exports } = new WebAssembly.Instance(module, bindings)
      memoryBase = base + size
      tableBase = index + slots
      for (const { ns, name, slot } of got) {
        const local = exports[name]
        const value = local ?? lookup(name) ?? fail('ENOEXEC')
        if (ns === 'GOT.func') {
          if (tableBase >= table.length) table.grow(1)
          table.set(tableBase, value)
          slot.value = tableBase++
        } else {
          const address = value instanceof WebAssembly.Global ? value.value : value
          if (!Number.isInteger(address)) fail('ENOEXEC')
          slot.value = address + (local ? base : 0)
        }
      }
      exports.__wasm_apply_data_relocs?.()
      exports.__wasm_call_ctors?.()
      const handle = nextHandle++
      const record = { handle, path, exports, global, refs: 1 }
      loaded.set(path, record)
      handles.set(handle, record)
      return handle
    } catch (cause) {
      return reject('dlopen: ' + path + ': ' + (cause.code ?? cause.name))
    }
  }
  function dlclose(handle) {
    const record = handles.get(handle)
    if (!record) return reject('invalid handle')
    if (--record.refs === 0) {
      handles.delete(handle)
      loaded.delete(record.path)
    }
    return 0
  }
  return { dlopen, dlsym, dlclose, dlerror() { const last = error; error = null; return last } }
}

/** Import one explicitly selected wheel member. Never pass a native shared
 * library to a platform loader or weaken the pure-Python wheel gate. */
export async function installWasmWheelExtension(cas, { path, wheelBytes, bytes, expectedSha256 }) {
  if (!/\.(?:so|wasm)$/u.test(path)) fail('ENOEXEC')
  if (wheelBytes) {
    const { extractZipEntries } = await import('../env.mjs')
    bytes = extractZipEntries(wheelBytes)[path]
  }
  if (!bytes || !WebAssembly.validate(bytes)) fail('ENOEXEC')
  const sha256 = bytesToHex(sha256Sync(bytes))
  if (expectedSha256 !== undefined && expectedSha256 !== sha256) fail('EFAULT')
  const { hash } = await putBlobDag(cas, bytes, 'public')
  return { path, ref: casRef(hash), sha256 }
}

export async function loadCpythonExtension(cas, linker, { path, ref, sha256 }, flags = RTLD_NOW) {
  const bytes = await readBlobDag(cas, parseCasRef(ref), 'any', { canonical: true, maxBytes: 64 * 1024 * 1024 })
  if (!bytes || casRef(computeBlobDagHash(bytes)) !== ref || bytesToHex(sha256Sync(bytes)) !== sha256) fail('EFAULT')
  const name = path.split('/').pop().split('.')[0]
  const handle = linker.dlopen(ref, flags, bytes)
  if (!handle) fail('ENOEXEC')
  try {
    const init = linker.dlsym(handle, 'PyInit_' + name)
    if (typeof init !== 'function') fail('ENOEXEC')
    const module = init()
    if (!module) fail('ENOEXEC')
    return { handle, module }
  } catch (error) {
    linker.dlclose(handle)
    throw error
  }
}
