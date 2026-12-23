// SPDX-License-Identifier: MIT
// Runs inside the Nix build of `autoport.<target>.<attr>`: turns a nixpkgs output into the files a
// Chronolog package is made of, and records what it kept, changed and dropped in autoport.json.
//
//   bin/<name>      one file per distinct executable (wasm32-wasip1 module or static rv64 ELF)
//   share/...       data files the executables read (no man, info, doc, locale or completions)
//   autoport.json   chronolog-autoport-output/v1
//
// Zero npm dependencies: Nix runs it with plain Node 24.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

export const OUTPUT_FORMAT = 'chronolog-autoport-output/v1'
const DROPPED_SHARE = new Set(['man', 'info', 'doc', 'locale', 'applications', 'icons', 'pixmaps', 'bash-completion',
  'zsh', 'fish', 'pkgconfig', 'aclocal', 'licenses', 'gtk-doc', 'metainfo', 'appdata', 'mime', 'emacs', 'vim', 'nvim'])
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/** `wasm`, `elf` or `script` from the first bytes, else null. */
export function fileKind(bytes) {
  if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d) return 'wasm'
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return 'elf'
  if (bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21) return 'script'
  return null
}

function leb(bytes, pos) {
  let result = 0, shift = 0, b
  do { b = bytes[pos++]; result += (b & 0x7f) * 2 ** shift; shift += 7 } while (b & 0x80)
  return [result, pos]
}

/** The names of an import section's entries, `module.field`. */
function importNames(bytes, pos) {
  const names = []
  const text = () => { let n; [n, pos] = leb(bytes, pos); pos += n; return new TextDecoder().decode(bytes.subarray(pos - n, pos)) }
  const skip = () => { [, pos] = leb(bytes, pos) }
  const limits = () => { const flags = bytes[pos++]; skip(); if (flags & 1) skip() }
  let count
  ;[count, pos] = leb(bytes, pos)
  for (let i = 0; i < count; i++) {
    names.push(`${text()}.${text()}`)
    const kind = bytes[pos++]
    if (kind === 0) skip()
    else if (kind === 1) { pos++; limits() }
    else if (kind === 2) limits()
    else if (kind === 3) pos += 2
    else { pos++; skip() }
  }
  return names
}

/** Section ids, custom section names, the imports and, from the `name` section, the function names. */
export function wasmSections(bytes) {
  const sections = []
  /** @type {string[]} */
  let imports = []
  const functionNames = []
  let pos = 8
  while (pos < bytes.length) {
    const id = bytes[pos++]
    let size
    ;[size, pos] = leb(bytes, pos)
    const end = pos + size
    if (id === 0) {
      let [len, p] = leb(bytes, pos)
      const name = new TextDecoder().decode(bytes.subarray(p, p + len))
      sections.push({ id, name })
      if (name === 'name') {
        p += len
        while (p < end) {
          const sub = bytes[p++]
          let subSize
          ;[subSize, p] = leb(bytes, p)
          if (sub === 1) {
            let [count, q] = leb(bytes, p)
            for (let i = 0; i < count; i++) {
              let idx, n
              ;[idx, q] = leb(bytes, q)
              ;[n, q] = leb(bytes, q)
              functionNames.push(new TextDecoder().decode(bytes.subarray(q, q + n)))
              q += n
            }
          }
          p += subSize
        }
      }
    } else {
      sections.push({ id })
      if (id === 2) imports = importNames(bytes, pos)
    }
    pos = end
  }
  return { sections, imports, functionNames, usesExceptions: sections.some(s => s.id === 13) }
}

/** Static means no PT_INTERP and no DT_NEEDED. Returns `{ machine, static, reason? }`. */
export function elfInfo(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes[4] !== 2 || bytes[5] !== 1) return { machine: null, static: false, reason: 'not a 64-bit little-endian ELF' }
  const machine = dv.getUint16(18, true)
  const phoff = Number(dv.getBigUint64(32, true))
  const phentsize = dv.getUint16(54, true)
  const phnum = dv.getUint16(56, true)
  let dynamic = null
  for (let i = 0; i < phnum; i++) {
    const at = phoff + i * phentsize
    const type = dv.getUint32(at, true)
    if (type === 3) return { machine, static: false, reason: 'has a program interpreter (dynamically linked)' }
    if (type === 2) dynamic = { offset: Number(dv.getBigUint64(at + 8, true)), size: Number(dv.getBigUint64(at + 32, true)) }
  }
  if (dynamic) {
    for (let at = dynamic.offset; at + 16 <= dynamic.offset + dynamic.size; at += 16) {
      const tag = dv.getBigInt64(at, true)
      if (tag === 0n) break
      if (tag === 1n) return { machine, static: false, reason: 'needs shared libraries (DT_NEEDED)' }
    }
  }
  return { machine, static: true }
}

/**
 * Replace each `<own store path>/share/<dir>` the package carries with `<prefix>` padded by extra
 * slashes to the same length, so string literals keep their size. With `commands`, a program in a
 * store path's `bin/` (the shell m4 was configured with) becomes `/bin/<name>` the same way, which
 * libchronolog-posix finds among the installed commands; bash becomes `sh`, the shell the OS has.
 * Returns the new bytes, the rewrites, and store paths that remain referenced.
 */
export function rewriteStorePaths(bytes, /** @type {{ ownPaths?: any, carried?: any, prefix?: any, commands?: boolean }} */ { ownPaths, carried, prefix, commands = false }) {
  const out = Buffer.from(bytes)
  const text = out.toString('latin1')
  const rewritten = new Set()
  const unresolved = new Set()
  const re = /\/nix\/store\/[0-9a-df-np-sv-z]{32}-[A-Za-z0-9+._?=-]+/gu
  for (const match of text.matchAll(re)) {
    const path = match[0]
    const own = ownPaths.includes(path) ? path : null
    const command = commands && /^\/bin\/([A-Za-z0-9_.+-]+)\0/u.exec(text.slice(match.index + path.length, match.index + path.length + 256))?.[1]
    if (command) {
      const target = command === 'bash' ? '/bin/sh' : `/bin/${command}`
      out.write(target.padStart(path.length + 5 + command.length, '/'), match.index, 'latin1')
      rewritten.add(`${path}/bin/${command}`)
      continue
    }
    const dir = /^\/share\/([^/\0]+)/u.exec(text.slice(match.index + path.length, match.index + path.length + 256))?.[1]
    if (own && dir && carried.has(dir) && prefix.length <= own.length) {
      out.write(prefix + '/'.repeat(own.length - prefix.length), match.index, 'latin1')
      rewritten.add(`${own}/share/${dir}`)
    } else unresolved.add(path)
  }
  return { bytes: new Uint8Array(out), rewritten: [...rewritten].sort(), unresolved: [...unresolved].sort() }
}

/** Split bin/ into executables of the target's format and dropped entries (scripts and the rest). */
export function sortExecutables(binDir, target) {
  const entries = existsSync(binDir) ? readdirSync(binDir).sort() : []
  const want = target === 'wasi' ? 'wasm' : 'elf'
  const candidates = []
  /** @type {{ name: string, reason: string, interpreter?: string, detail?: string }[]} */
  const dropped = []
  for (const name of entries) {
    // What a Chronolog package can call a command; coreutils' `[` is not one, and shells have their own.
    if (!/^[A-Za-z0-9._+-]{1,64}$/u.test(name)) { dropped.push({ name, reason: 'not a command name' }); continue }
    const path = join(binDir, name)
    const real = realpathSync(path)
    if (!statSync(real).isFile()) { dropped.push({ name, reason: 'not a regular file' }); continue }
    const bytes = new Uint8Array(readFileSync(real))
    const kind = fileKind(bytes)
    if (kind === 'script') {
      dropped.push({ name, reason: 'script', interpreter: new TextDecoder().decode(bytes.subarray(2, 120)).split('\n')[0].trim() })
      continue
    }
    if (kind !== want) { dropped.push({ name, reason: kind ? `${kind} file, not ${want}` : 'unknown file format' }); continue }
    candidates.push({ name, bytes, path })
  }
  return { candidates, dropped }
}

function primaryName(names, /** @type {{ pname?: any, attr?: any }} */ { pname, attr }) {
  const last = attr.split('.').at(-1)
  return [pname, attr, last].find(n => names.includes(n)) ?? [...names].sort()[0]
}

/**
 * A program that calls `fork` needs its call stack in memory, where the runtime can copy it:
 * Chronolog's `compileWasmFork` adds that (and lowers exceptions, which it cannot stop inside).
 */
async function forkBuild(bytes, modules) {
  const chronolog = join(modules, 'node_modules/@chronolog/materializer')
  const { compileWasmFork } = await import(pathToFileURL(join(chronolog, 'dist/index.mjs')).href)
  if (typeof compileWasmFork !== 'function') throw new Error('the pinned Chronolog has no wasi_ext.fork')
  return { bytes: await compileWasmFork(bytes), chronolog: JSON.parse(readFileSync(join(chronolog, 'package.json'), 'utf8')).version }
}

export async function main(argv) {
  const { values } = parseArgs({ args: argv, options: {
    target: { type: 'string' }, variant: { type: 'string' }, attr: { type: 'string' }, pname: { type: 'string' }, version: { type: 'string' },
    bin: { type: 'string' }, output: { type: 'string', multiple: true, default: [] }, stubs: { type: 'string' },
    strip: { type: 'string' }, modules: { type: 'string' }, 'nixpkgs-rev': { type: 'string' }, overlay: { type: 'string' }, memory: { type: 'string' }, out: { type: 'string' },
  } })
  const { target, attr, pname, version, bin, out } = values
  const stubs = JSON.parse(readFileSync(values.stubs, 'utf8'))
  const ownPaths = [...new Set([bin, ...values.output])]
  mkdirSync(join(out, 'bin'), { recursive: true })

  // Data: share/<dir> from every output, minus documentation and desktop integration.
  const carried = new Set()
  let dataFiles = 0, dataBytes = 0
  for (const o of ownPaths) {
    const share = join(o, 'share')
    if (!existsSync(share)) continue
    for (const dir of readdirSync(share).sort()) {
      if (DROPPED_SHARE.has(dir)) continue
      cpSync(join(share, dir), join(out, 'share', dir), { recursive: true, dereference: true })
      carried.add(dir)
    }
  }
  if (carried.size) {
    const walk = d => { for (const e of readdirSync(d)) { const p = join(d, e); const s = statSync(p); if (s.isDirectory()) walk(p); else { dataFiles++; dataBytes += s.size } } }
    walk(join(out, 'share'))
  }

  const { candidates, dropped } = sortExecutables(join(bin, 'bin'), target)
  const primary = candidates.length ? primaryName(candidates.map(c => c.name), { pname, attr }) : null
  // The names that share a program (coreutils) are aliases of the primary one when it is among them.
  candidates.sort((a, b) => Number(b.name === primary) - Number(a.name === primary))
  const prefix = target === 'wasi' ? `/pkg/${primary}/lib` : `/mnt/pkg/${primary}/lib`

  /** @type {Record<string, any>[]} entries of autoport.json: a converted binary or an alias of one */
  const binaries = []
  const byDigest = new Map()
  const unresolvedRefs = new Set()
  const rewrites = new Set()
  for (const { name, bytes, path } of candidates) {
    const sourceSha256 = sha256(bytes)
    const same = byDigest.get(sourceSha256)
    if (same) { binaries.push({ name, aliasOf: same }); continue }
    let final
    const entry = { name, kind: target === 'wasi' ? 'wasm' : 'elf', sourceSha256, sourceBytes: bytes.length }
    if (target === 'wasi') {
      const { functionNames, usesExceptions } = wasmSections(bytes)
      entry.exceptions = usesExceptions ? 'wasm-eh-v1' : null
      // wasi-posix links libchronolog-posix in place of compat; its CONTRACT.md says what each call does.
      entry.compatStubs = values.variant === 'wasi-posix' ? [] : Object.keys(stubs).filter(s => functionNames.includes(s) || functionNames.includes('__wrap_' + s)).sort()
      const featureFlags = ['--strip-debug', '--strip-producers', '--enable-bulk-memory', '--enable-sign-ext',
        '--enable-nontrapping-float-to-int', '--enable-mutable-globals',
        ...(usesExceptions ? ['--enable-exception-handling', '--enable-reference-types'] : [])]
      // Heavy -Oz optimization can OOM/stall on large (>12 MiB) Go/multi-crate Wasm binaries;
      // still run wasm-opt with the exact feature flags to validate and strip debug/producers.
      const flags = bytes.length <= 12 * 1024 * 1024 ? ['-Oz', ...featureFlags] : featureFlags
      const tmp = join(out, `.${name}.opt`)
      try {
        execFileSync('wasm-opt', [...flags, path, '-o', tmp], { stdio: ['ignore', 'ignore', 'pipe'] })
      } catch (error) {
        const stderr = String(error.stderr ?? '').trim()
        dropped.push({ name, reason: 'wasm-opt rejected the module (features outside the runtime profile)', detail: (stderr || error.message || '').slice(0, 400) })
        continue
      }
      final = new Uint8Array(readFileSync(tmp))
      execFileSync('rm', ['-f', tmp])
      if (wasmSections(final).imports.includes('wasi_ext.fork')) {
        try {
          const built = await forkBuild(final, values.modules)
          final = built.bytes
          entry.forkBuild = `chronolog ${built.chronolog}`
        } catch (error) {
          dropped.push({ name, reason: 'fork is not available', detail: /** @type {Error} */ (error).message.slice(0, 400) })
          continue
        }
        entry.exceptions = null
      }
    } else {
      const info = elfInfo(bytes)
      if (info.machine !== 243) { dropped.push({ name, reason: `ELF machine ${info.machine}, not RISC-V (243)` }); continue }
      if (!info.static) { dropped.push({ name, reason: info.reason }); continue }
      const tmp = join(out, `.${name}.strip`)
      execFileSync(values.strip, ['--strip-all', '-o', tmp, path])
      final = new Uint8Array(readFileSync(tmp))
      execFileSync('rm', ['-f', tmp])
    }
    const fixed = rewriteStorePaths(final, { ownPaths, carried, prefix, commands: values.variant === 'wasi-posix' })
    for (const r of fixed.rewritten) rewrites.add(r)
    for (const u of fixed.unresolved) unresolvedRefs.add(u)
    entry.file = `bin/${name}`
    entry.sha256 = sha256(fixed.bytes)
    entry.bytes = fixed.bytes.length
    writeFileSync(join(out, entry.file), fixed.bytes, { mode: 0o555 })
    byDigest.set(sourceSha256, name)
    binaries.push(entry)
  }
  if (!binaries.some(b => b.file)) {
    console.error(`AUTOPORT_NO_EXECUTABLES ${JSON.stringify(dropped)}`)
    process.exit(1)
  }
  if (values.memory) for (const b of binaries) b.limits = { maxMemoryBytes: Number(values.memory) * 1024 * 1024 }
  const manifest = {
    format: OUTPUT_FORMAT,
    target: values.variant ?? target, attr, pname, version,
    nixpkgsRev: values['nixpkgs-rev'],
    overlaySha256: values.overlay,
    primary,
    binaries,
    dropped,
    data: carried.size ? { root: 'share', dirs: [...carried].sort(), files: dataFiles, bytes: dataBytes, prefix } : null,
    storePaths: { rewritten: [...rewrites].sort(), unresolved: [...unresolvedRefs].map(p => relative('/nix/store', p).replace(/^[0-9a-z]{32}-/u, '')).sort() },
  }
  writeFileSync(join(out, 'autoport.json'), JSON.stringify(manifest, null, 2) + '\n')
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) await main(process.argv.slice(2))
