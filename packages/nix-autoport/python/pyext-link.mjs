// SPDX-License-Identifier: MIT
// `pyext-cc ... -shared -o X.so`: link a Python extension module as one relocatable wasm object.
// Its object files, the static archives named on the command line and `-l` archives found outside
// the SDK sysroot are linked with `wasm-ld -r`, so the module carries its private copy of them as a
// shared object would. libc, libm, libc++ and libpython stay undefined for the interpreter link.
// Every defined function and data symbol except `PyInit_*` becomes local (pyext-object.mjs).
// GNU-only linker options (soname, version scripts, rpath, --as-needed) are ignored.
//
//   node pyext-link.mjs <wasi-sdk> <the compiler driver's arguments>
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { localizeExtension } from './pyext-object.mjs'

/** Expand `@file` response files (whitespace separated, single and double quotes, backslash). */
export function expandResponseFiles(args, read = path => readFileSync(path, 'utf8')) {
  const out = []
  for (const arg of args) {
    if (!arg.startsWith('@') || arg.length === 1) { out.push(arg); continue }
    const words = []
    let word = null, quote = null
    const body = read(arg.slice(1))
    for (let i = 0; i < body.length; i++) {
      const c = body[i]
      if (quote) {
        if (c === quote) quote = null
        else if (c === '\\' && quote === '"' && i + 1 < body.length) word += body[++i]
        else word += c
      } else if (/\s/u.test(c)) {
        if (word !== null) { words.push(word); word = null }
      } else {
        word ??= ''
        if (c === '"' || c === "'") quote = c
        else if (c === '\\' && i + 1 < body.length) word += body[++i]
        else word += c
      }
    }
    if (word !== null) words.push(word)
    out.push(...expandResponseFiles(words, read))
  }
  return out
}

/**
 * The inputs of a `-shared` link: `{ output, inputs: [{ path, whole }] }`. `-l` names resolve to
 * `lib<name>.a` in the `-L` directories that are not under `sdk`; the rest (libc, libm, libc++,
 * the emulation libraries) are left to the interpreter link.
 */
export function linkPlan(args, { sdk, exists = existsSync, cwd = process.cwd() } = {}) {
  const dirs = []
  const libs = []
  const inputs = []
  let output = null
  let whole = false
  const tokens = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '-o') { output = args[++i]; continue }
    if (a.startsWith('-o') && a.length > 2 && !a.startsWith('-objc')) { output = a.slice(2); continue }
    if (a.startsWith('-Wl,')) { tokens.push(...a.slice(4).split(',').map(t => ({ linker: t }))); continue }
    if (a === '-Xlinker') { tokens.push({ linker: args[++i] }); continue }
    if (a === '-L') { tokens.push({ dir: args[++i] }); continue }
    if (a.startsWith('-L')) { tokens.push({ dir: a.slice(2) }); continue }
    if (a === '-l') { tokens.push({ lib: args[++i] }); continue }
    if (a.startsWith('-l')) { tokens.push({ lib: a.slice(2) }); continue }
    // Compiler options with a separate value.
    if (['-target', '--target', '-isystem', '-I', '-include', '-MF', '-MT', '-MQ', '-x', '-arch', '-mllvm', '-Xclang', '--sysroot'].includes(a)) { i++; continue }
    if (a.startsWith('-')) continue
    tokens.push({ file: a })
  }
  for (const t of tokens) if (t.dir) dirs.push(resolve(cwd, t.dir))
  for (const t of tokens) {
    if (t.linker === '--whole-archive') whole = true
    else if (t.linker === '--no-whole-archive') whole = false
    else if (t.linker?.startsWith('-l') || t.lib) {
      const name = t.lib ?? t.linker.slice(2)
      if (name.startsWith(':')) { libs.push(name); continue }
      const found = dirs.filter(d => !sdk || !d.startsWith(sdk)).map(d => join(d, `lib${name}.a`)).find(p => exists(p))
      if (found) inputs.push({ path: found, whole })
      else libs.push(name)
    } else if (t.file) {
      const path = isAbsolute(t.file) ? t.file : resolve(cwd, t.file)
      if (/\.(?:o|obj|lo|a)$/u.test(path)) inputs.push({ path, whole: whole && path.endsWith('.a') })
      else if (/\.(?:so|dylib)(?:\.\d+)*$/u.test(path)) throw new Error(`PYEXT_SHARED_INPUT:${t.file}`)
      else throw new Error(`PYEXT_LINK_INPUT:${t.file}`)
    }
  }
  if (!output) throw new Error('PYEXT_LINK_NO_OUTPUT')
  if (!inputs.length) throw new Error('PYEXT_LINK_NO_INPUTS')
  return { output, inputs, systemLibs: libs }
}

if (import.meta.main) {
  const [sdk, ...rest] = process.argv.slice(2)
  const args = expandResponseFiles(rest)
  const plan = linkPlan(args, { sdk })
  const tmp = plan.output + '.pyext-r.o'
  const ldArgs = ['-r', '-o', tmp]
  for (const input of plan.inputs) ldArgs.push(...(input.whole ? ['--whole-archive', input.path, '--no-whole-archive'] : [input.path]))
  execFileSync(join(sdk, 'bin', 'wasm-ld'), ldArgs, { stdio: 'inherit' })
  const { bytes, inits } = localizeExtension(new Uint8Array(readFileSync(tmp)))
  rmSync(tmp)
  if (!inits.length) throw new Error(`PYEXT_NO_INIT:${plan.output}`)
  writeFileSync(plan.output + '.tmp', bytes)
  renameSync(plan.output + '.tmp', plan.output)
}
