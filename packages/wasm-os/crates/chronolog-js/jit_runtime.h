/* SPDX-License-Identifier: MIT
 * Deterministic JavaScript-to-WebAssembly JIT bridge for `js.wasm`.
 *
 * `lib/jit.js` compiles eligible JS functions to LLVM `dylink.0` Wasm side modules
 * (`.so`), writes them to `/tmp/_jsjit_<sha256>.so`, and binds them here via the
 * host's `env.dlopen` / `env.dlsym`. Every side module is metered and compiled
 * natively by the host Wasm engine and preserved across checkpoints and forks.
 */
#ifndef CHRONOLOG_JS_JIT_RUNTIME_H
#define CHRONOLOG_JS_JIT_RUNTIME_H

#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include "quickjs.h"

#ifndef EMIT_BYTECODE

/* Dynamic linker imports provided by Chronolog's DynamicLinker (`WASI_DYNAMIC_LINKING.md`). */
__attribute__((import_module("env"), import_name("dlopen")))
extern void *chronolog_dlopen(const char *path, int flags);
__attribute__((import_module("env"), import_name("dlsym")))
extern void *chronolog_dlsym(void *handle, const char *name);
__attribute__((import_module("env"), import_name("dlclose")))
extern int chronolog_dlclose(void *handle);
__attribute__((import_module("env"), import_name("dlerror")))
extern const char *chronolog_dlerror(void);

typedef void (*JSJitEntry)(JSContext *ctx, JSValueConst *fallback, JSValueConst *this_val,
                           int argc, JSValueConst *argv, JSValue *ret_out);

/* --- Runtime helpers exported to compiled JS-to-Wasm side modules --- */

__attribute__((export_name("js_jit_arg_f64")))
int32_t js_jit_arg_f64(JSContext *ctx, const JSValueConst *argv, int32_t idx, double *out) {
    JSValueConst v = argv[idx];
    if (!JS_IsNumber(v)) return 0;
    return JS_ToFloat64(ctx, out, v) == 0 ? 1 : 0;
}

__attribute__((export_name("js_jit_arg_i32")))
int32_t js_jit_arg_i32(JSContext *ctx, const JSValueConst *argv, int32_t idx, int32_t *out) {
    JSValueConst v = argv[idx];
    if (!JS_IsNumber(v)) return 0;
    double d = 0.0;
    if (JS_ToFloat64(ctx, &d, v) != 0) return 0;
    int32_t i = (int32_t)d;
    if ((double)i != d) return 0;
    *out = i;
    return 1;
}

/* kind: 0=Uint8Array, 1=Int32Array, 2=Uint32Array, 3=Float32Array, 4=Float64Array */
__attribute__((export_name("js_jit_arg_typed")))
int32_t js_jit_arg_typed(JSContext *ctx, const JSValueConst *argv, int32_t idx, int32_t kind,
                         uint32_t *out_ptr, uint32_t *out_len) {
    JSValueConst v = argv[idx];
    JSTypedArrayEnum expected;
    size_t elem_size;
    switch (kind) {
        case 0: expected = JS_TYPED_ARRAY_UINT8; elem_size = 1; break;
        case 1: expected = JS_TYPED_ARRAY_INT32; elem_size = 4; break;
        case 2: expected = JS_TYPED_ARRAY_UINT32; elem_size = 4; break;
        case 3: expected = JS_TYPED_ARRAY_FLOAT32; elem_size = 4; break;
        case 4: expected = JS_TYPED_ARRAY_FLOAT64; elem_size = 8; break;
        default: return 0;
    }
    if (JS_GetTypedArrayType(v) != expected) return 0;
    size_t byte_off = 0, byte_len = 0, bytes_per_el = 0, total = 0;
    JSValue buf = JS_GetTypedArrayBuffer(ctx, v, &byte_off, &byte_len, &bytes_per_el);
    if (JS_IsException(buf)) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        return 0;
    }
    uint8_t *raw = JS_GetArrayBuffer(ctx, &total, buf);
    JS_FreeValue(ctx, buf);
    if (!raw || byte_off + byte_len > total) return 0;
    *out_ptr = (uint32_t)(uintptr_t)(raw + byte_off);
    *out_len = (uint32_t)(byte_len / elem_size);
    return 1;
}

__attribute__((export_name("js_jit_ret_f64")))
void js_jit_ret_f64(JSContext *ctx, double v, JSValue *out) {
    *out = JS_NewFloat64(ctx, v);
}

__attribute__((export_name("js_jit_ret_i32")))
void js_jit_ret_i32(JSContext *ctx, int32_t v, JSValue *out) {
    *out = JS_NewInt32(ctx, v);
}

__attribute__((export_name("js_jit_ret_bool")))
void js_jit_ret_bool(JSContext *ctx, int32_t v, JSValue *out) {
    *out = JS_NewBool(ctx, v != 0);
}

__attribute__((export_name("js_jit_ret_undef")))
void js_jit_ret_undef(JSValue *out) {
    *out = JS_UNDEFINED;
}

__attribute__((export_name("js_jit_fallback")))
void js_jit_fallback(JSContext *ctx, const JSValueConst *fn, const JSValueConst *this_val,
                     int32_t argc, JSValueConst *argv, JSValue *out) {
    *out = JS_Call(ctx, *fn, *this_val, argc, argv);
}

/* Native QuickJS C function trampoline calling the dlsym'd Wasm JIT entry directly. */
static JSValue js_jit_trampoline(JSContext *ctx, JSValueConst this_val, int argc,
                                 JSValueConst *argv, int magic, JSValue *func_data) {
    (void)magic;
    int32_t fn_slot = 0;
    JS_ToInt32(ctx, &fn_slot, func_data[1]);
    JSJitEntry entry = (JSJitEntry)(uintptr_t)(uint32_t)fn_slot;
    JSValue result = JS_UNDEFINED;
    entry(ctx, &func_data[0], &this_val, argc, argv, &result);
    return result;
}

/* host.jitBind(soPath, symName, origFn, arity) -> native JSCFunction calling the compiled Wasm entry */
static JSValue js_jit_bind(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 3) return JS_ThrowTypeError(ctx, "jitBind(path, sym, origFn, arity?) requires 3 args");
    const char *path = JS_ToCString(ctx, argv[0]);
    const char *sym = JS_ToCString(ctx, argv[1]);
    if (!path || !sym) {
        if (path) JS_FreeCString(ctx, path);
        if (sym) JS_FreeCString(ctx, sym);
        return JS_EXCEPTION;
    }
    int32_t arity = 0;
    if (argc >= 4) JS_ToInt32(ctx, &arity, argv[3]);

    void *handle = chronolog_dlopen(path, 1 /* RTLD_LAZY */);
    if (!handle) {
        const char *err = chronolog_dlerror();
        JSValue exc = JS_ThrowInternalError(ctx, "jit dlopen(%s): %s", path, err ? err : "failed");
        JS_FreeCString(ctx, path);
        JS_FreeCString(ctx, sym);
        return exc;
    }
    void *fn = chronolog_dlsym(handle, sym);
    JS_FreeCString(ctx, path);
    if (!fn) {
        const char *err = chronolog_dlerror();
        JSValue exc = JS_ThrowInternalError(ctx, "jit dlsym(%s): %s", sym, err ? err : "missing symbol");
        JS_FreeCString(ctx, sym);
        return exc;
    }
    JS_FreeCString(ctx, sym);

    JSValue data[2] = { argv[2], JS_NewInt32(ctx, (int32_t)(uintptr_t)fn) };
    JSValue wrapped = JS_NewCFunctionData(ctx, js_jit_trampoline, arity, 0, 2, data);
    JS_FreeValue(ctx, data[1]);
    return wrapped;
}

#else
static JSValue js_jit_bind(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    return JS_ThrowInternalError(ctx, "jit unavailable during bytecode emission");
}
#endif

#endif /* CHRONOLOG_JS_JIT_RUNTIME_H */
