#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// node scripts/build-quickjs-wasi.mjs [--check] with Zig 0.14.1, curl and tar.
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const QJS_VERSION = 'v0.18.0'
const CACHE_DIR = join(ROOT, 'packages/wasm-os/target/quickjs-ng-src')
const MAIN_C = join(ROOT, 'packages/wasm-os/crates/chronolog-js/quickjs_main.c')
const LIB_DIR = join(ROOT, 'packages/wasm-os/crates/chronolog-js/lib')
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
// Code made by eval or `new Function` is named after the file that made it, as `import()` inside it
// is resolved from there (prettier's command does so)
const engine = join(CACHE_DIR, 'quickjs.c')
const nameless = '    ret = JS_EvalInternal(ctx, this_obj, str, len, "<input>", 1, flags, scope_idx);\n'
const original = readFileSync(engine, 'utf8')
if (original.split(nameless).length !== 2) throw new Error('QUICKJS_EVAL_NAME')
writeFileSync(engine, original.replace(nameless, () => `    char name[1024] = "<input>";
    for (JSStackFrame *sf = ctx->rt->current_stack_frame; sf; sf = sf->prev_frame) {
        if (JS_VALUE_GET_TAG(sf->cur_func) != JS_TAG_OBJECT) continue;
        JSObject *p = JS_VALUE_GET_OBJ(sf->cur_func);
        if (!js_class_has_bytecode(p->class_id)) continue;
        const char *from = JS_AtomToCString(ctx, p->u.func.function_bytecode->filename);
        if (from) snprintf(name, sizeof name, "%s%s", strncmp(from, "eval at ", 8) ? "eval at " : "", from);
        JS_FreeCString(ctx, from);
        break;
    }
    ret = JS_EvalInternal(ctx, this_obj, str, len, name, 1, flags, scope_idx);
`))
const sources = ['quickjs.c', 'dtoa.c', 'libregexp.c', 'libunicode.c']
  .map(f => join(CACHE_DIR, f))

const args = [
  'cc',
  '-target', 'wasm32-wasi',
  '-O2',
  '-s',
  '-fno-exceptions',
  '-Wl,-z,stack-size=2097152',
  '-D_GNU_SOURCE',
  `-DCONFIG_VERSION="${QJS_VERSION}"`,
  '-I', CACHE_DIR,
  ...sources,
  MAIN_C,
]

// The Node modules (lib/*.js): each a script whose value is its function. `core` runs at every
// start, the rest when first asked for.
const lib = readdirSync(LIB_DIR).filter(f => f.endsWith('.js')).sort()
const script = file => file === 'core.js' ? readFileSync(join(LIB_DIR, file), 'utf8')
  : `(function(module,exports,load,native,internal){${readFileSync(join(LIB_DIR, file), 'utf8')}\n})`
const literal = text => '"' + Buffer.from(text).toString('latin1').replace(/[^ !#->@-[\]-~]/g, c => '\\' + c.charCodeAt(0).toString(8).padStart(3, '0')) + '"'
const header = text => writeFileSync(join(CACHE_DIR, 'node-lib.h'), text)

// Compile them once, with this same engine built to do only that, and embed the bytecode: a
// program then loads a module many times faster than it would parse it.
header('static const struct { const char *name; const char *source; } NODE_LIB[] = {\n' +
  lib.map(f => `  {"${f.slice(0, -3)}", ${literal(script(f))}},\n`).join('') + '};\n')
const compiler = join(CACHE_DIR, 'jsc.wasm')
const code = join(CACHE_DIR, 'lib.bytecode')
execFileSync(ZIG, [...args, '-DEMIT_BYTECODE', '-o', compiler], { stdio: 'inherit' })
const out = openSync(code, 'w')
execFileSync(process.execPath, ['--no-warnings', '-e', `
  const { WASI } = require('node:wasi')
  const wasi = new WASI({ version: 'preview1', args: ['jsc'], env: {}, preopens: {}, returnOnExit: true })
  const module = new WebAssembly.Module(require('node:fs').readFileSync(process.argv[1]))
  const imports = { wasi_snapshot_preview1: wasi.wasiImport }
  for (const { module: from, name } of WebAssembly.Module.imports(module)) if (from !== 'wasi_snapshot_preview1') (imports[from] ??= {})[name] = () => -1
  process.exitCode = wasi.start(new WebAssembly.Instance(module, imports))`, compiler], { stdio: ['ignore', out, 'inherit'] })
closeSync(out)
const bytecode = readFileSync(code)
let at = 0
const modules = lib.map((f, i) => {
  const length = bytecode.readUInt32LE(at)
  const bytes = bytecode.subarray(at + 4, at += 4 + length)
  return `static const uint8_t NODE_LIB_${i}[] = {${bytes.join(',')}};\n`
})
if (at !== bytecode.length) throw new Error('QuickJS bytecode mismatch')
header(modules.join('') + 'static const struct { const char *name; const uint8_t *code; size_t length; } NODE_LIB[] = {\n' +
  lib.map((f, i) => `  {"${f.slice(0, -3)}", NODE_LIB_${i}, sizeof NODE_LIB_${i}},\n`).join('') + '};\n')

execFileSync(ZIG, [...args, '-o', tmp], { stdio: 'inherit' })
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
