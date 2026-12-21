// SPDX-License-Identifier: MIT
// Wheels for our CPython on wasm32-wasip1: their extension modules are side modules (dylink.0) that
// the interpreter's dlopen loads. `audit` checks a built wheel and writes what it needs next to it;
// `check` compares those needs with what a dynamic interpreter exports (image.mjs --dynamic).
//
//   node wheel.mjs audit --wheel dist/x.whl --out $out --work $TMPDIR [--tag cp313-cp313-wasi_0_0_0_wasm32] [--global]
//   node wheel.mjs check --exports <python3.exports> <wheel.json> ...
//
// A `--global` wheel is a library loaded with RTLD_GLOBAL before the modules that use it (such as
// scipy-openblas32): its wheel.json lists what its modules export (`provides`), and `check` counts
// those names as available to the other wheels it is given.
//
// A side module may import only from `env` (functions, the memory, the table, the stack pointer,
// memory and table bases, exception tags) and `GOT.mem`/`GOT.func`; anything else, a WASI import
// in particular, would bypass the interpreter's libc. Each module exports its `PyInit_<leaf>` and
// `__wasm_call_ctors`, which the host runs after relocating it, and defines no exception tags of
// its own: it throws and catches with the interpreter's (Chronolog docs/WASI_DYNAMIC_LINKING.md).
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { parseArgs } from 'node:util'
import { extensionModule, walk } from './collect.mjs'
import { DL_IMPORTS, hasTagSection } from './image.mjs'

export const WHEEL_FORMAT = 'chronolog-wheel/v1'
const IMPORT_MODULES = new Set(['env', 'GOT.mem', 'GOT.func'])
// Provided by the loader for each side module, not looked up in the interpreter's exports: the
// shared memory, table and stack pointer, the module's bases, and the host's dl calls, which the
// host binds in a side module directly (an extension that loads libraries itself, like matplotlib's
// _tkagg).
const LOADER_PROVIDED = new Set(['memory', '__indirect_function_table', '__stack_pointer', '__memory_base', '__table_base', ...DL_IMPORTS])
// The host's own names, which no module may import.
const HOST_NAME = /^(?:__chronolog_|__asyncify_|asyncify_)/u

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/** The dylink.0 memory and table needs of a side module, or null when it is not one. */
export function dylinkInfo(module) {
  const [section] = WebAssembly.Module.customSections(module, 'dylink.0')
  if (section === undefined) return null
  const b = new Uint8Array(section)
  let p = 0
  const leb = () => { let r = 0, s = 0, x; do { x = b[p++]; r += (x & 0x7f) * 2 ** s; s += 7 } while (x & 0x80); return r }
  const str = () => { const n = leb(); const v = new TextDecoder().decode(b.subarray(p, p + n)); p += n; return v }
  const info = { memSize: 0, memAlign: 0, tableSize: 0, tableAlign: 0, needed: [] }
  while (p < b.length) {
    const type = leb(), size = leb(), end = p + size
    if (type === 1) Object.assign(info, { memSize: leb(), memAlign: leb(), tableSize: leb(), tableAlign: leb() })
    else if (type === 2) for (let n = leb(); n > 0; n--) info.needed.push(str())
    p = end
  }
  return info
}

/**
 * The function types of a module's `env` function imports and of its function exports, by name, as
 * `(i32,i32)->(i32)`; and the functions wasm-ld made because two of the module's files declared a
 * function with different types (`signature_mismatch:<name>`, which traps when called).
 */
export function functionSignatures(bytes) {
  let p = 8
  const leb = () => { let r = 0, s = 0, x; do { x = bytes[p++]; r += (x & 0x7f) * 2 ** s; s += 7 } while (x & 0x80); return r }
  const str = () => { const n = leb(); const v = new TextDecoder().decode(bytes.subarray(p, p + n)); p += n; return v }
  const VALTYPES = { 0x7f: 'i32', 0x7e: 'i64', 0x7d: 'f32', 0x7c: 'f64', 0x7b: 'v128', 0x70: 'funcref', 0x6f: 'externref', 0x69: 'exnref' }
  const valtype = () => {
    const b = bytes[p++]
    if (b === 0x63 || b === 0x64) return `ref${b === 0x63 ? ' null' : ''} ${leb()}`
    return VALTYPES[b] ?? `0x${b.toString(16)}`
  }
  const types = [], functions = [], imports = {}, exports = {}, mismatches = []
  while (p < bytes.length) {
    const id = bytes[p++], size = leb(), end = p + size
    if (id === 1) {
      for (let n = leb(); n > 0; n--) {
        if (bytes[p++] !== 0x60) { types.length = 0; break }
        const params = Array.from({ length: leb() }, valtype)
        const results = Array.from({ length: leb() }, valtype)
        types.push(`(${params.join(',')})->(${results.join(',')})`)
      }
    } else if (id === 2) {
      for (let n = leb(); n > 0; n--) {
        const module = str(), name = str(), kind = bytes[p++]
        if (kind === 0) {
          const type = types[leb()]
          functions.push(type)
          if (module === 'env') imports[name] = type
        } else if (kind === 1) { p++; const flags = leb(); leb(); if (flags & 1) leb() }
        else if (kind === 2) { const flags = leb(); leb(); if (flags & 1) leb() }
        else if (kind === 3) p += 2
        else if (kind === 4) { p++; leb() }
      }
    } else if (id === 3) {
      for (let n = leb(); n > 0; n--) functions.push(types[leb()])
    } else if (id === 7) {
      for (let n = leb(); n > 0; n--) {
        const name = str(), kind = bytes[p++], index = leb()
        if (kind === 0) exports[name] = functions[index]
      }
    } else if (id === 0 && str() === 'name') {
      while (p < end) {
        const sub = bytes[p++], subEnd = leb() + p
        if (sub === 1) {
          for (let n = leb(); n > 0; n--) {
            leb()
            const fn = str()
            if (fn.startsWith('signature_mismatch:')) mismatches.push(fn.slice('signature_mismatch:'.length))
          }
        }
        p = subEnd
      }
    }
    p = end
  }
  return { imports, exports, mismatches: [...new Set(mismatches)].sort() }
}

/** What one side module needs and provides; throws on anything a side module may not do. */
export function sideModuleInfo(bytes, { name = 'module', init = null } = {}) {
  const module = new WebAssembly.Module(bytes)
  const dylink = dylinkInfo(module)
  if (dylink === null) throw new Error(`WHEEL_NOT_SIDE_MODULE:${name}`)
  if (dylink.needed.length) throw new Error(`WHEEL_NEEDED_LIBRARY:${name}:${dylink.needed.join(',')}`)
  if (hasTagSection(bytes)) throw new Error(`WHEEL_OWN_TAGS:${name}`)
  const exports = WebAssembly.Module.exports(module).map(e => e.name)
  const own = new Set(exports)
  const signatures = functionSignatures(bytes)
  // A call through such a function traps: the files of one module disagree about a function's type.
  if (signatures.mismatches.length) throw new Error(`WHEEL_SIGNATURE_MISMATCH:${name}:${signatures.mismatches.join(',')}`)
  const needs = new Set()
  let exceptions = null
  for (const imp of WebAssembly.Module.imports(module)) {
    if (!IMPORT_MODULES.has(imp.module)) throw new Error(`WHEEL_FOREIGN_IMPORT:${name}:${imp.module}.${imp.name}`)
    if (HOST_NAME.test(imp.name)) throw new Error(`WHEEL_HOST_NAME:${name}:${imp.module}.${imp.name}`)
    // The dl calls are bound only as direct calls; no module exports one to take the address of.
    if (imp.module === 'GOT.func' && DL_IMPORTS.includes(imp.name)) throw new Error(`WHEEL_DL_ADDRESS:${name}:${imp.name}`)
    if (/** @type {string} */ (imp.kind) === 'tag') exceptions = 'wasm-eh-v1' // exception-handling tags: not in the DOM lib's ImportExportKind
    if (imp.module === 'env' && LOADER_PROVIDED.has(imp.name)) continue
    // A GOT entry for a symbol the module defines itself (a vtable, typeinfo, a function whose
    // address it takes) resolves to the module's own export when nothing loaded earlier exports it.
    // An `env` function import does not: it must come from a module instantiated earlier.
    if (imp.module !== 'env' && own.has(imp.name)) continue
    needs.add(imp.name)
  }
  const provides = exports.filter(n => !n.startsWith('__wasm_') && !n.startsWith('PyInit_')).sort()
  if (!exports.includes('__wasm_call_ctors')) throw new Error(`WHEEL_NO_CTORS:${name}`)
  if (init !== null && !exports.includes(init)) throw new Error(`WHEEL_NO_INIT:${name}:${init}`)
  // The types of the functions it imports and exports by name, which `check` compares across wheels.
  const sorted = entries => Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a < b ? -1 : 1))
  const needTypes = sorted(Object.fromEntries([...needs].filter(n => signatures.imports[n] !== undefined).map(n => [n, signatures.imports[n]])))
  const provideTypes = sorted(Object.fromEntries(provides.filter(n => signatures.exports[n] !== undefined).map(n => [n, signatures.exports[n]])))
  return { bytes: bytes.length, sha256: sha256(bytes), memSize: dylink.memSize, tableSize: dylink.tableSize,
    exceptions, needs: [...needs].sort(), needTypes, provides, provideTypes }
}

/** The name, version and tag of a wheel file name (PEP 427). */
export function wheelName(file) {
  const m = /^([^-]+)-([^-]+)(?:-\d[^-]*)?-([^-]+)-([^-]+)-([^-]+)\.whl$/.exec(basename(file))
  if (!m) throw new Error(`WHEEL_NAME:${file}`)
  return { name: m[1], version: m[2], tag: `${m[3]}-${m[4]}-${m[5]}` }
}

/** Audit a built wheel: copy it to `out` with wheel.json describing its side modules. */
export function auditWheel(wheel, out, work, { tag = null, global = false } = {}) {
  const id = wheelName(wheel)
  if (tag !== null && id.tag !== tag) throw new Error(`WHEEL_TAG:${basename(wheel)}:expected ${tag}`)
  const root = join(work, 'wheel')
  execFileSync('python3', ['-I', '-m', 'zipfile', '-e', wheel, root], { stdio: 'inherit' })
  const modules = []
  for (const f of walk(root)) {
    if (f.dir || !f.rel.endsWith('.so')) continue
    // .data/platlib and .data/purelib install into site-packages itself.
    const module = extensionModule(f.rel.replace(/^[^/]+\.data\/(?:platlib|purelib)\//u, ''))
    if (module === null) throw new Error(`WHEEL_EXTENSION_NAME:${f.rel}`)
    const info = sideModuleInfo(readFileSync(join(root, f.rel)), { name: f.rel, init: `PyInit_${module.split('.').at(-1)}` })
    const { provides, provideTypes, ...rest } = info
    modules.push({ path: f.rel, module, ...rest, ...(global ? { provides, provideTypes } : {}) })
  }
  modules.sort((a, b) => a.path < b.path ? -1 : 1)
  const bytes = readFileSync(wheel)
  mkdirSync(out, { recursive: true })
  copyFileSync(wheel, join(out, basename(wheel)))
  const manifest = {
    format: WHEEL_FORMAT, file: basename(wheel), ...id, sha256: sha256(bytes), bytes: bytes.length,
    exceptions: modules.some(m => m.exceptions) ? 'wasm-eh-v1' : null,
    needs: [...new Set(modules.flatMap(m => m.needs))].sort(),
    ...(global ? { global: true, provides: [...new Set(modules.flatMap(m => m.provides))].sort(),
      provideTypes: Object.assign({}, ...modules.map(m => m.provideTypes)) } : {}),
    modules,
  }
  writeFileSync(join(out, 'wheel.json'), JSON.stringify(manifest, null, 1) + '\n')
  return manifest
}

/** Names a wheel needs that the interpreter does not export. */
export function missingExports(manifest, exports) {
  const have = exports instanceof Set ? exports : new Set(exports)
  return manifest.needs.filter(n => !have.has(n))
}

/**
 * For each wheel, the names neither the interpreter nor a global wheel provides: `{file: [names]}`
 * for the wheels with any. A global wheel's own needs are checked against the interpreter alone.
 */
export function unresolved(manifests, exports) {
  const interpreter = exports instanceof Set ? exports : new Set(exports)
  const all = new Set([...interpreter, ...manifests.filter(m => m.global).flatMap(m => m.provides)])
  const out = {}
  for (const m of manifests) {
    const missing = missingExports(m, m.global ? interpreter : all)
    if (missing.length) out[m.file] = missing
  }
  return out
}

/**
 * Each function a wheel's module imports with another type than the global wheel that provides it
 * exports it with: `{file: ["<module>: <name> (<imported type>), <global file> has (<its type>)"]}`.
 * The loader refuses such a module (`symbol of another type`).
 */
export function mistyped(manifests) {
  const providers = new Map()
  for (const g of manifests.filter(m => m.global)) {
    for (const [name, type] of Object.entries(g.provideTypes ?? {})) if (!providers.has(name)) providers.set(name, { file: g.file, type })
  }
  const out = {}
  for (const m of manifests) {
    if (m.global) continue
    const found = []
    for (const mod of m.modules) {
      for (const [name, type] of Object.entries(mod.needTypes ?? {})) {
        const provider = providers.get(name)
        if (provider !== undefined && provider.type !== type) found.push(`${mod.path}: ${name} ${type}, ${provider.file} has ${provider.type}`)
      }
    }
    if (found.length) out[m.file] = found
  }
  return out
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2)
  if (command === 'audit') {
    const { values } = parseArgs({ args: rest, options: { wheel: { type: 'string' }, out: { type: 'string' },
      work: { type: 'string' }, tag: { type: 'string' }, global: { type: 'boolean', default: false } } })
    const m = auditWheel(values.wheel, values.out, values.work, { tag: values.tag ?? null, global: values.global })
    process.stdout.write(`${m.file}: ${m.modules.length} side modules, ${m.bytes} bytes, ${m.needs.length} imports\n`)
  } else if (command === 'check') {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { exports: { type: 'string' } } })
    const exports = new Set(readFileSync(values.exports, 'utf8').split('\n').filter(Boolean))
    const problems = unresolved(positionals.map(file => JSON.parse(readFileSync(file, 'utf8'))), exports)
    for (const [file, missing] of Object.entries(problems))
      process.stderr.write(`${file}: neither the interpreter nor a global wheel exports ${missing.join(' ')}\n`)
    const types = mistyped(positionals.map(file => JSON.parse(readFileSync(file, 'utf8'))))
    for (const [file, found] of Object.entries(types)) for (const line of found) process.stderr.write(`${file}: ${line}\n`)
    if (Object.keys(problems).length || Object.keys(types).length) process.exit(1)
  } else {
    process.stderr.write('usage: wheel.mjs audit|check ...\n')
    process.exit(2)
  }
}
