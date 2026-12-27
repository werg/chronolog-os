#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// node scripts/build-quickjs-wasi.ts [--check] with Zig 0.14.1, curl and tar.
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const QJS_VERSION = 'v0.18.0'
const CACHE_DIR = join(ROOT, 'packages/wasm-os/target/quickjs-ng-src')
const MAIN_C = join(ROOT, 'packages/wasm-os/crates/chronolog-js/quickjs_main.c')
const START_C = join(ROOT, 'packages/nix-autoport/start-directory.c')
const LIB_DIR = join(ROOT, 'packages/wasm-os/crates/chronolog-js/lib')
const OUT_WASM = join(ROOT, 'packages/wasm-os-tools/artifacts/js.wasm')
/** What a terminal runs, before scripts/build-tools-job.ts makes it pausable. */
const JOB_WASM = join(ROOT, 'packages/wasm-os/target/js-job.wasm')
const tmp = join(CACHE_DIR, 'js.wasm')
const ZIG = process.env.ZIG || (existsSync(`${process.env.HOME}/.local/bin/zig`) ? `${process.env.HOME}/.local/bin/zig` : 'zig')
const check = process.argv.includes('--check')
if (!/^0\.14\.[01]$/u.test(execFileSync(ZIG, ['version'], { encoding: 'utf8' }).trim())) throw new Error('Expected Zig 0.14.x')

/** A source archive from GitHub, unpacked in `dir`: these bytes or an error. */
function source(dir: string, url: string, sha256: string) {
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
const change = (from: string, to: string) => {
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
// Math.random draws its seed with its first number, from the system and not from the clock: a program that draws none is
// the same whenever it starts, and two that start at once draw different ones
change(`    // TODO(bnoordhuis) use getrandom() etc.
    ctx->random_state = js__gettimeofday_us();
    // the state must be non zero
    if (ctx->random_state == 0)
        ctx->random_state = 1;
    ctx->hash_seed = xorshift64star(&ctx->random_state);
`, `    ctx->random_state = 0;
    ctx->hash_seed = 0x9E3779B9;
`)
change('#include "cutils.h"\n', '#include <unistd.h>\n#include "cutils.h"\n')
change(`    v = xorshift64star(&ctx->random_state);
    /* 1.0`, `    while (ctx->random_state == 0) if (getentropy(&ctx->random_state, sizeof(ctx->random_state))) abort();
    v = xorshift64star(&ctx->random_state);
    /* 1.0`)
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
const counts = (before: string, bytes: number) => change(before, `${before}    char counted[${bytes}];\n    __asm__ volatile("" : : "r"(counted) : "memory");\n`)
counts('static JSValue json_parse_value(JSParseState *s, JSONParseRecord *pr)\n{\n', 32)
counts('static JSValue internalize_json_property(JSContext *ctx, JSValueConst holder,\n                                         JSAtom name, JSValueConst reviver,\n                                         const char *text_str, JSONParseRecord *pr)\n{\n', 512)
counts('                          JSValueConst holder, JSValue val,\n                          JSValueConst indent)\n{\n', 512)
counts('                                   JSValueConst mapperFunction,\n                                   JSValueConst thisArg)\n{\n', 256)
// Getters, valueOf and the like: a compiled function gets to them through more functions than it does to others
change('static JSValue JS_CallFree(JSContext *ctx, JSValue func_obj, JSValueConst this_obj,\n                           int argc, JSValueConst *argv);', 'static no_inline JSValue JS_CallFree(JSContext *ctx, JSValue func_obj, JSValueConst this_obj,\n                           int argc, JSValueConst *argv);')
counts('static JSValue JS_CallFree(JSContext *ctx, JSValue func_obj, JSValueConst this_obj,\n                           int argc, JSValueConst *argv)\n{\n', 128)
counts('static __exception int js_parse_unary(JSParseState *s, int parse_flags)\n{\n', 768)

// C-level deterministic tier-up hook inside JS_CallInternal + bytecode/operator accessors for
// Chronolog's JS-to-Wasm JIT (zero source rewriting, 100% JS function identity preserved).
change('    int pc2line_len;\n    uint8_t *pc2line_buf;\n    char *source;\n} JSFunctionBytecode;', `    int pc2line_len;
    uint8_t *pc2line_buf;
    char *source;
    uint32_t jit_calls; /* interpreted */
    uint32_t jit_loops; /* interpreted: jumps back, and calls of itself */
    void *jit_entry;
    uint8_t jit_state; /* 0 interpreted, 1 fast code, 2 never compiled, 3 general code */
    uint8_t jit_tried; /* fast code: it is not for this function */
    uint8_t jit_gave_up; /* calls that the fast code gave back */
} JSFunctionBytecode;`)
// The jumps of loops, by which a function is found to be worth compiling, plus OSR on single-call / top-level loops
for (const [op, offset] of [['goto', '(int32_t)get_u32(pc)'], ['goto16', '(int16_t)get_u16(pc)'], ['goto8', '(int8_t)pc[0]']]) {
  change(`        CASE(OP_${op}):\n            pc += ${offset};\n`, `        CASE(OP_${op}): {
            int32_t _jit_off = ${offset};
            pc += _jit_off;
#ifndef EMIT_BYTECODE
            if (_jit_off < 0) {
                b->jit_loops++;
                if (unlikely(++osr_backedges == 64) && chronolog_jit_enabled && sp == stack_buf
                    && !(flags & (JS_CALL_FLAG_CONSTRUCTOR | JS_CALL_FLAG_GENERATOR | JS_CALL_FLAG_NO_JIT))
                    && b->func_kind == JS_FUNC_NORMAL && b->var_ref_count == 0) {
                    uint32_t _exit_off = 0, _iters = 0;
                    sf->cur_pc = pc;
                    sf->jit_this = unsafe_unconst(this_obj);
                    int _osr_rc = chronolog_jit_try_osr(ctx, vc(&sf->cur_func), vc(&sf->jit_this), b,
                                                        (uint32_t)(pc - b->byte_code_buf),
                                                        arg_buf, sf->arg_count, var_buf, stack_buf,
                                                        &_exit_off, &_iters);
                    if (_osr_rc > 0) {
                        pc = b->byte_code_buf + _exit_off;
                        b->jit_loops += _iters;
                        osr_backedges = 0;
                    } else if (_osr_rc < 0) {
                        goto exception;
                    }
                }
            }
#endif
        }\n`)
}
for (const taken of ['res', '!res']) {
  for (const offset of ['(int32_t)get_u32(pc - 4) - 4', '(int8_t)pc[-1] - 1']) {
    change(`                if (${taken}) {\n                    pc += ${offset};\n`, `                if (${taken}) {\n                    b->jit_loops += (uint32_t)(${offset}) >> 31;\n                    pc += ${offset};\n`)
  }
}
// What compiled code reads and writes lies in the call's own frame, so a compiled call takes as much
// of the stack as an interpreted one, and shows up in a stack trace as one.
change('    struct JSGCObjectHeader *cur_gc_obj;\n} JSStackFrame;', `    struct JSGCObjectHeader *cur_gc_obj;
    JSValue jit_this;
    JSValue jit_ret;
} JSStackFrame;`)
change('/* argv[] is modified if (flags & JS_CALL_FLAG_COPY_ARGV) = 0. */\nstatic JSValue JS_CallInternal(JSContext *caller_ctx, JSValueConst func_obj,', `/* argv[] is modified if (flags & JS_CALL_FLAG_COPY_ARGV) = 0. */
#define JS_CALL_FLAG_NO_JIT (1 << 16)
#ifndef EMIT_BYTECODE
extern int chronolog_jit_enabled;
extern int chronolog_jit_eager;
extern int chronolog_jit_general;
extern void chronolog_jit_try_compile(JSContext *ctx, JSValueConst func_obj,
                                      void *bc_ptr, int argc, JSValueConst *argv, int general);
extern void chronolog_jit_osr_forget(void *bc_ptr);
extern int chronolog_jit_try_osr(JSContext *ctx, JSValueConst *func_ptr, JSValueConst *this_ptr,
                                 void *bc_ptr, uint32_t target_pc,
                                 JSValue *arg_buf, int argc, JSValue *var_buf, JSValue *stack_buf,
                                 uint32_t *exit_pc_out, uint32_t *iters_out);
/* Compiling costs what interpreting some 16,000 small calls more than running their fast code costs, or
 * 4,000 rounds of a loop; general code costs three times as much and saves a little less. It runs without
 * loops hardly faster than the interpreter. Counted, not timed: every replica compiles at the same call. */
#define JS_JIT_DUE_CALLS 16384
#define JS_JIT_DUE_LOOPS (JS_JIT_DUE_CALLS / 4)
#define JS_JIT_DUE_LOOPS_GENERAL (JS_JIT_DUE_LOOPS * 4)
typedef void (*JSJitEntry)(JSContext *ctx, JSValueConst *func_ptr, JSValueConst *this_ptr,
                           int argc, JSValueConst *argv, JSValue *ret_out);
/* General code (lib/jit.js) finds these beside the function it is given. */
_Static_assert(offsetof(JSStackFrame, var_buf) - offsetof(JSStackFrame, cur_func) == 12, "JSStackFrame");
_Static_assert(offsetof(JSStackFrame, cur_pc) - offsetof(JSStackFrame, cur_func) == 20, "JSStackFrame");

static no_inline void js_jit_warm(JSFunctionBytecode *b, JSValueConst func_obj, int argc, JSValueConst *argv)
{
    if (chronolog_jit_eager ? b->jit_calls < 3 : !b->jit_tried && b->jit_calls / 4 + (uint64_t)b->jit_loops < JS_JIT_DUE_LOOPS)
        return;
    if (!b->jit_tried) {
        b->jit_tried = 1;
        chronolog_jit_try_compile(b->realm, func_obj, b, argc, argv, 0);
    }
    if (b->jit_state == 0 && (chronolog_jit_eager || b->jit_loops >= JS_JIT_DUE_LOOPS_GENERAL))
        chronolog_jit_try_compile(b->realm, func_obj, b, argc, argv, 1);
}

/* Runs the compiled code of \`b\` in the frame \`sf\`. JS_UNINITIALIZED: it did nothing, interpret the call. */
static no_inline bool js_jit_gave_up(JSFunctionBytecode *b, JSStackFrame *sf, int argc, JSValueConst *argv)
{
    /* 2: it recursed too deep for the fast code. Otherwise it often gets what that is not for. */
    if (JS_VALUE_GET_INT(sf->jit_ret) != 2 && ++b->jit_gave_up < 8)
        return true;
    b->jit_state = 0;
    js_jit_warm(b, sf->cur_func, argc, argv);
    return b->jit_state != 3;
}

static no_inline void js_jit_backtrace(JSContext *ctx)
{
    if (needs_backtrace(ctx->rt->current_exception) || JS_IsUndefined(ctx->error_back_trace))
        build_backtrace(ctx, ctx->rt->current_exception, JS_UNDEFINED, NULL, 0, 0, 0);
}

/* It and JS_CallInternal, the compiled code and js_jit_call nest as often as calls do. Chronolog ends a
 * program by the number of their locals (WASM_LOCALS_PER_DEPTH_UNIT): it must get to STACK_LIMIT before
 * (\`counted\` in JS_CallInternal). */
static no_inline JSValue js_jit_run(JSFunctionBytecode *b, JSStackFrame *sf,
                                    int argc, JSValueConst *argv, JSValue *buf)
{
    if (b->jit_state == 1 && unlikely(chronolog_jit_general)) {
        b->jit_state = 0; /* compiled before Ctrl-C had to stop it */
        return JS_UNINITIALIZED;
    }
    if (b->jit_state == 1) {
        ((JSJitEntry)b->jit_entry)(b->realm, vc(&sf->cur_func), vc(&sf->jit_this), argc, argv, &sf->jit_ret);
        if (JS_VALUE_GET_TAG(sf->jit_ret) != JS_TAG_UNINITIALIZED)
            return sf->jit_ret;
        if (js_jit_gave_up(b, sf, argc, argv))
            return JS_UNINITIALIZED;
    }
    sf->arg_buf = (JSValue *)argv;
    sf->var_buf = buf; /* as long as the variables and the stack: arguments of calls go through it */
    sf->var_refs = NULL;
    sf->var_ref_count = 0;
    sf->cur_gc_obj = NULL;
    sf->cur_sp = NULL;
    sf->cur_pc = b->byte_code_buf;
    sf->prev_frame = b->realm->rt->current_stack_frame;
    b->realm->rt->current_stack_frame = sf;
    ((JSJitEntry)b->jit_entry)(b->realm, vc(&sf->cur_func), vc(&sf->jit_this), argc, argv, &sf->jit_ret);
    if (unlikely(JS_IsException(sf->jit_ret)))
        js_jit_backtrace(b->realm);
    b->realm->rt->current_stack_frame = sf->prev_frame;
    return sf->jit_ret;
}
#endif
static JSValue JS_CallInternal(JSContext *caller_ctx, JSValueConst func_obj,`)
change('    int opcode, arg_allocated_size, i;\n', '    int opcode, arg_allocated_size, i;\n    uint32_t osr_backedges = 0;\n')
change('    int i;\n\n    if (b->byte_code_buf)\n        free_bytecode_atoms(rt, b->byte_code_buf, b->byte_code_len, true);\n', `    int i;

#ifndef EMIT_BYTECODE
    chronolog_jit_osr_forget(b);
#endif
    if (b->byte_code_buf)
        free_bytecode_atoms(rt, b->byte_code_buf, b->byte_code_len, true);
`)
change('    local_buf = alloca(alloca_size);\n    if (unlikely(arg_allocated_size)) {', `    local_buf = alloca(alloca_size);
    /* a share of the stack for the frames of a compiled call; an interpreted one takes the same, so that
       a program nests as deep either way */
    char counted[32];
    __asm__ volatile("" : : "r"(counted) : "memory");
#ifndef EMIT_BYTECODE
    if (likely(!(flags & (JS_CALL_FLAG_CONSTRUCTOR | JS_CALL_FLAG_GENERATOR | JS_CALL_FLAG_NO_JIT)))
        && likely(b->func_kind == JS_FUNC_NORMAL)) {
        if (b->jit_state == 0 && chronolog_jit_enabled) {
            JSStackFrame *caller = rt->current_stack_frame;
            b->jit_calls++;
            b->jit_loops += caller && JS_VALUE_GET_TAG(caller->cur_func) == JS_TAG_OBJECT && JS_VALUE_GET_OBJ(caller->cur_func) == p;
            if (unlikely(b->jit_tried ? b->jit_loops >= JS_JIT_DUE_LOOPS_GENERAL : b->jit_calls / 4 + (uint64_t)b->jit_loops >= JS_JIT_DUE_LOOPS)
                || unlikely(chronolog_jit_eager))
                js_jit_warm(b, func_obj, argc, argv);
        }
        if (b->jit_state & 1) {
            sf->jit_this = unsafe_unconst(this_obj);
            ret_val = js_jit_run(b, sf, argc, argv, local_buf);
            if (likely(JS_VALUE_GET_TAG(ret_val) != JS_TAG_UNINITIALIZED))
                return ret_val;
        }
    }
#endif
    if (unlikely(arg_allocated_size)) {`)

text += `
#ifndef EMIT_BYTECODE
typedef struct JSJitBytecodeInfo {
    const uint8_t *byte_code_buf;
    int byte_code_len;
    uint16_t arg_count;
    uint16_t var_count;
    uint16_t stack_size;
    uint16_t var_ref_count;
    uint16_t closure_var_count;
    int cpool_count;
    uint8_t is_strict_mode;
    uint8_t func_kind;
    uint8_t has_simple_parameter_list;
    uint8_t arguments_allowed;
    uint8_t super_allowed;
    uint8_t need_home_object;
    JSAtom func_name;
    JSAtom filename;
    const char *source;
    int source_len;
    void *bc_ptr;
} JSJitBytecodeInfo;

int js_jit_inspect_fn(JSContext *ctx, JSValueConst func_obj, JSJitBytecodeInfo *out) {
    (void)ctx;
    if (JS_VALUE_GET_TAG(func_obj) != JS_TAG_OBJECT) return 0;
    JSObject *p = JS_VALUE_GET_OBJ(func_obj);
    if (p->class_id != JS_CLASS_BYTECODE_FUNCTION) return 0;
    JSFunctionBytecode *b = p->u.func.function_bytecode;
    if (!b) return 0;
    out->byte_code_buf = b->byte_code_buf;
    out->byte_code_len = b->byte_code_len;
    out->arg_count = b->arg_count;
    out->var_count = b->var_count;
    out->stack_size = b->stack_size;
    out->var_ref_count = b->var_ref_count;
    out->closure_var_count = b->closure_var_count;
    out->cpool_count = b->cpool_count;
    out->is_strict_mode = b->is_strict_mode;
    out->func_kind = b->func_kind;
    out->has_simple_parameter_list = b->has_simple_parameter_list;
    out->arguments_allowed = b->arguments_allowed;
    out->super_allowed = b->super_allowed;
    out->need_home_object = b->need_home_object;
    out->func_name = b->func_name;
    out->filename = b->filename;
    out->source = b->source;
    out->source_len = b->source_len;
    out->bc_ptr = b;
    return 1;
}

void js_jit_set_entry(void *bc_ptr, void *entry, uint8_t state) {
    JSFunctionBytecode *b = (JSFunctionBytecode *)bc_ptr;
    b->jit_entry = entry;
    b->jit_state = state;
}

int js_jit_is_internal_bc(JSContext *ctx, void *bc_ptr) {
    JSFunctionBytecode *b = (JSFunctionBytecode *)bc_ptr;
    if (!b || b->func_kind != JS_FUNC_NORMAL || b->byte_code_len < 2 || b->byte_code_len > 8192)
        return 1;
    if (b->filename != JS_ATOM_NULL) {
        const char *fn = JS_AtomToCString(ctx, b->filename);
        int skip = fn && strncmp(fn, "node:", 5) == 0;
        if (fn) JS_FreeCString(ctx, fn);
        if (skip) return 1;
    }
    return 0;
}

JSValue js_jit_call_no_jit(JSContext *ctx, JSValueConst func_obj, JSValueConst this_obj,
                           int argc, JSValueConst *argv) {
    return JS_CallInternal(ctx, func_obj, this_obj, JS_UNDEFINED, argc, argv, JS_CALL_FLAG_NO_JIT);
}

__attribute__((export_name("jit_js_call")))
JSValue jit_js_call(JSContext *ctx, JSValue func, JSValue this_val, int32_t argc, JSValue *argv) {
    JSValue ret = JS_CallInternal(ctx, func, this_val, JS_UNDEFINED, argc, vc(argv), 0);
    JS_FreeValue(ctx, func);
    JS_FreeValue(ctx, this_val);
    for (int32_t i = 0; i < argc; i++) JS_FreeValue(ctx, argv[i]);
    return ret;
}

__attribute__((export_name("jit_js_call_ctor")))
JSValue jit_js_call_ctor(JSContext *ctx, JSValue func, JSValue new_target, int32_t argc, JSValue *argv) {
    JSValue ret = JS_CallConstructorInternal(ctx, func, new_target, argc, vc(argv), 0);
    JS_FreeValue(ctx, func);
    JS_FreeValue(ctx, new_target);
    for (int32_t i = 0; i < argc; i++) JS_FreeValue(ctx, argv[i]);
    return ret;
}

/* Operators that take two operands leave them where they are when they throw: the interpreter frees its whole stack then. */
static JSValue js_jit_result(JSContext *ctx, JSValue *ops, int failed) {
    if (!failed) return ops[0];
    JS_FreeValue(ctx, ops[0]);
    JS_FreeValue(ctx, ops[1]);
    return JS_EXCEPTION;
}

__attribute__((export_name("jit_js_delete")))
JSValue jit_js_delete(JSContext *ctx, JSValue obj, JSValue key) {
    JSValue *ops = ctx->rt->current_stack_frame->var_buf;
    ops[0] = obj;
    ops[1] = key;
    return js_jit_result(ctx, ops, js_operator_delete(ctx, ops + 2));
}

__attribute__((export_name("jit_js_define_array_el")))
int jit_js_define_array_el(JSContext *ctx, JSValue arr, JSValue key, JSValue val) {
    int ret = JS_DefinePropertyValueValue(ctx, arr, js_dup(key), val, JS_PROP_C_W_E | JS_PROP_THROW);
    return ret < 0 ? -1 : 0;
}

__attribute__((export_name("jit_js_make_var_ref")))
int jit_js_make_var_ref(JSContext *ctx, JSAtom atom, JSValue *out_pair) {
    return JS_GetGlobalVarRef(ctx, atom, out_pair) ? -1 : 0;
}

__attribute__((export_name("jit_js_get_ref_value")))
JSValue jit_js_get_ref_value(JSContext *ctx, JSValue obj, JSValue key) {
    if (unlikely(JS_IsUndefined(obj))) {
        JSAtom atom = JS_ValueToAtom(ctx, key);
        if (atom != JS_ATOM_NULL) {
            JS_ThrowReferenceErrorNotDefined(ctx, atom);
            JS_FreeAtom(ctx, atom);
        }
        return JS_EXCEPTION;
    }
    return JS_GetPropertyValue(ctx, obj, js_dup(key));
}

__attribute__((export_name("jit_js_put_ref_value")))
int jit_js_put_ref_value(JSContext *ctx, JSValue obj, JSValue key, JSValue val, int is_strict) {
    int flags = is_strict ? JS_PROP_THROW : 0;
    if (unlikely(JS_IsUndefined(obj))) {
        if (is_strict) {
            JSAtom atom = JS_ValueToAtom(ctx, key);
            if (atom != JS_ATOM_NULL) {
                JS_ThrowReferenceErrorNotDefined(ctx, atom);
                JS_FreeAtom(ctx, atom);
            }
            JS_FreeValue(ctx, key);
            JS_FreeValue(ctx, val);
            return -1;
        } else {
            obj = js_dup(ctx->global_obj);
        }
    } else if (is_strict) {
        flags |= JS_PROP_NO_ADD;
    }
    int ret = JS_SetPropertyValue(ctx, obj, key, val, flags);
    JS_FreeValue(ctx, obj);
    return ret < 0 ? -1 : 0;
}

/* Fast OSR helpers: read/write plain own data-property global vars & stack/local slots */
__attribute__((export_name("js_jit_global_get_f64")))
int32_t js_jit_global_get_f64(JSContext *ctx, JSAtom atom, int32_t need_writable, double *out) {
    JSObject *objs[2] = { JS_VALUE_GET_OBJ(ctx->global_var_obj), JS_VALUE_GET_OBJ(ctx->global_obj) };
    for (int k = 0; k < 2; k++) {
        JSProperty *pr;
        JSShapeProperty *prs = find_own_property(&pr, objs[k], atom);
        if (!prs) continue;
        if ((prs->flags & JS_PROP_TMASK) != JS_PROP_NORMAL) return 0;
        if (need_writable && !(prs->flags & JS_PROP_WRITABLE)) return 0;
        JSValueConst v = pr->u.value;
        if (!JS_IsNumber(v)) return 0;
        return JS_ToFloat64(ctx, out, v) == 0 ? 1 : 0;
    }
    return 0;
}

__attribute__((export_name("js_jit_global_set_f64")))
void js_jit_global_set_f64(JSContext *ctx, JSAtom atom, double v) {
    JS_SetGlobalVar(ctx, atom, JS_NewNumber(ctx, v), 0);
}

__attribute__((export_name("js_jit_cpool_f64")))
int32_t js_jit_cpool_f64(JSContext *ctx, const JSValueConst *fn, uint32_t idx, double *out) {
    JSFunctionBytecode *b = JS_VALUE_GET_OBJ(*fn)->u.func.function_bytecode;
    if (idx >= (uint32_t)b->cpool_count || !JS_IsNumber(b->cpool[idx])) return 0;
    return JS_ToFloat64(ctx, out, b->cpool[idx]) == 0 ? 1 : 0;
}

void js_jit_osr_enter_frame(JSContext *ctx, JSValue *scratch_buf, void *bc_ptr,
                            JSValue **saved_var_buf, uint8_t **saved_pc) {
    JSStackFrame *sf = ctx->rt->current_stack_frame;
    *saved_var_buf = sf->var_buf;
    *saved_pc = sf->cur_pc;
    sf->var_buf = scratch_buf;
    sf->cur_pc = ((JSFunctionBytecode *)bc_ptr)->byte_code_buf;
}

void js_jit_osr_leave_frame(JSContext *ctx, JSValue *saved_var_buf, uint8_t *saved_pc, int restore_pc) {
    JSStackFrame *sf = ctx->rt->current_stack_frame;
    sf->var_buf = saved_var_buf;
    if (restore_pc) sf->cur_pc = saved_pc;
}

/* No stack trace is made (nor \`Error.prepareStackTrace\` called) for what is thrown while compiling. */
int js_jit_quiet(JSContext *ctx, int quiet) {
    int was = ctx->rt->in_build_stack_trace;
    ctx->rt->in_build_stack_trace = quiet != 0;
    return was;
}

/* How many calls of \`func_obj\` inside each other surely fit in what is left of the stack. */
int js_jit_depth_room_raw(JSContext *ctx, JSValueConst func_obj) {
    JSFunctionBytecode *b = JS_VALUE_GET_OBJ(func_obj)->u.func.function_bytecode;
    uintptr_t sp = js_get_stack_pointer(), limit = ctx->rt->stack_limit;
    if (sp <= limit) return 0;
    return (int)((sp - limit) / (1024 + sizeof(JSValue) * (b->arg_count + b->var_count + b->stack_size)));
}

/* 1 and the value (not a reference of its own) of an own data property, 0 if there is none, -1 for any other. */
static int js_jit_peek(JSContext *ctx, JSObject *p, JSAtom atom, JSValue *out) {
    JSProperty *pr;
    JSShapeProperty *prs = find_own_property(&pr, p, atom);
    if (!prs) return 0;
    if ((prs->flags & JS_PROP_TMASK) == JS_PROP_AUTOINIT) {
        if (JS_AutoInitProperty(ctx, p, atom, pr, prs)) {
            JS_FreeValue(ctx, JS_GetException(ctx));
            return -1;
        }
        prs = find_own_property(&pr, p, atom);
        if (!prs) return -1;
    }
    if (prs->flags & JS_PROP_TMASK) return -1;
    *out = pr->u.value;
    return 1;
}

/* What the free name \`name\` stands for in \`func_obj\` now, if that can be told without side effects. */
static int js_jit_resolve(JSContext *ctx, JSValueConst func_obj, JSAtom name, JSValue *out) {
    JSObject *p = JS_VALUE_GET_OBJ(func_obj);
    JSFunctionBytecode *b = p->u.func.function_bytecode;
    for (int i = 0; b->vardefs && i < b->var_count; i++) {
        JSVarDef *vd = &b->vardefs[b->arg_count + i];
        if (vd->var_name == name && vd->var_kind == JS_VAR_FUNCTION_NAME) { *out = unsafe_unconst(func_obj); return 1; }
    }
    for (int i = 0; i < b->closure_var_count; i++) {
        if (b->closure_var[i].var_name != name) continue;
        if (!p->u.func.var_refs[i]) return -1;
        *out = *p->u.func.var_refs[i]->pvalue;
        return 1;
    }
    int found = js_jit_peek(ctx, JS_VALUE_GET_OBJ(ctx->global_var_obj), name, out);
    return found ? found : js_jit_peek(ctx, JS_VALUE_GET_OBJ(ctx->global_obj), name, out);
}

/* Whether \`name\` (0: its own name) in \`func_obj\` still is the function \`expected\`. */
int js_jit_names_raw(JSContext *ctx, JSValueConst func_obj, JSAtom name, JSValueConst expected) {
    JSValue v;
    if (name == JS_ATOM_NULL) name = JS_VALUE_GET_OBJ(func_obj)->u.func.function_bytecode->func_name;
    return js_jit_resolve(ctx, func_obj, name, &v) == 1 && JS_VALUE_GET_TAG(v) == JS_TAG_OBJECT
        && JS_VALUE_GET_OBJ(v) == JS_VALUE_GET_OBJ(expected);
}

/* Whether \`Math\` in \`func_obj\` and the functions of it in \`used\` (bits, in the order below) are the built-in ones. */
int js_jit_math_raw(JSContext *ctx, JSValueConst func_obj, uint32_t used) {
    static const char *const names[] = { "sqrt", "abs", "floor", "ceil", "trunc", "clz32", "imul", "min", "max" };
    static struct { JSAtom atom; const JSCFunctionListEntry *is; } known[countof(names)];
    static JSAtom math;
    JSValue v, f;
    if (!math) {
        for (uint32_t i = 0; i < countof(names); i++) {
            known[i].atom = JS_NewAtom(ctx, names[i]);
            for (uint32_t k = 0; k < countof(js_math_funcs); k++)
                if (!strcmp(js_math_funcs[k].name, names[i])) known[i].is = &js_math_funcs[k];
        }
        math = JS_NewAtom(ctx, "Math");
    }
    if (js_jit_resolve(ctx, func_obj, math, &v) != 1 || JS_VALUE_GET_TAG(v) != JS_TAG_OBJECT) return 0;
    for (uint32_t i = 0; i < countof(names); i++) {
        if (!(used & 1u << i)) continue;
        if (js_jit_peek(ctx, JS_VALUE_GET_OBJ(v), known[i].atom, &f) != 1 || JS_VALUE_GET_TAG(f) != JS_TAG_OBJECT) return 0;
        JSObject *p = JS_VALUE_GET_OBJ(f);
        if (p->class_id != JS_CLASS_C_FUNCTION || p->u.cfunc.c_function.generic != known[i].is->u.func.cfunc.generic
            || p->u.cfunc.magic != known[i].is->magic) return 0;
    }
    return 1;
}

/* A number for what lib/jit.js finds under the names of the language it uses: it is JavaScript too, and
 * would do what a program put there. Properties added to these objects do not count, but on Object.prototype. */
static uint64_t js_jit_builtins(JSContext *ctx)
{
    static const uint8_t protos[] = {
        JS_CLASS_OBJECT, JS_CLASS_ARRAY, JS_CLASS_STRING, JS_CLASS_NUMBER, JS_CLASS_REGEXP, JS_CLASS_MAP, JS_CLASS_SET,
        JS_CLASS_ERROR, JS_CLASS_DATAVIEW, JS_CLASS_ARRAY_BUFFER, JS_CLASS_UINT8_ARRAY, JS_CLASS_INT32_ARRAY, JS_CLASS_FLOAT64_ARRAY,
        JS_CLASS_ITERATOR, JS_CLASS_MAP_ITERATOR, JS_CLASS_SET_ITERATOR, JS_CLASS_ARRAY_ITERATOR, JS_CLASS_STRING_ITERATOR,
    };
    static const char *const names[] = {
        "Object", "Array", "Number", "Math", "JSON", "Function", "Map", "Set", "Error", "TypeError", "BigInt", "DataView",
        "ArrayBuffer", "Uint8Array", "Int32Array", "Float64Array",
    };
    enum { PROTOS = countof(protos) + 2, ALL = PROTOS + countof(names) };
    static int counts[ALL];
    uint64_t sum = 0;
    for (int i = 0; i < ALL; i++) {
        JSValue v;
        if (i < (int)countof(protos)) {
            v = ctx->class_proto[protos[i]];
        } else if (i < PROTOS) {
            v = i == PROTOS - 1 ? ctx->function_proto : JS_UNDEFINED;
            JSObject *typed = JS_VALUE_GET_OBJ(ctx->class_proto[JS_CLASS_UINT8_ARRAY])->shape->proto;
            if (JS_IsUndefined(v) && typed) v = JS_MKPTR(JS_TAG_OBJECT, typed);
        } else {
            JSAtom atom = JS_NewAtom(ctx, names[i - PROTOS]);
            int found = js_jit_peek(ctx, JS_VALUE_GET_OBJ(ctx->global_var_obj), atom, &v);
            if (!found) found = js_jit_peek(ctx, JS_VALUE_GET_OBJ(ctx->global_obj), atom, &v);
            JS_FreeAtom(ctx, atom);
            if (found != 1) return 0;
        }
        if (JS_VALUE_GET_TAG(v) != JS_TAG_OBJECT) return 0;
        JSObject *p = JS_VALUE_GET_OBJ(v);
        JSShape *sh = p->shape;
        if (!counts[i] || i == 0) counts[i] = sh->prop_count;
        if (sh->prop_count < counts[i]) return 0;
        sum = (sum ^ (uintptr_t)p) * 0x100000001b3;
        sum = (sum ^ (uintptr_t)sh->proto) * 0x100000001b3;
        for (int k = 0; k < counts[i]; k++) {
            JSShapeProperty *prs = &get_shape_prop(sh)[k];
            JSProperty *pr = &p->prop[k];
            uint32_t is = 0;
            if ((prs->flags & JS_PROP_TMASK) == JS_PROP_GETSET) {
                is = (uintptr_t)pr->u.getset.getter;
            } else if ((prs->flags & JS_PROP_TMASK) == JS_PROP_AUTOINIT) {
                /* the function it is when somebody first asks for it */
                const JSCFunctionListEntry *e = pr->u.init.opaque;
                if (js_autoinit_get_id(pr) == JS_AUTOINIT_ID_PROP && e->def_type == JS_DEF_CFUNC)
                    is = (uintptr_t)e->u.func.cfunc.generic * 31 + e->magic;
            } else if (JS_VALUE_GET_TAG(pr->u.value) == JS_TAG_OBJECT) {
                JSObject *f = JS_VALUE_GET_OBJ(pr->u.value);
                if (f->class_id == JS_CLASS_C_FUNCTION) is = (uintptr_t)f->u.cfunc.c_function.generic * 31 + f->u.cfunc.magic;
                else if (f->class_id != JS_CLASS_OBJECT) is = (uintptr_t)f;
            }
            sum = (sum ^ prs->atom) * 0x100000001b3;
            sum = (sum ^ is) * 0x100000001b3;
        }
    }
    return sum;
}

/* Whether they are what they were at the first call, which is before the program runs, in the realm of that call. */
int js_jit_builtins_raw(JSContext *ctx) {
    static uint64_t first;
    static JSContext *realm;
    if (!realm) realm = ctx;
    if (!realm->std_array_prototype) return 0; /* it has elements */
    uint64_t now = js_jit_builtins(realm);
    if (!first) first = now;
    return now && now == first;
}

/* Whether nothing but a store in compiled code can change what it was given of this typed array. */
int js_jit_steady_raw(JSValueConst obj) {
    JSArrayBuffer *abuf = JS_VALUE_GET_OBJ(obj)->u.typed_array->buffer->u.array_buffer;
    return !array_buffer_is_resizable(abuf) && !abuf->immutable && !abuf->detached;
}

/* Whether \`length\` of this typed array is the built-in getter's. */
int js_jit_length_raw(JSValueConst obj) {
    for (JSObject *p = JS_VALUE_GET_OBJ(obj); p && p->class_id != JS_CLASS_PROXY; p = p->shape->proto) {
        JSProperty *pr;
        JSShapeProperty *prs = find_own_property(&pr, p, JS_ATOM_length);
        if (!prs) continue;
        if ((prs->flags & JS_PROP_TMASK) != JS_PROP_GETSET || !pr->u.getset.getter) return 0;
        JSObject *g = pr->u.getset.getter;
        return g->class_id == JS_CLASS_C_FUNCTION && g->u.cfunc.c_function.getter == js_typed_array_get_length;
    }
    return 0;
}

JSValue js_jit_closure_names_raw(JSContext *ctx, JSValueConst func_obj) {
    JSFunctionBytecode *b = JS_VALUE_GET_OBJ(func_obj)->u.func.function_bytecode;
    JSValue names = JS_NewArray(ctx);
    for (int i = 0; i < b->closure_var_count; i++)
        JS_SetPropertyUint32(ctx, names, i, JS_AtomToString(ctx, b->closure_var[i].var_name));
    return names;
}

__attribute__((export_name("jit_js_throw_uninit")))
void js_jit_throw_uninit_raw(JSContext *ctx, JSValueConst func_obj, int idx) {
    JS_ThrowReferenceErrorUninitialized2(ctx, JS_VALUE_GET_OBJ(func_obj)->u.func.function_bytecode, idx, false);
}

__attribute__((export_name("jit_js_to_numeric")))
JSValue js_jit_to_numeric_raw(JSContext *ctx, JSValue v) {
    return JS_ToNumericFree(ctx, v);
}

__attribute__((export_name("jit_js_poll_interrupts")))
int js_jit_poll_interrupts_raw(JSContext *ctx) {
    return js_poll_interrupts(ctx) ? 1 : 0;
}

__attribute__((export_name("jit_js_get_cpool")))
JSValue js_jit_get_cpool_val(JSContext *ctx, JSValueConst func_obj, uint32_t idx) {
    JSObject *p = JS_VALUE_GET_OBJ(func_obj);
    JSFunctionBytecode *b = p->u.func.function_bytecode;
    if (idx >= (uint32_t)b->cpool_count) return JS_UNDEFINED;
    return JS_DupValue(ctx, b->cpool[idx]);
}

__attribute__((export_name("jit_js_get_var_ref")))
JSValue js_jit_get_var_ref_val(JSContext *ctx, JSValueConst func_obj, uint32_t idx) {
    JSObject *p = JS_VALUE_GET_OBJ(func_obj);
    return JS_DupValue(ctx, *p->u.func.var_refs[idx]->pvalue);
}

__attribute__((export_name("jit_js_set_var_ref")))
void js_jit_set_var_ref_val(JSContext *ctx, JSValueConst func_obj, uint32_t idx, JSValue val) {
    JSObject *p = JS_VALUE_GET_OBJ(func_obj);
    set_value(ctx, p->u.func.var_refs[idx]->pvalue, val);
}

__attribute__((export_name("jit_js_get_global_atom")))
JSValue js_jit_get_global_atom_raw(JSContext *ctx, JSAtom atom, int flag) {
    return JS_GetGlobalVar(ctx, atom, flag);
}

__attribute__((export_name("jit_js_set_global_atom")))
int js_jit_set_global_atom_raw(JSContext *ctx, JSAtom atom, JSValue val, int flag) {
    return JS_SetGlobalVar(ctx, atom, val, flag);
}

__attribute__((export_name("jit_js_push_this")))
JSValue js_jit_push_this_raw(JSContext *ctx, JSValueConst this_obj, int is_strict) {
    if (!is_strict) {
        uint32_t tag = JS_VALUE_GET_TAG(this_obj);
        if (tag == JS_TAG_OBJECT) return JS_DupValue(ctx, this_obj);
        if (tag == JS_TAG_NULL || tag == JS_TAG_UNDEFINED) return JS_DupValue(ctx, ctx->global_obj);
        return JS_ToObject(ctx, this_obj);
    }
    return JS_DupValue(ctx, this_obj);
}

/* Two values on what is the stack of the interpreted function (js_jit_run). */
static JSValue *js_jit_operands(JSContext *ctx, JSValue a, JSValue b) {
    JSValue *ops = ctx->rt->current_stack_frame->var_buf;
    ops[0] = a;
    ops[1] = b;
    return ops;
}

__attribute__((export_name("jit_js_add")))
JSValue js_jit_op_add_raw(JSContext *ctx, JSValue a, JSValue b) {
    JSValue *ops = js_jit_operands(ctx, a, b);
    if (js_add_slow(ctx, ops + 2)) return JS_EXCEPTION;
    return ops[0];
}

__attribute__((export_name("jit_js_arith")))
JSValue js_jit_op_arith_raw(JSContext *ctx, JSValue a, JSValue b, int op) {
    JSValue *ops = js_jit_operands(ctx, a, b);
    if (js_binary_arith_slow(ctx, ops + 2, op)) return JS_EXCEPTION;
    return ops[0];
}

__attribute__((export_name("jit_js_logic")))
JSValue js_jit_op_logic_raw(JSContext *ctx, JSValue a, JSValue b, int op) {
    JSValue *ops = js_jit_operands(ctx, a, b);
    if (op == OP_shr ? js_shr_slow(ctx, ops + 2) : js_binary_logic_slow(ctx, ops + 2, op)) return JS_EXCEPTION;
    return ops[0];
}

__attribute__((export_name("jit_js_rel")))
JSValue js_jit_op_rel_raw(JSContext *ctx, JSValue a, JSValue b, int op) {
    JSValue *ops = js_jit_operands(ctx, a, b);
    if (js_relational_slow(ctx, ops + 2, op)) return JS_EXCEPTION;
    return ops[0];
}

__attribute__((export_name("jit_js_eq")))
JSValue js_jit_op_eq_raw(JSContext *ctx, JSValue a, JSValue b, int is_neq) {
    JSValue *ops = js_jit_operands(ctx, a, b);
    if (js_eq_slow(ctx, ops + 2, is_neq)) return JS_EXCEPTION;
    return ops[0];
}

__attribute__((export_name("jit_js_strict_eq")))
JSValue js_jit_op_strict_eq_raw(JSContext *ctx, JSValue a, JSValue b, int is_neq) {
    bool r = js_strict_eq(ctx, a, b);
    JS_FreeValue(ctx, a);
    JS_FreeValue(ctx, b);
    return js_bool(r ^ (is_neq != 0));
}

__attribute__((export_name("jit_js_unary")))
JSValue js_jit_op_unary_raw(JSContext *ctx, JSValue a, int op) {
    JSValue *ops = ctx->rt->current_stack_frame->var_buf; /* perhaps no longer than one value */
    ops[0] = a;
    if (op == OP_not) {
        if (js_not_slow(ctx, ops + 1)) return JS_EXCEPTION;
        return ops[0];
    }
    if (op == OP_typeof) {
        JSAtom atom = js_operator_typeof(ctx, a);
        JS_FreeValue(ctx, a);
        return JS_AtomToString(ctx, atom);
    }
    if (js_unary_arith_slow(ctx, ops + 1, op)) return JS_EXCEPTION;
    return ops[0];
}

__attribute__((export_name("jit_js_in")))
JSValue js_jit_op_in_raw(JSContext *ctx, JSValue a, JSValue b) {
    JSValue *ops = js_jit_operands(ctx, a, b);
    return js_jit_result(ctx, ops, js_operator_in(ctx, ops + 2));
}

__attribute__((export_name("jit_js_instanceof")))
JSValue js_jit_op_instanceof_raw(JSContext *ctx, JSValue a, JSValue b) {
    JSValue *ops = js_jit_operands(ctx, a, b);
    return js_jit_result(ctx, ops, js_operator_instanceof(ctx, ops + 2));
}

__attribute__((export_name("jit_js_to_bool")))
int js_jit_to_bool_free_raw(JSContext *ctx, JSValue a) {
    return JS_ToBoolFree(ctx, a);
}

__attribute__((export_name("jit_js_get_prop_atom")))
JSValue js_jit_get_prop_atom_raw(JSContext *ctx, JSValue obj, JSAtom atom, int keep_obj) {
    JSValue val = JS_GetPropertyInternal(ctx, obj, atom, obj, false);
    if (!keep_obj) JS_FreeValue(ctx, obj);
    return val;
}

__attribute__((export_name("jit_js_set_prop_atom")))
int js_jit_set_prop_atom_raw(JSContext *ctx, JSValue obj, JSValue val, JSAtom atom, int is_strict) {
    int ret = JS_SetPropertyInternal2(ctx, obj, atom, val, obj, is_strict ? JS_PROP_THROW : 0);
    JS_FreeValue(ctx, obj);
    return ret < 0 ? -1 : 0;
}

__attribute__((export_name("jit_js_define_prop_atom")))
int js_jit_define_prop_atom_raw(JSContext *ctx, JSValue obj, JSValue val, JSAtom atom) {
    int ret = JS_DefinePropertyValue(ctx, obj, atom, val, JS_PROP_C_W_E | JS_PROP_THROW);
    return ret < 0 ? -1 : 0;
}

__attribute__((export_name("jit_js_get_elem")))
JSValue js_jit_get_elem_raw(JSContext *ctx, JSValue obj, JSValue key, int keep_obj) {
    JSValue val = JS_GetPropertyValue(ctx, obj, key);
    if (!keep_obj) JS_FreeValue(ctx, obj);
    return val;
}

__attribute__((export_name("jit_js_set_elem")))
int js_jit_set_elem_raw(JSContext *ctx, JSValue obj, JSValue key, JSValue val, int is_strict) {
    int ret = JS_SetPropertyValue(ctx, obj, key, val, is_strict ? JS_PROP_THROW : 0);
    JS_FreeValue(ctx, obj);
    return ret < 0 ? -1 : 0;
}

__attribute__((export_name("jit_js_get_length")))
JSValue js_jit_get_length_raw(JSContext *ctx, JSValue obj) {
    JSValue val = JS_GetPropertyInternal(ctx, obj, JS_ATOM_length, obj, false);
    JS_FreeValue(ctx, obj);
    return val;
}

__attribute__((export_name("jit_js_new_arr")))
JSValue js_jit_new_arr_raw(JSContext *ctx, int argc, JSValue *argv) {
    return JS_NewArrayFrom(ctx, argc, argv);
}

__attribute__((export_name("jit_js_empty_str")))
JSValue js_jit_empty_str_raw(JSContext *ctx) {
    return js_empty_string(ctx->rt);
}

__attribute__((export_name("jit_js_atom_val")))
JSValue js_jit_atom_val_raw(JSContext *ctx, JSAtom atom) {
    return JS_AtomToValue(ctx, atom);
}

JSValue js_jit_opcode_table(JSContext *ctx) {
    static const struct { const char *name; uint8_t size; uint8_t fmt; } tab[] = {
#define DEF(id, size, n_pop, n_push, f) { #id, size, OP_FMT_ ## f },
#define def(id, size, n_pop, n_push, f)
#include "quickjs-opcode.h"
    };
    JSValue arr = JS_NewArray(ctx);
    for (uint32_t i = 0; i < (uint32_t)(sizeof tab / sizeof tab[0]); i++) {
        JSValue row = JS_NewArray(ctx);
        JS_SetPropertyUint32(ctx, row, 0, JS_NewString(ctx, tab[i].name));
        JS_SetPropertyUint32(ctx, row, 1, JS_NewInt32(ctx, tab[i].size));
        JS_SetPropertyUint32(ctx, row, 2, JS_NewInt32(ctx, tab[i].fmt));
        JS_SetPropertyUint32(ctx, arr, i, row);
    }
    return arr;
}
#endif
`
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
  START_C,
]

// The Node modules (lib/*.js): each a script whose value is its function. `core` runs at every
// start, the rest when first asked for.
const lib = readdirSync(LIB_DIR).filter(f => f.endsWith('.js')).sort()
const script = (file: string) => file === 'core.js' ? readFileSync(join(LIB_DIR, file), 'utf8')
  : `(function(module,exports,load,native,internal){${readFileSync(join(LIB_DIR, file), 'utf8')}\n})`
const literal = (text: string) => '"' + Buffer.from(text).toString('latin1').replace(/[^ !#->@-[\]-~]/g, c => '\\' + c.charCodeAt(0).toString(8).padStart(3, '0')) + '"'
const header = (text: string) => writeFileSync(join(CACHE_DIR, 'node-lib.h'), text)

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
function makeTableGrowable(bytes: Uint8Array): Uint8Array {
  let pos = 8
  const readU32 = () => { let v = 0, s = 0, b: number; do { b = bytes[pos++] ?? 0; v |= (b & 0x7f) << s; s += 7 } while (b & 0x80); return v }
  const encU32 = (n: number) => { const o: number[] = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b) } while (n); return o }
  const out = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]
  while (pos < bytes.length) {
    const id = bytes[pos++] ?? 0, size = readU32(), start = pos, end = pos + size
    if (id === 4) {
      const count = readU32(), body: number[] = [...encU32(count)]
      for (let i = 0; i < count; i++) {
        const reftype = bytes[pos++] ?? 0, flags = bytes[pos++] ?? 0, min = readU32()
        if (flags & 1) readU32() // drop fixed max so table can grow on dlopen
        body.push(reftype, flags & ~1, ...encU32(min))
      }
      out.push(id, ...encU32(body.length), ...body)
    } else {
      out.push(id, ...encU32(size))
      for (let k = start; k < end; k++) out.push(bytes[k] ?? 0)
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
if (!WebAssembly.validate(new Uint8Array(bytes))) throw new Error('Invalid QuickJS artifact')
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
