// SPDX-License-Identifier: MIT
// Reactor snapshots contain guest state only. Callers must supply deterministic,
// synchronous imports; initialization must not depend on host state surviving it.
import { createHash } from 'node:crypto'
import {
  casRef, computeBlobDagHash, computeCasHash, instrumentWasmModule, parseCasRef,
  putBlobDag, readBlobDag, WASM_FUEL_GLOBAL_EXPORT,
} from '@chronolog/peer-session/kernel'

const FORMAT = 'chronolog-wizer-snapshot/v1'
const PAGE_SIZE = 4096
const WASM_PAGE = 65536
const GROUP_PAGES = 256
const OPS_PER_FUEL = 10_000n
const ZERO = Buffer.alloc(PAGE_SIZE)
const cache = new Map()
const provenance = new WeakMap()
const json = value => Buffer.from(JSON.stringify(value))

// Exported mutable numeric globals (the C stack pointer among them), as exact values.
function saveGlobals(exports) {
  const saved = []
  for (const [name, g] of Object.entries(exports)) {
    if (!(g instanceof WebAssembly.Global)) continue
    try { g.value = g.value } catch { continue }
    if (typeof g.value === 'bigint') saved.push([name, g.value.toString()])
    else if (typeof g.value === 'number' && Number.isFinite(g.value)) saved.push([name, Object.is(g.value, -0) ? '-0' : g.value])
    else throw Object.assign(new Error('ENOTSUP'), { code: 'ENOTSUP' })
  }
  return saved
}
function restoreGlobals(exports, saved) {
  for (const [name, value] of saved) {
    const g = exports[name]
    g.value = typeof g.value === 'bigint' ? BigInt(value) : Number(value)
  }
}
const copyWasm = bytes => Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

function u32(n) {
  const out = []
  while (n >= 128) { out.push(128 | (n & 127)); n >>>= 7 }
  return Buffer.from([...out, n])
}

// The engine validates all sections first. Only append missing exports; no
// function, global or table indices change. Imports must be functions (enforced
// by the Chronolog instrumenter), so all globals and tables are defined here.
function exposeState(bytes) {
  if (!WebAssembly.validate(bytes)) throw new Error('WIZER_INVALID_WASM')
  let pos = 8, globals = 0, tables = 0, section, end, entries, count
  const names = [null, [], null, []]
  function readU32() {
    let n = 0, shift = 0
    for (;;) {
      const b = bytes[pos++]
      n |= (b & 127) << shift
      if (!(b & 128)) return n >>> 0
      shift += 7
    }
  }
  while (pos < bytes.length) {
    const at = pos, id = bytes[pos++], size = readU32(), next = pos + size
    if (id === 4) tables = readU32()
    if (id === 6) globals = readU32()
    // data.drop changes passive segment state, which linear memory cannot encode.
    if (id === 12) throw new Error('WIZER_UNSUPPORTED_DATA_COUNT')
    if (id === 7) {
      section = at; end = next; count = readU32(); entries = pos
      for (let i = 0; i < count; i++) {
        const len = readU32(), name = bytes.toString('utf8', pos, pos + len)
        pos += len
        const kind = bytes[pos++], index = readU32()
        if (names[kind]) names[kind][index] ??= name
      }
    }
    pos = next
  }
  if (!section) throw new Error('WIZER_MISSING_EXPORTS')
  const extra = []
  for (const [kind, length] of [[1, tables], [3, globals]]) {
    for (let i = 0; i < length; i++) {
      if (names[kind][i] !== undefined) continue
      const name = names[kind][i] = `__wizer_${kind}_${i}`
      extra.push(Buffer.concat([u32(name.length), Buffer.from(name), Buffer.from([kind]), u32(i)]))
    }
  }
  if (extra.length) {
    const body = Buffer.concat([u32(count + extra.length), bytes.subarray(entries, end), ...extra])
    bytes = Buffer.concat([bytes.subarray(0, section + 1), u32(body.length), body, bytes.subarray(end)])
  }
  return { bytes, globals: names[3], tables: names[1] }
}

/** Only modules produced here have verifiable provenance. A Module supplied by
 * another compiler cannot be converted back to its original bytes in JS. */
export function compileWarmWasiModule(wasmBytes) {
  return compile(copyWasm(wasmBytes))
}

function compile(bytes) {
  const wasmHash = sha256(bytes)
  if (cache.has(wasmHash)) return cache.get(wasmHash)
  const state = exposeState(bytes)
  // Reject implicit start, shared/imported memory, and unsupported instructions.
  const metered = instrumentWasmModule(state.bytes, {
    allowWasiImports: true, allowProcImports: true, memoryMaxBytes: 2 ** 32,
  })
  const module = new WebAssembly.Module(metered.bytes)
  provenance.set(module, { wasmHash, wasmRoot: computeBlobDagHash(bytes), globals: state.globals, tables: state.tables })
  if (cache.size >= 8) cache.delete(cache.keys().next().value)
  cache.set(wasmHash, module)
  return module
}

function instantiate(module, imports) {
  const wasi = imports.wasi_snapshot_preview1
  if (wasi?.proc_exit) return new WebAssembly.Instance(module, imports)
  return new WebAssembly.Instance(module, { ...imports, wasi_snapshot_preview1: {
    ...wasi, proc_exit(code) { throw new Error(`WIZER_PROC_EXIT:${code}`) },
  } })
}

function guestGlobals(module, exports) {
  return saveGlobals(Object.fromEntries(provenance.get(module).globals.map(name => [name, exports[name]])))
}

function memoryOf(exports, name) {
  if (typeof name !== 'string' || !(exports[name] instanceof WebAssembly.Memory)) throw new Error('WIZER_MEMORY_EXPORT')
  return exports[name]
}

// Ordered page hashes live in the payload, not the CAS links (sorted and
// deduplicated by CAS). Two levels keep even a 4 GiB memory below node limits.
async function commitMemory(cas, memory, previous = null) {
  const bytes = Buffer.from(memory.buffer)
  const pageCount = bytes.length / PAGE_SIZE
  const groups = [], changedPages = []
  for (let start = 0; start < pageCount; start += GROUP_PAGES) {
    const pages = []
    for (let i = start; i < Math.min(start + GROUP_PAGES, pageCount); i++) {
      const page = bytes.subarray(i * PAGE_SIZE, (i + 1) * PAGE_SIZE)
      const hash = page.equals(ZERO) ? null : previous ? computeCasHash(page) : await cas.put(page, [], 'private')
      if (previous && hash !== previous[i]) {
        if (hash) await cas.put(page, [], 'private')
        changedPages.push(i)
      }
      pages.push(hash)
    }
    groups.push(await cas.put(json(pages), pages.filter(Boolean), 'private'))
  }
  const memoryRoot = await cas.put(json({ pageCount, groups }), groups, 'private')
  return { memoryRoot, pageCount, changedPages }
}

async function readIndex(cas, hash, links) {
  if (!isHash(hash)) throw new Error('WIZER_INVALID_DIGEST')
  const node = await cas.get(hash)
  if (!node) throw new Error('WIZER_MISSING_NODE')
  const value = JSON.parse(Buffer.from(node.bytes).toString())
  const expected = links(value)
  if (!Array.isArray(expected) || !expected.every(isHash) || computeCasHash(node.bytes, expected) !== hash ||
      computeCasHash(node.bytes, node.links) !== hash) throw new Error('WIZER_INDEX_DIGEST')
  return value
}

async function restoreMemory(cas, memory, root, pageCount) {
  const index = await readIndex(cas, root, value => value.groups)
  const size = pageCount * PAGE_SIZE
  if (!Number.isInteger(pageCount) || size > 2 ** 32 || size < memory.buffer.byteLength || size % WASM_PAGE ||
      index.pageCount !== pageCount || index.groups.length !== Math.ceil(pageCount / GROUP_PAGES)) throw new Error('WIZER_MEMORY_SIZE')
  const initialSize = memory.buffer.byteLength
  if (size > initialSize) memory.grow((size - initialSize) / WASM_PAGE)
  const bytes = Buffer.from(memory.buffer), previous = []
  for (const group of index.groups) {
    const pages = await readIndex(cas, group, values => values.filter(v => v !== null))
    if (pages.length !== Math.min(GROUP_PAGES, pageCount - previous.length)) throw new Error('WIZER_PAGE_COUNT')
    for (const hash of pages) {
      const offset = previous.length * PAGE_SIZE
      if (hash === null) {
        // Clear data segments overwritten by init without faulting in untouched zero pages.
        if (offset < initialSize && !bytes.subarray(offset, offset + PAGE_SIZE).equals(ZERO)) bytes.fill(0, offset, offset + PAGE_SIZE)
      } else {
        const page = await cas.get(hash)
        if (page?.bytes.length !== PAGE_SIZE || page.links.length || computeCasHash(page.bytes) !== hash) {
          throw new Error('WIZER_PAGE_DIGEST')
        }
        bytes.set(page.bytes, offset)
      }
      previous.push(hash)
    }
  }
  return previous
}

/** maxFuel is in Chronolog fuel units (10,000 instrumented Wasm ops each). */
export async function captureWarmWasiSnapshot(cas, {
  wasmBytes, initExport = '_initialize', memoryExport = 'memory', imports = {}, maxFuel = 500_000,
}) {
  if (!Number.isSafeInteger(maxFuel) || maxFuel <= 0 || BigInt(maxFuel) * OPS_PER_FUEL >= 2n ** 63n) throw new Error('WIZER_INVALID_FUEL')
  const bytes = copyWasm(wasmBytes)
  const module = compile(bytes)
  const { wasmHash, wasmRoot, tables } = provenance.get(module)
  const { exports } = instantiate(module, imports)
  const memory = memoryOf(exports, memoryExport)
  if (typeof initExport !== 'string' || typeof exports[initExport] !== 'function') throw new Error('WIZER_INIT_EXPORT')
  const initialTables = tables.map(name => Array.from({ length: exports[name].length }, (_, i) => exports[name].get(i)))
  const fuel = exports[WASM_FUEL_GLOBAL_EXPORT]
  fuel.value = BigInt(maxFuel) * OPS_PER_FUEL
  try { exports[initExport]() } catch (error) {
    if (fuel.value < 0n) throw new Error('WIZER_FUEL_EXHAUSTED', { cause: error })
    throw error
  }
  for (const [i, name] of tables.entries()) {
    const table = exports[name], before = initialTables[i]
    if (table.length !== before.length || before.some((v, j) => table.get(j) !== v)) throw new Error('WIZER_TABLE_CHANGED')
  }
  const globals = guestGlobals(module, exports)
  await putBlobDag(cas, bytes, 'private')
  const { memoryRoot, pageCount } = await commitMemory(cas, memory)
  const manifest = { format: FORMAT, wasmRoot, wasmHash, memoryExport, memoryRoot, pageCount, globals }
  const snapshotRef = casRef(await cas.put(json(manifest), [wasmRoot, memoryRoot], 'private'))
  return { snapshotRef, memoryRoot, pageCount, globals, wasmHash }
}

async function hydrate(cas, snapshotRef, { imports = {}, compiledModule } = {}) {
  const manifest = await readIndex(cas, parseCasRef(snapshotRef), m => [m.wasmRoot, m.memoryRoot])
  const { wasmRoot, wasmHash, memoryExport, memoryRoot, pageCount, globals } = manifest
  if (manifest.format !== FORMAT || !isHash(wasmHash) || !Array.isArray(globals)) throw new Error('WIZER_INVALID_MANIFEST')
  let module = compiledModule === undefined ? cache.get(wasmHash) : compiledModule
  if (module === undefined) {
    const bytes = await readBlobDag(cas, wasmRoot, 'any', { canonical: true, maxBytes: 2 ** 30 })
    if (!bytes || sha256(bytes) !== wasmHash) throw new Error('WIZER_WASM_HASH')
    module = compileWarmWasiModule(bytes)
  }
  const source = provenance.get(module)
  if (source?.wasmHash !== wasmHash || source.wasmRoot !== wasmRoot) throw new Error('WIZER_WASM_HASH')
  const instance = instantiate(module, imports)
  const memory = memoryOf(instance.exports, memoryExport)
  const previous = await restoreMemory(cas, memory, memoryRoot, pageCount)
  restoreGlobals(instance.exports, globals)
  if (JSON.stringify(guestGlobals(module, instance.exports)) !== JSON.stringify(globals)) throw new Error('WIZER_GLOBALS')
  instance.exports[WASM_FUEL_GLOBAL_EXPORT].value = 2n ** 63n - 1n
  return { instance, memory, previous }
}

/** Returns an isolated instance; initialization never runs on this path. */
export async function instantiateWarmWasiSnapshot(cas, snapshotRef, options) {
  return (await hydrate(cas, snapshotRef, options)).instance
}

/** changedPages lists zero-based 4 KiB indices, including newly grown pages. */
export async function runWarmWasiSnapshot(cas, snapshotRef, { entryExport = '_start', imports = {}, compiledModule } = {}) {
  const exit = new Error('WASI_PROC_EXIT')
  let exitCode = 0
  const wasi = { ...imports.wasi_snapshot_preview1, proc_exit(code) {
    exitCode = code >>> 0
    imports.wasi_snapshot_preview1?.proc_exit?.(code)
    throw exit
  } }
  const { instance, memory, previous } = await hydrate(cas, snapshotRef, {
    imports: { ...imports, wasi_snapshot_preview1: wasi }, compiledModule,
  })
  const entry = instance.exports[entryExport]
  if (typeof entry !== 'function') throw new Error('WIZER_ENTRY_EXPORT')
  try { exitCode = entry() ?? 0 } catch (error) { if (error !== exit) throw error }
  const { memoryRoot, changedPages } = await commitMemory(cas, memory, previous)
  return { exitCode, memoryRoot, changedPages }
}
