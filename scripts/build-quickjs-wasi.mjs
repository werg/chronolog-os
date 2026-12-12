#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// node scripts/build-quickjs-wasi.mjs [--check] with Zig 0.14.1, curl and tar.
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const QJS_VERSION = 'v0.18.0'
const CACHE_DIR = join(ROOT, 'packages/wasm-os/target/quickjs-ng-src')
const MAIN_C = join(ROOT, 'packages/wasm-os/crates/chronolog-js/quickjs_main.c')
const OUT_WASM = join(ROOT, 'packages/wasm-os-tools/artifacts/js.wasm')
const tmp = join(CACHE_DIR, 'js.wasm')
const ZIG = process.env.ZIG || (existsSync(`${process.env.HOME}/.local/bin/zig`) ? `${process.env.HOME}/.local/bin/zig` : 'zig')
const check = process.argv.includes('--check')
if (!/^0\.14\.[01]$/u.test(execFileSync(ZIG, ['version'], { encoding: 'utf8' }).trim())) throw new Error('Expected Zig 0.14.x')

mkdirSync(CACHE_DIR, { recursive: true })
const archive = join(CACHE_DIR, QJS_VERSION + '.tar.gz')
const url = `https://github.com/quickjs-ng/quickjs/archive/refs/tags/${QJS_VERSION}.tar.gz`
if (!existsSync(archive)) execFileSync('curl', ['-fsSL', url, '-o', archive], { stdio: 'inherit' })
const sum = createHash('sha256').update(readFileSync(archive)).digest('hex')
if (sum !== '28bcd89aa3683fd2a946537e5ce3f11cc46b5cbf3383c7561aaef3df5ff9f1dd') throw new Error('QUICKJS_SOURCE_MISMATCH')
execFileSync('tar', ['-xzf', archive, '--strip-components=1', '-C', CACHE_DIR])
const shim = readFileSync(join(ROOT, 'packages/wasm-os/crates/chronolog-js/node-shim.js'), 'utf8')
writeFileSync(join(CACHE_DIR, 'node-shim.h'), 'static const char *NODE_SHIM_JS = ' + JSON.stringify(shim) + ';\n')

const sources = ['quickjs.c', 'dtoa.c', 'libregexp.c', 'libunicode.c']
  .map(f => join(CACHE_DIR, f))

const args = [
  'cc',
  '-target', 'wasm32-wasi',
  '-Os',
  '-s',
  '-fno-exceptions',
  '-Wl,-z,stack-size=2097152',
  '-D_GNU_SOURCE',
  `-DCONFIG_VERSION="${QJS_VERSION}"`,
  '-I', CACHE_DIR,
  ...sources,
  MAIN_C,
  '-o', tmp,
]

execFileSync(ZIG, args, { stdio: 'inherit' })
const bytes = readFileSync(tmp)
if (!WebAssembly.validate(bytes)) throw new Error('Invalid QuickJS artifact')
if (check) {
  if (!existsSync(OUT_WASM) || !bytes.equals(readFileSync(OUT_WASM))) throw new Error('QuickJS artifact mismatch')
} else {
  mkdirSync(dirname(OUT_WASM), { recursive: true })
  copyFileSync(tmp, OUT_WASM)
  chmodSync(OUT_WASM, 0o755)
}
console.log(createHash('sha256').update(bytes).digest('hex') + '  js.wasm')
