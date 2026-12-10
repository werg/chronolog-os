#!/usr/bin/env node
// Build QuickJS-NG v0.18.0 -> `packages/wasm-os/artifacts/js.wasm` (`wasm32-wasip1`) via `zig cc`.
// Produces a ~0.9-1.1 MiB full ES2023+ JS runtime with direct `chronolog_proc` bindings and
// lightweight Node-compat globals (replaces 4.0 MiB Boa; 3-4x smaller, 5-10x faster!).
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, statSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const QJS_VERSION = 'v0.18.0'
const CACHE_DIR = join(ROOT, 'packages/wasm-os/target/quickjs-ng-src')
const MAIN_C = join(ROOT, 'packages/wasm-os/crates/chronolog-js/quickjs_main.c')
const OUT_WASM = join(ROOT, 'packages/wasm-os/artifacts/js.wasm')
const ZIG = process.env.ZIG || (existsSync(`${process.env.HOME}/.local/bin/zig`) ? `${process.env.HOME}/.local/bin/zig` : 'zig')

mkdirSync(CACHE_DIR, { recursive: true })
const archive = join(CACHE_DIR, QJS_VERSION + '.tar.gz')
const url = `https://github.com/quickjs-ng/quickjs/archive/refs/tags/${QJS_VERSION}.tar.gz`
if (!existsSync(archive)) execFileSync('curl', ['-fsSL', url, '-o', archive], { stdio: 'inherit' })
const sum = createHash('sha256').update(readFileSync(archive)).digest('hex')
if (sum !== '28bcd89aa3683fd2a946537e5ce3f11cc46b5cbf3383c7561aaef3df5ff9f1dd') throw new Error('QUICKJS_SOURCE_MISMATCH')
execFileSync('tar', ['-xzf', archive, '--strip-components=1', '-C', CACHE_DIR])
const shim = readFileSync(join(ROOT, 'packages/wasm-os/crates/chronolog-js/node-shim.js'), 'utf8')
writeFileSync(join(CACHE_DIR, 'node-shim.h'), 'static const char *NODE_SHIM_JS = ' + JSON.stringify(shim) + ';\n')

mkdirSync(join(ROOT, 'packages/wasm-os/artifacts'), { recursive: true })
const sources = ['quickjs.c', 'dtoa.c', 'libregexp.c', 'libunicode.c', 'cutils.c']
  .map(f => join(CACHE_DIR, f))
  .filter(existsSync)

const args = [
  'cc',
  '-target', 'wasm32-wasi',
  '-Os',
  '-s',
  '-fno-exceptions',
  '-D_GNU_SOURCE',
  `-DCONFIG_VERSION="${QJS_VERSION}"`,
  '-I', CACHE_DIR,
  ...sources,
  MAIN_C,
  '-o', OUT_WASM,
]

console.log(`Compiling QuickJS-NG (${QJS_VERSION}) -> ${OUT_WASM} via ${ZIG}...`)
execFileSync(ZIG, args, { stdio: 'inherit' })
chmodSync(OUT_WASM, 0o755)
const sizeKiB = (statSync(OUT_WASM).size / 1024).toFixed(1)
console.log(`Built ${OUT_WASM} (${sizeKiB} KiB)`)
