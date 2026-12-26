#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// node scripts/build-quickjs-wasi.mjs [--check] with Zig 0.14.1, curl and tar.
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const QJS_VERSION = 'v0.18.0'
const CACHE_DIR = join(ROOT, 'packages/wasm-os/target/quickjs-ng-src')
const MAIN_C = join(ROOT, 'packages/wasm-os/crates/chronolog-js/quickjs_main.c')
const LIB_DIR = join(ROOT, 'packages/wasm-os/crates/chronolog-js/lib')
const OUT_WASM = join(ROOT, 'packages/wasm-os-tools/artifacts/js.wasm')
/** What a terminal runs, before scripts/build-tools-job.mjs makes it pausable. */
const JOB_WASM = join(ROOT, 'packages/wasm-os/target/js-job.wasm')
const tmp = join(CACHE_DIR, 'js.wasm')
const ZIG = process.env.ZIG || (existsSync(`${process.env.HOME}/.local/bin/zig`) ? `${process.env.HOME}/.local/bin/zig` : 'zig')
const check = process.argv.includes('--check')
if (!/^0\.14\.[01]$/u.test(execFileSync(ZIG, ['version'], { encoding: 'utf8' }).trim())) throw new Error('Expected Zig 0.14.x')

/** A source archive from GitHub, unpacked in `dir`: these bytes or an error. */
function source(dir, url, sha256) {
  mkdirSync(dir, { recursive: true })
  const archive = join(dir, 'source.tar.gz')
  if (!existsSync(archive)) execFileSync('curl', ['-fsSL', url, '-o', archive], { stdio: 'inherit' })
  if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== sha256) throw new Error('SOURCE_MISMATCH:' + url)
  execFileSync('tar', ['-xzf', archive, '--strip-components=1', '-C', dir])
}
source(CACHE_DIR, `https://github.com/quickjs-ng/quickjs/archive/refs/tags/${QJS_VERSION}.tar.gz`, '28bcd89aa3683fd2a946537e5ce3f11cc46b5cbf3383c7561aaef3df5ff9f1dd')
const ZLIB_DIR = join(ROOT, 'packages/wasm-os/target/zlib-src')
source(ZLIB_DIR, 'https://github.com/madler/zlib/archive/refs/tags/v1.3.1.tar.gz', '17e88863f3600672ab49182f217281b6fc4d3c762bde361935e436a95214d05c')

const engine = join(CACHE_DIR, 'quickjs.c')
let text = readFileSync(engine, 'utf8')
const change = (from, to) => {
  if (text.split(from).length !== 2) throw new Error('QUICKJS_CHANGED: ' + from)
  text = text.replace(from, () => to)
}
// Code made by eval or `new Function` is named after the file that made it, as `import()` inside it
// is resolved from there (prettier's command does so)
change('    ret = JS_EvalInternal(ctx, this_obj, str, len, "<input>", 1, flags, scope_idx);\n', `    char name[1024] = "<input>";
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
`)
// The async context (AsyncLocalStorage): a job runs in the one its `then` or `await` was reached in
change('typedef struct JSJobEntry {\n', `static JSValue async_context = JS_UNDEFINED;
JSValue JS_SwapAsyncContext(JSValue next) { JSValue last = async_context; async_context = next; return last; }

typedef struct JSJobEntry {
    JSValue context;
`)
change('    e->ctx = ctx;\n    e->job_func = job_func;\n', '    e->ctx = ctx;\n    e->context = js_dup(async_context);\n    e->job_func = job_func;\n')
change('    res = e->job_func(e->ctx, e->argc, vc(e->argv));\n', `    JSValue outside = JS_SwapAsyncContext(e->context);
    res = e->job_func(e->ctx, e->argc, vc(e->argv));
    JS_FreeValue(ctx, JS_SwapAsyncContext(outside));
`)
change('    JSValue resolving_funcs[2];\n    JSValue handler;\n} JSPromiseReactionData;', '    JSValue resolving_funcs[2];\n    JSValue handler;\n    JSValue context;\n} JSPromiseReactionData;')
change('    JS_FreeValueRT(rt, rd->handler);\n', '    JS_FreeValueRT(rt, rd->handler);\n    JS_FreeValueRT(rt, rd->context);\n')
change('            JS_MarkValue(rt, rd->handler, mark_func);\n', '            JS_MarkValue(rt, rd->handler, mark_func);\n            JS_MarkValue(rt, rd->context, mark_func);\n')
change('        rd->handler = js_dup(handler);\n', '        rd->handler = js_dup(handler);\n        rd->context = js_dup(async_context);\n')
change('        args[4] = value;\n        JS_EnqueueJob(ctx, promise_reaction_job, 5, args);\n', `        args[4] = value;
        JSValue outside = JS_SwapAsyncContext(rd->context);
        JS_EnqueueJob(ctx, promise_reaction_job, 5, args);
        rd->context = JS_SwapAsyncContext(outside);
`)
// The frames of nested calls lie in a memory of their own (compileDeepCalls below), which must not
// fill before the stack that JS_SetMaxStackSize bounds: then a program gets its RangeError. These
// functions keep nearly all they need in locals, so each takes a share of the stack that counts.
const counts = (before, bytes) => change(before, `${before}    char counted[${bytes}];\n    __asm__ volatile("" : : "r"(counted) : "memory");\n`)
counts('static JSValue json_parse_value(JSParseState *s, JSONParseRecord *pr)\n{\n', 32)
counts('static JSValue internalize_json_property(JSContext *ctx, JSValueConst holder,\n                                         JSAtom name, JSValueConst reviver,\n                                         const char *text_str, JSONParseRecord *pr)\n{\n', 512)
counts('                          JSValueConst holder, JSValue val,\n                          JSValueConst indent)\n{\n', 512)
counts('                                   JSValueConst mapperFunction,\n                                   JSValueConst thisArg)\n{\n', 256)
counts('static __exception int js_parse_unary(JSParseState *s, int parse_flags)\n{\n', 768)
writeFileSync(engine, text)
const sources = [...['quickjs.c', 'dtoa.c', 'libregexp.c', 'libunicode.c'].map(f => join(CACHE_DIR, f)),
  ...['adler32.c', 'crc32.c', 'deflate.c', 'inffast.c', 'inflate.c', 'inftrees.c', 'trees.c', 'zutil.c'].map(f => join(ZLIB_DIR, f))]

const args = [
  'cc',
  '-target', 'wasm32-wasi',
  '-O2',
  '-s',
  '-fno-exceptions',
  '-Wl,-z,stack-size=4194304',
  '-D_GNU_SOURCE',
  `-DCONFIG_VERSION="${QJS_VERSION}"`,
  '-I', CACHE_DIR, '-I', ZLIB_DIR,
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

/** Ensure exported `__indirect_function_table` has no fixed maximum (growable for `dlopen`). */
function makeTableGrowable(bytes) {
  let pos = 8
  const readU32 = () => { let v = 0, s = 0, b; do { b = bytes[pos++]; v |= (b & 0x7f) << s; s += 7 } while (b & 0x80); return v }
  const encU32 = n => { const o = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b) } while (n); return o }
  const out = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]
  while (pos < bytes.length) {
    const id = bytes[pos++], size = readU32(), start = pos, end = pos + size
    if (id === 4) {
      const count = readU32(), body = [...encU32(count)]
      for (let i = 0; i < count; i++) {
        const reftype = bytes[pos++], flags = bytes[pos++], min = readU32()
        if (flags & 1) readU32() // drop fixed max so table can grow on dlopen
        body.push(reftype, flags & ~1, ...encU32(min))
      }
      out.push(id, ...encU32(body.length), ...body)
    } else {
      out.push(id, ...encU32(size))
      for (let k = start; k < end; k++) out.push(bytes[k])
    }
    pos = end
  }
  return new Uint8Array(out)
}

const dynLinkArgs = [
  '-Wl,--export-table',
  '-Wl,--export=__stack_pointer',
  '-Wl,--export=__heap_base',
  '-Wl,--export=aligned_alloc',
]

execFileSync(ZIG, [...args, ...dynLinkArgs, '-o', tmp], { stdio: 'inherit' })
// Dynamic main (`env.dlopen` for `chronolog.jit`): Chronolog's `wasi-proc-v3` compiles it with
// `main` lowering (`compileWasmPausing`), which moves deep call frames off the engine stack
// and supports deterministic Wasm side modules loaded via `dlopen`.
const bytes = makeTableGrowable(new Uint8Array(readFileSync(tmp)))
if (!WebAssembly.validate(bytes)) throw new Error('Invalid QuickJS artifact')
if (check) {
  if (!existsSync(OUT_WASM) || !readFileSync(OUT_WASM).equals(bytes)) throw new Error('QuickJS artifact mismatch')
} else {
  mkdirSync(dirname(OUT_WASM), { recursive: true })
  writeFileSync(OUT_WASM, bytes)
  chmodSync(OUT_WASM, 0o755)
}
console.log(createHash('sha256').update(bytes).digest('hex') + '  js.wasm')

// A program that pauses and goes on gets its frames out of the engine's stack by what makes it pausable.
execFileSync(ZIG, [...args, ...dynLinkArgs, '-DJOB', '-o', JOB_WASM], { stdio: 'inherit' })
writeFileSync(JOB_WASM, makeTableGrowable(new Uint8Array(readFileSync(JOB_WASM))))
console.log(createHash('sha256').update(readFileSync(JOB_WASM)).digest('hex') + '  js-job.wasm')
