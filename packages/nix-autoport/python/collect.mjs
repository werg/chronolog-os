// SPDX-License-Identifier: MIT
// Runs inside the Nix build of `autoport.python.ext.<attr>`: turns the wheel a package's own build
// backend produced (its extension modules are relocatable objects, see pyext-link.mjs) into
//
//   site/<package tree>   pure-Python files, data and dist-info metadata; no extension modules
//   ext/<module>.o        one object per extension module, its init function renamed to
//                         initSymbol(<dotted module name>)
//   pyext.json            chronolog-pyext/v1: modules, symbols, digests, sizes, what was dropped
//
// Zero npm dependencies: Nix runs it with plain Node 24.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { definedGlobals, exceptionProfile, initSymbol, rewriteObject } from './pyext-object.mjs'

export const PYEXT_FORMAT = 'chronolog-pyext/v1'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
// Extension module file names: <name>.cpython-313-wasm32-wasi-threads.so, <name>.abi3.so, <name>.so.
const EXTENSION = /^([A-Za-z_][A-Za-z0-9_]*)(?:\.(?:cpython-\d+[a-z]*-wasm32-wasi-threads|abi3))?\.so$/u
// Directories a running program never imports from.
const DROPPED_DIRS = new Set(['tests', '__pycache__'])

export function walk(dir, prefix = '') {
  const out = []
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name)
    const rel = prefix + name
    if (statSync(path).isDirectory()) out.push({ rel, dir: true }, ...walk(path, rel + '/'))
    else out.push({ rel, dir: false })
  }
  return out
}

/** The dotted module name of an extension file at `rel` in the wheel root, or null. */
export function extensionModule(rel) {
  const parts = rel.split('/')
  const m = EXTENSION.exec(parts.at(-1))
  if (!m || parts.slice(0, -1).some(p => !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(p))) return null
  return [...parts.slice(0, -1), m[1]].join('.')
}

/**
 * Lay out the unpacked wheel `root` into `out`. `.data/purelib` and `.data/platlib` merge into the
 * tree; scripts, headers and data outside the package, test directories and RECORD are dropped.
 */
export function collect(root, out, /** @type {{ pname?: any, version?: any, attr?: any }} */ { pname, version, attr }) {
  const site = join(out, 'site')
  mkdirSync(site, { recursive: true })
  mkdirSync(join(out, 'ext'), { recursive: true })
  const modules = []
  const dropped = []
  const roots = [root]
  for (const name of readdirSync(root).sort()) {
    if (!name.endsWith('.data')) continue
    for (const sub of readdirSync(join(root, name)).sort()) {
      if (sub === 'purelib' || sub === 'platlib') roots.push(join(root, name, sub))
      else dropped.push({ path: `${name}/${sub}`, reason: 'outside the package tree' })
    }
  }
  for (const base of roots) {
    const skip = []
    for (const entry of walk(base)) {
      if (base === root && entry.rel.split('/')[0].endsWith('.data')) continue
      if (skip.some(s => entry.rel.startsWith(s))) continue
      const leaf = entry.rel.split('/').at(-1)
      if (entry.dir) {
        if (DROPPED_DIRS.has(leaf)) { skip.push(entry.rel + '/'); if (leaf === 'tests') dropped.push({ path: entry.rel, reason: 'tests' }) }
        continue
      }
      const src = join(base, entry.rel)
      if (/\.dist-info\/RECORD$/u.test(entry.rel)) continue
      const module = extensionModule(entry.rel)
      if (module) {
        const bytes = new Uint8Array(readFileSync(src))
        const leafName = module.split('.').at(-1)
        const inits = definedGlobals(bytes).filter(s => s.kind === 'function' && s.name.startsWith('PyInit_')).map(s => s.name)
        if (inits.length !== 1 || inits[0] !== `PyInit_${leafName}`) throw new Error(`PYEXT_INIT:${module}:${inits.join(',')}`)
        const symbol = initSymbol(module)
        const renamed = rewriteObject(bytes, { rename: new Map([[inits[0], symbol]]) }).bytes
        const object = `ext/${module}.o`
        if (existsSync(join(out, object))) throw new Error(`PYEXT_DUPLICATE_MODULE:${module}`)
        writeFileSync(join(out, object), renamed)
        modules.push({ name: module, symbol, object, sha256: sha256(renamed), bytes: renamed.length,
          exceptions: exceptionProfile(renamed) })
        continue
      }
      if (/\.(?:so|dylib|pyd|dll)$/u.test(leaf)) throw new Error(`PYEXT_UNEXPECTED_LIBRARY:${entry.rel}`)
      const dest = join(site, entry.rel)
      if (existsSync(dest)) throw new Error(`PYEXT_DUPLICATE_FILE:${entry.rel}`)
      mkdirSync(dirname(dest), { recursive: true })
      cpSync(src, dest)
    }
  }
  let files = 0, bytes = 0
  for (const entry of walk(site)) if (!entry.dir) { files++; bytes += statSync(join(site, entry.rel)).size }
  const manifest = {
    format: PYEXT_FORMAT, attr, pname, version,
    modules: modules.sort((a, b) => a.name < b.name ? -1 : 1),
    exceptions: modules.some(m => m.exceptions) ? 'wasm-eh-v1' : null,
    site: { files, bytes },
    objectBytes: modules.reduce((n, m) => n + m.bytes, 0),
    dropped,
  }
  writeFileSync(join(out, 'pyext.json'), JSON.stringify(manifest, null, 1) + '\n')
  return manifest
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { wheel: { type: 'string' }, out: { type: 'string' }, work: { type: 'string' },
    attr: { type: 'string' }, pname: { type: 'string' }, version: { type: 'string' } } })
  if (!values.wheel || !values.out || !values.work) throw new Error('usage: collect.mjs --wheel <file> --out <dir> --work <dir> [--attr <name>] [--pname <name>] [--version <version>]')
  const root = join(values.work, 'wheel')
  rmSync(root, { recursive: true, force: true })
  execFileSync('python3', ['-I', '-m', 'zipfile', '-e', values.wheel, root], { stdio: 'inherit' })
  const m = collect(root, values.out, values)
  process.stdout.write(`${m.pname} ${m.version}: ${m.modules.length} extension modules, ${(m.objectBytes / 2 ** 20).toFixed(1)} MiB objects, ${m.site.files} files\n`)
}
