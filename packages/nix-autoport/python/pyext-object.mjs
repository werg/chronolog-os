// SPDX-License-Identifier: MIT
// Symbol edits on wasm32 relocatable objects (the `linking` custom section, version 2), which
// llvm-objcopy refuses for wasm. A Python extension module is linked as one relocatable object;
// `localize` then makes every function and data symbol it defines local except its `PyInit_*`
// entry, so many modules link into one interpreter the way separate shared objects would load:
// each keeps its own copy of the static libraries and helpers it was built with. `rename` gives an
// init function a name unique to the module's full dotted name.
//
// Zero npm dependencies: Nix runs it with plain Node 24.
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

const SYMTAB = 8
const COMDAT_INFO = 7
const KIND = Object.freeze({ function: 0, data: 1, global: 2, section: 3, tag: 4, table: 5 })
const KIND_NAME = Object.fromEntries(Object.entries(KIND).map(([k, v]) => [v, k]))
export const FLAGS = Object.freeze({ weak: 0x1, local: 0x2, hidden: 0x4, undefined: 0x10, exported: 0x20,
  explicitName: 0x40, noStrip: 0x80, tls: 0x100, absolute: 0x200 })
const BINDING = FLAGS.weak | FLAGS.local

function readLeb(bytes, pos) {
  let value = 0, shift = 0, b
  do {
    if (pos >= bytes.length) throw new Error('PYEXT_OBJECT_TRUNCATED')
    b = bytes[pos++]
    value += (b & 0x7f) * 2 ** shift
    shift += 7
  } while (b & 0x80)
  return [value, pos]
}

function leb(value) {
  const out = []
  do {
    let b = value % 128
    value = Math.floor(value / 128)
    if (value) b |= 0x80
    out.push(b)
  } while (value)
  return out
}

const utf8 = new TextEncoder()
const text = new TextDecoder('utf-8', { fatal: true })
const nameBytes = name => { const b = utf8.encode(name); return [...leb(b.length), ...b] }

/** The module's sections as `{ id, start, end, payloadStart, name? }` (custom sections get a name). */
export function sections(bytes) {
  if (bytes.length < 8 || bytes[0] !== 0 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d || bytes[4] !== 1) {
    throw new Error('PYEXT_OBJECT_NOT_WASM')
  }
  const out = []
  for (let pos = 8; pos < bytes.length;) {
    const start = pos
    const id = bytes[pos++]
    let size
    ;[size, pos] = readLeb(bytes, pos)
    const end = pos + size
    if (end > bytes.length) throw new Error('PYEXT_OBJECT_TRUNCATED')
    const s = { id, start, end, payloadStart: pos }
    if (id === 0) {
      const [len, p] = readLeb(bytes, pos)
      s.name = text.decode(bytes.subarray(p, p + len))
      s.contentStart = p + len
    }
    out.push(s)
    pos = end
  }
  return out
}

/** Parse the `linking` section: version and subsections, with the symbol table decoded. */
export function readLinking(bytes) {
  const section = sections(bytes).find(s => s.id === 0 && s.name === 'linking')
  if (!section) throw new Error('PYEXT_OBJECT_NOT_RELOCATABLE')
  let [version, pos] = readLeb(bytes, section.contentStart)
  if (version !== 2) throw new Error(`PYEXT_LINKING_VERSION:${version}`)
  const subsections = []
  while (pos < section.end) {
    const type = bytes[pos++]
    let size
    ;[size, pos] = readLeb(bytes, pos)
    const payload = bytes.subarray(pos, pos + size)
    subsections.push(type === SYMTAB ? { type, symbols: readSymbols(payload) } : { type, payload })
    pos += size
  }
  return { section, version, subsections }
}

function readSymbols(payload) {
  let [count, pos] = readLeb(payload, 0)
  const symbols = []
  for (let i = 0; i < count; i++) {
    const kind = payload[pos++]
    let flags
    ;[flags, pos] = readLeb(payload, pos)
    const sym = { kind: KIND_NAME[kind], flags }
    if (sym.kind === undefined) throw new Error(`PYEXT_SYMBOL_KIND:${kind}`)
    const undef = (flags & FLAGS.undefined) !== 0
    if (kind === KIND.data) {
      let len
      ;[len, pos] = readLeb(payload, pos)
      sym.name = text.decode(payload.subarray(pos, pos + len))
      pos += len
      if (!undef) {
        ;[sym.segment, pos] = readLeb(payload, pos)
        ;[sym.offset, pos] = readLeb(payload, pos)
        ;[sym.size, pos] = readLeb(payload, pos)
      }
    } else if (kind === KIND.section) {
      ;[sym.index, pos] = readLeb(payload, pos)
    } else {
      ;[sym.index, pos] = readLeb(payload, pos)
      if (!undef || (flags & FLAGS.explicitName)) {
        let len
        ;[len, pos] = readLeb(payload, pos)
        sym.name = text.decode(payload.subarray(pos, pos + len))
        pos += len
      }
    }
    symbols.push(sym)
  }
  if (pos !== payload.length) throw new Error('PYEXT_SYMTAB_TRAILING')
  return symbols
}

function writeSymbols(symbols) {
  const out = [...leb(symbols.length)]
  for (const sym of symbols) {
    const kind = KIND[sym.kind]
    out.push(kind, ...leb(sym.flags))
    const undef = (sym.flags & FLAGS.undefined) !== 0
    if (kind === KIND.data) {
      out.push(...nameBytes(sym.name))
      if (!undef) out.push(...leb(sym.segment), ...leb(sym.offset), ...leb(sym.size))
    } else if (kind === KIND.section) {
      out.push(...leb(sym.index))
    } else {
      out.push(...leb(sym.index))
      if (!undef || (sym.flags & FLAGS.explicitName)) out.push(...nameBytes(sym.name))
    }
  }
  return out
}

/** The symbol table as `{ kind, flags, name?, ... }`. */
export function symbols(bytes) {
  return readLinking(bytes).subsections.find(s => s.type === SYMTAB)?.symbols ?? []
}

/** Defined symbols that other objects can see (not local), as `{ kind, name, weak }`. */
export function definedGlobals(bytes) {
  return symbols(bytes)
    .filter(s => !(s.flags & FLAGS.undefined) && !(s.flags & FLAGS.local) && s.name !== undefined)
    .map(s => ({ kind: s.kind, name: s.name, weak: (s.flags & FLAGS.weak) !== 0 }))
}

/**
 * `wasm-eh-v1` if the object throws or catches (C++ exceptions or setjmp/longjmp over exnref): it
 * names the `__cpp_exception` or `__c_longjmp` tag. Otherwise null.
 */
export function exceptionProfile(bytes) {
  return symbols(bytes).some(s => s.kind === 'tag') ? 'wasm-eh-v1' : null
}

/**
 * Rewrite the symbol table. `localize(sym)` decides which defined function and data symbols become
 * local; globals, tags (`__cpp_exception`, `__c_longjmp` must stay shared with libc++abi and
 * libsetjmp), tables and exported symbols are never touched. `rename` maps defined symbol names to
 * new ones. COMDAT groups are dropped once anything is localized: the module's copy of an inline
 * function is private to it, and the final link must not discard it for another module's copy.
 */
export function rewriteObject(bytes, /** @type {{ localize?: (sym: any) => boolean, rename?: Map<string, string> }} */ { localize = () => false, rename = new Map() } = {}) {
  const { section, version, subsections } = readLinking(bytes)
  const symtab = subsections.find(s => s.type === SYMTAB)
  if (!symtab?.symbols) throw new Error('PYEXT_NO_SYMTAB')
  const renamed = new Set()
  let localized = 0
  for (const sym of symtab.symbols) {
    if (sym.flags & FLAGS.undefined) continue
    if (sym.name !== undefined && rename.has(sym.name)) {
      if (sym.kind !== 'function') throw new Error(`PYEXT_RENAME_KIND:${sym.name}`)
      renamed.add(sym.name)
      sym.name = rename.get(sym.name)
    }
    const eligible = (sym.kind === 'function' || sym.kind === 'data') && !(sym.flags & FLAGS.local) &&
      !(sym.flags & FLAGS.exported) && sym.name !== undefined
    if (eligible && localize(sym)) {
      sym.flags = (sym.flags & ~BINDING) | FLAGS.local
      localized++
    }
  }
  for (const name of rename.keys()) if (!renamed.has(name)) throw new Error(`PYEXT_RENAME_MISSING:${name}`)
  const content = [...leb(version)]
  for (const sub of subsections) {
    if (sub.type === COMDAT_INFO && localized) continue
    const payload = sub.type === SYMTAB ? writeSymbols(sub.symbols) : [...sub.payload]
    content.push(sub.type, ...leb(payload.length), ...payload)
  }
  const body = [...nameBytes('linking'), ...content]
  const head = [0, ...leb(body.length)]
  const out = new Uint8Array(section.start + head.length + body.length + (bytes.length - section.end))
  out.set(bytes.subarray(0, section.start), 0)
  out.set(head, section.start)
  out.set(body, section.start + head.length)
  out.set(bytes.subarray(section.end), section.start + head.length + body.length)
  return { bytes: out, localized }
}

/** Keep only `PyInit_*` global; everything else the module defines becomes local. */
export function localizeExtension(bytes) {
  const result = rewriteObject(bytes, { localize: sym => !(sym.kind === 'function' && sym.name.startsWith('PyInit_')) })
  const inits = definedGlobals(result.bytes).filter(s => s.kind === 'function' && s.name.startsWith('PyInit_'))
  return { ...result, inits: inits.map(s => s.name) }
}

/**
 * The C name of a module's init function in the interpreter: `PyInit_` and the dotted name with
 * `_` written as `_5f` and every other byte outside [A-Za-z0-9] as `_` and two hex digits, so
 * distinct module names never share a symbol.
 */
export function initSymbol(fullname) {
  return 'PyInit_' + [...utf8.encode(fullname)].map(b =>
    /[A-Za-z0-9]/u.test(String.fromCharCode(b)) ? String.fromCharCode(b) : '_' + b.toString(16).padStart(2, '0')).join('')
}

if (import.meta.main) {
  const { positionals } = parseArgs({ allowPositionals: true })
  const [cmd, input, output, ...rest] = positionals
  const bytes = new Uint8Array(readFileSync(input))
  if (cmd === 'localize') {
    const { bytes: out, inits } = localizeExtension(bytes)
    writeFileSync(output, out)
    process.stdout.write(JSON.stringify({ inits }) + '\n')
  } else if (cmd === 'rename') {
    const [from, to] = rest
    writeFileSync(output, rewriteObject(bytes, { rename: new Map([[from, to]]) }).bytes)
  } else if (cmd === 'globals') {
    process.stdout.write(JSON.stringify(definedGlobals(bytes)) + '\n')
  } else {
    throw new Error('usage: pyext-object.mjs localize|rename|globals <in.o> [<out.o> [from to]]')
  }
}
