/* SPDX-License-Identifier: MIT
 * Deterministic JavaScript-to-WebAssembly JIT bridge for `js.wasm`.
 *
 * Tier-up happens directly inside QuickJS-NG's `JS_CallInternal`, by the number of calls and loop rounds
 * (deterministic, zero source rewriting, 100% JS function identity preserved).
 * Compiled LLVM `dylink.0` Wasm side modules (`.so`) are written to `/tmp`, loaded via
 * `env.dlopen` / `env.dlsym` and removed again.
 */
#ifndef CHRONOLOG_JS_JIT_RUNTIME_H
#define CHRONOLOG_JS_JIT_RUNTIME_H

#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include "quickjs.h"

/* Set where Ctrl-C stops a script: general code asks for that in its loops, fast code does not. */
int chronolog_jit_general = 0;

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

/* Functions implemented inside quickjs.c (patched by build-quickjs-wasi.mjs). */
extern int js_jit_inspect_fn(JSContext *ctx, JSValueConst func_obj, JSJitBytecodeInfo *out);
extern void js_jit_set_entry(void *bc_ptr, void *entry, uint8_t state);
extern int js_jit_is_internal_bc(JSContext *ctx, void *bc_ptr);
extern JSValue js_jit_call_no_jit(JSContext *ctx, JSValueConst func_obj, JSValueConst this_obj,
                                  int argc, JSValueConst *argv);
extern int js_jit_quiet(JSContext *ctx, int quiet);
extern int js_jit_depth_room_raw(JSContext *ctx, JSValueConst func_obj);
extern int js_jit_names_raw(JSContext *ctx, JSValueConst func_obj, JSAtom name, JSValueConst expected);
extern int js_jit_math_raw(JSContext *ctx, JSValueConst func_obj, uint32_t used);
extern int js_jit_length_raw(JSValueConst obj);
extern int js_jit_steady_raw(JSValueConst obj);
extern int js_jit_builtins_raw(JSContext *ctx);
extern JSValue js_jit_closure_names_raw(JSContext *ctx, JSValueConst func_obj);
extern JSValue js_jit_opcode_table(JSContext *ctx);
extern void js_jit_osr_enter_frame(JSContext *ctx, JSValue *scratch_buf, void *bc_ptr,
                                   JSValue **saved_var_buf, uint8_t **saved_pc);
extern void js_jit_osr_leave_frame(JSContext *ctx, JSValue *saved_var_buf, uint8_t *saved_pc, int restore_pc);

/* Forward declaration of call_runtime in quickjs_main.c */
static JSValue call_runtime(JSContext *ctx, const char *method, int argc, JSValueConst *argv);
static JSValue runtime;

typedef void (*JSJitEntry)(JSContext *ctx, JSValueConst *func_ptr, JSValueConst *this_ptr,
                           int argc, JSValueConst *argv, JSValue *ret_out);
typedef int32_t (*JSJitOsrEntry)(JSContext *ctx, JSValueConst *func_ptr, JSValueConst *this_ptr,
                                 int32_t argc, JSValue *arg_buf, JSValue *var_buf,
                                 JSValue *scratch_buf, uint32_t *iters_out);

/* ON BY DEFAULT unless CHRONOLOG_JIT=0/false/off/no, CHRONOLOG_PROVING=1, or --no-jit */
int chronolog_jit_enabled = 1;
/* CHRONOLOG_JIT=eager: compile everything at its third call, for comparisons with the interpreter */
int chronolog_jit_eager = 0;
/* CHRONOLOG_PROVING=1: never invoke dlopen; run purely interpreted with zero warnings/errors */
static int chronolog_jit_proving = 0;
static int chronolog_jit_compiling = 0;

/* C-side OSR loop cache keyed by (bc_ptr, target_pc) */
#define JIT_OSR_CACHE_SIZE 128
typedef struct {
    void *bc_ptr;
    uint32_t target_pc;
    uint32_t exit_pc;
    JSJitOsrEntry entry;
    uint8_t state; /* 0=empty, 1=ready, 2=failed */
} JSJitOsrSlot;
static JSJitOsrSlot jit_osr_cache[JIT_OSR_CACHE_SIZE];
static int jit_osr_count = 0;
static int jit_osr_made = 0; /* also those whose function is gone */

static JSJitOsrSlot *jit_osr_find(void *bc_ptr, uint32_t target_pc) {
    for (int i = 0; i < jit_osr_count; i++) {
        if (jit_osr_cache[i].bc_ptr == bc_ptr && jit_osr_cache[i].target_pc == target_pc)
            return &jit_osr_cache[i];
    }
    return NULL;
}

static JSJitOsrSlot *jit_osr_alloc(void *bc_ptr, uint32_t target_pc) {
    JSJitOsrSlot *slot = jit_osr_find(bc_ptr, target_pc);
    if (slot) return slot;
    if (jit_osr_count >= JIT_OSR_CACHE_SIZE) return NULL;
    slot = &jit_osr_cache[jit_osr_count++];
    slot->bc_ptr = bc_ptr;
    slot->target_pc = target_pc;
    slot->exit_pc = 0;
    slot->entry = NULL;
    slot->state = 0;
    return slot;
}

/* The function with this bytecode is gone, and another one's can be put there. */
void chronolog_jit_osr_forget(void *bc_ptr) {
    for (int i = jit_osr_count; i-- > 0;) {
        if (jit_osr_cache[i].bc_ptr == bc_ptr) jit_osr_cache[i] = jit_osr_cache[--jit_osr_count];
    }
}

int chronolog_jit_try_osr(JSContext *ctx, JSValueConst *func_ptr, JSValueConst *this_ptr,
                          void *bc_ptr, uint32_t target_pc,
                          JSValue *arg_buf, int argc, JSValue *var_buf, JSValue *stack_buf,
                          uint32_t *exit_pc_out, uint32_t *iters_out) {
    if (chronolog_jit_compiling || !chronolog_jit_enabled || chronolog_jit_proving || JS_IsUndefined(runtime))
        return 0;
    JSJitOsrSlot *slot = jit_osr_find(bc_ptr, target_pc);
    if (!slot) {
        if (jit_osr_made >= JIT_OSR_CACHE_SIZE || jit_osr_count >= JIT_OSR_CACHE_SIZE) return 0;
        if (js_jit_is_internal_bc(ctx, bc_ptr) || !js_jit_builtins_raw(ctx)) {
            slot = jit_osr_alloc(bc_ptr, target_pc);
            if (slot) slot->state = 2;
            return 0;
        }
        chronolog_jit_compiling = 1;
        int was = js_jit_quiet(ctx, 1);
        JSValueConst args[3] = { *func_ptr, JS_NewUint32(ctx, target_pc), JS_NewBool(ctx, chronolog_jit_general != 0) };
        JSValue res = call_runtime(ctx, "jitCompileOsr", 3, args);
        int32_t ok = 0;
        if (JS_IsException(res)) JS_FreeValue(ctx, JS_GetException(ctx));
        else JS_ToInt32(ctx, &ok, res);
        JS_FreeValue(ctx, res);
        js_jit_quiet(ctx, was);
        chronolog_jit_compiling = 0;
        slot = jit_osr_find(bc_ptr, target_pc);
        if (!ok || !slot || slot->state != 1) {
            if (!slot) slot = jit_osr_alloc(bc_ptr, target_pc);
            if (slot && slot->state == 0) slot->state = 2;
            return 0;
        }
    }
    if (slot->state != 1 || !slot->entry) return 0;
    /* What the loop runs may free other functions, which moves the slots */
    JSJitOsrEntry entry = slot->entry;
    uint32_t exit_pc = slot->exit_pc;
    JSValue *saved_var_buf = NULL;
    uint8_t *saved_pc = NULL;
    js_jit_osr_enter_frame(ctx, stack_buf, bc_ptr, &saved_var_buf, &saved_pc);
    uint32_t iters = 0;
    int32_t rc = entry(ctx, func_ptr, this_ptr, argc, arg_buf, var_buf, stack_buf, &iters);
    js_jit_osr_leave_frame(ctx, saved_var_buf, saved_pc, rc >= 0);
    if (rc > 0) {
        *exit_pc_out = exit_pc;
        *iters_out = iters;
        return 1;
    }
    return rc < 0 ? -1 : 0;
}

void chronolog_jit_try_compile(JSContext *ctx, JSValueConst func_obj,
                               void *bc_ptr, int argc, JSValueConst *argv, int general) {
    if (chronolog_jit_compiling || !chronolog_jit_enabled || JS_IsUndefined(runtime)) return;
    if (chronolog_jit_general && !general) return;
    if (js_jit_is_internal_bc(ctx, bc_ptr) || !js_jit_builtins_raw(ctx)) {
        js_jit_set_entry(bc_ptr, NULL, 2);
        return;
    }
    chronolog_jit_compiling = 1;
    int was = js_jit_quiet(ctx, 1);
    /* Pass the argument types of this call so TypedArray/scalar kernels auto-specialize! */
    JSValue hints = JS_NewArray(ctx);
    int n = argc < 16 ? argc : 16;
    for (int i = 0; i < n; i++) {
        const char *tag = "any";
        if (JS_IsNumber(argv[i])) {
            tag = "f64";
        } else {
            JSTypedArrayEnum ta = JS_GetTypedArrayType(argv[i]);
            switch (ta) {
                case JS_TYPED_ARRAY_UINT8: tag = "Uint8Array"; break;
                case JS_TYPED_ARRAY_INT32: tag = "Int32Array"; break;
                case JS_TYPED_ARRAY_UINT32: tag = "Uint32Array"; break;
                case JS_TYPED_ARRAY_FLOAT32: tag = "Float32Array"; break;
                case JS_TYPED_ARRAY_FLOAT64: tag = "Float64Array"; break;
                default: break;
            }
        }
        JS_SetPropertyUint32(ctx, hints, (uint32_t)i, JS_NewString(ctx, tag));
    }
    JSValueConst args[3] = { func_obj, hints, JS_NewBool(ctx, general) };
    JSValue res = call_runtime(ctx, "jitCompile", 3, args);
    JS_FreeValue(ctx, hints);
    int32_t ok = 0;
    if (JS_IsException(res)) JS_FreeValue(ctx, JS_GetException(ctx));
    else JS_ToInt32(ctx, &ok, res);
    JS_FreeValue(ctx, res);
    if (!ok && general) js_jit_set_entry(bc_ptr, NULL, 2);
    js_jit_quiet(ctx, was);
    chronolog_jit_compiling = 0;
}

/* --- Tier 1 numeric / TypedArray runtime helpers exported to .so side modules --- */

__attribute__((export_name("js_jit_arg_f64")))
int32_t js_jit_arg_f64(JSContext *ctx, const JSValueConst *argv, int32_t idx, double *out) {
    JSValueConst v = argv[idx];
    if (!JS_IsNumber(v)) return 0;
    return JS_ToFloat64(ctx, out, v) == 0 ? 1 : 0;
}

__attribute__((export_name("js_jit_slot_set_f64")))
void js_jit_slot_set_f64(JSContext *ctx, JSValue *arr, int32_t idx, double v) {
    JS_FreeValue(ctx, arr[idx]);
    arr[idx] = JS_NewNumber(ctx, v);
}

/* kind: 0=Uint8Array, 1=Int32Array, 2=Uint32Array, 3=Float32Array, 4=Float64Array; +8: `length` is read too */
__attribute__((export_name("js_jit_arg_typed")))
int32_t js_jit_arg_typed(JSContext *ctx, const JSValueConst *argv, int32_t idx, int32_t kind,
                         uint32_t *out_ptr, uint32_t *out_len) {
    JSValueConst v = argv[idx];
    JSTypedArrayEnum expected;
    size_t elem_size;
    int reads_length = kind & 8;
    switch (kind & 7) {
        case 0: expected = JS_TYPED_ARRAY_UINT8; elem_size = 1; break;
        case 1: expected = JS_TYPED_ARRAY_INT32; elem_size = 4; break;
        case 2: expected = JS_TYPED_ARRAY_UINT32; elem_size = 4; break;
        case 3: expected = JS_TYPED_ARRAY_FLOAT32; elem_size = 4; break;
        case 4: expected = JS_TYPED_ARRAY_FLOAT64; elem_size = 8; break;
        default: return 0;
    }
    if (JS_GetTypedArrayType(v) != expected) return 0;
    if (!js_jit_steady_raw(v) || (reads_length && !js_jit_length_raw(v))) return 0;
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
    *out = JS_NewNumber(ctx, v);
}

__attribute__((export_name("js_jit_ret_bool")))
void js_jit_ret_bool(JSContext *ctx, int32_t v, JSValue *out) {
    *out = JS_NewBool(ctx, v != 0);
}

__attribute__((export_name("js_jit_ret_undef")))
void js_jit_ret_undef(JSValue *out) {
    *out = JS_UNDEFINED;
}

__attribute__((export_name("js_jit_depth_room")))
int32_t js_jit_depth_room(JSContext *ctx, const JSValueConst *fn) {
    return js_jit_depth_room_raw(ctx, *fn);
}

__attribute__((export_name("js_jit_names_itself")))
int32_t js_jit_names_itself(JSContext *ctx, const JSValueConst *fn) {
    return js_jit_names_raw(ctx, *fn, JS_ATOM_NULL, *fn);
}

__attribute__((export_name("js_jit_math")))
int32_t js_jit_math(JSContext *ctx, const JSValueConst *fn, uint32_t used) {
    return js_jit_math_raw(ctx, *fn, used);
}

__attribute__((export_name("js_jit_fmod")))
double js_jit_fmod(double a, double b) {
    return fmod(a, b);
}

/* What fast code stored, so that it can be taken back before the call is interpreted instead: the old
 * values of the first stores, then a copy of the whole array at its next one. */
#define JIT_UNDO_STORES 64
#define JIT_UNDO_COPIES 16
static struct { uint8_t *at; uint32_t bytes; uint8_t *copy; uint64_t old; } jit_undo[JIT_UNDO_STORES + JIT_UNDO_COPIES];
static int jit_undo_count, jit_undo_stores;

/* Before a store of `size` bytes at `at` in the array of `bytes` at `base`. 1: the array needs no more
 * of this. -1: there is no memory for a copy. */
__attribute__((export_name("js_jit_undo")))
int32_t js_jit_undo(uint8_t *at, uint32_t size, uint8_t *base, uint32_t bytes) {
    for (int i = 0; i < jit_undo_count; i++)
        if (jit_undo[i].copy && base >= jit_undo[i].at && base + bytes <= jit_undo[i].at + jit_undo[i].bytes) return 1;
    uint8_t *copy = NULL;
    if (jit_undo_stores == JIT_UNDO_STORES) {
        if (jit_undo_count == JIT_UNDO_STORES + JIT_UNDO_COPIES || !(copy = malloc(bytes))) return -1;
        memcpy(copy, base, bytes);
        at = base;
        size = bytes;
    } else {
        jit_undo_stores++;
        memcpy(&jit_undo[jit_undo_count].old, at, size);
    }
    jit_undo[jit_undo_count].at = at;
    jit_undo[jit_undo_count].bytes = size;
    jit_undo[jit_undo_count++].copy = copy;
    return copy != NULL;
}

/* At the end of the call: takes the stores back, latest first, or forgets them. */
__attribute__((export_name("js_jit_undo_end")))
void js_jit_undo_end(int32_t restore) {
    while (jit_undo_count) {
        jit_undo_count--;
        uint8_t *copy = jit_undo[jit_undo_count].copy;
        if (restore) memcpy(jit_undo[jit_undo_count].at, copy ? copy : (uint8_t *)&jit_undo[jit_undo_count].old, jit_undo[jit_undo_count].bytes);
        free(copy);
    }
    jit_undo_stores = 0;
}

/* --- Tier 2 General Dynamic QuickJS C-API Helpers exported to .so side modules --- */

__attribute__((export_name("jit_js_new_obj")))
JSValue jit_js_new_obj(JSContext *ctx) {
    return JS_NewObject(ctx);
}

__attribute__((export_name("jit_js_dup")))
JSValue jit_js_dup(JSContext *ctx, JSValue v) {
    return JS_DupValue(ctx, v);
}

__attribute__((export_name("jit_js_free")))
void jit_js_free(JSContext *ctx, JSValue v) {
    JS_FreeValue(ctx, v);
}

__attribute__((export_name("jit_js_throw")))
JSValue jit_js_throw(JSContext *ctx, JSValue val) {
    return JS_Throw(ctx, val);
}

__attribute__((export_name("jit_js_throw_no_property")))
void jit_js_throw_no_property(JSContext *ctx) {
    JS_ThrowTypeError(ctx, "value has no property");
}

__attribute__((export_name("jit_js_to_object")))
JSValue jit_js_to_object(JSContext *ctx, JSValue v) {
    if (JS_VALUE_GET_TAG(v) == JS_TAG_OBJECT) return v;
    JSValue res = JS_ToObject(ctx, v);
    JS_FreeValue(ctx, v);
    return res;
}

__attribute__((export_name("jit_js_to_propkey")))
JSValue jit_js_to_propkey(JSContext *ctx, JSValue v) {
    int tag = JS_VALUE_GET_TAG(v);
    if (tag == JS_TAG_INT || tag == JS_TAG_STRING || tag == JS_TAG_SYMBOL) return v;
    JSValue res = JS_ToPropertyKey(ctx, v);
    JS_FreeValue(ctx, v);
    return res;
}

__attribute__((export_name("jit_js_typeof_is")))
int32_t jit_js_typeof_is(JSContext *ctx, JSValue v, int32_t kind) {
    int res = kind == 0 ? JS_IsUndefined(v) : JS_IsFunction(ctx, v);
    JS_FreeValue(ctx, v);
    return res;
}

/* --- Native JS host bindings for lib/jit.js --- */

/* func_data: the function, its compiled code, and what that calls: [caller, name, function, ...] */
static JSValue js_jit_trampoline(JSContext *ctx, JSValueConst this_val, int argc,
                                 JSValueConst *argv, int magic, JSValue *func_data) {
    if (chronolog_jit_general) return JS_Call(ctx, func_data[0], this_val, argc, argv);
    for (int i = 0; i < magic; i += 3) {
        JSValue caller = JS_GetPropertyUint32(ctx, func_data[2], i), name = JS_GetPropertyUint32(ctx, func_data[2], i + 1),
            callee = JS_GetPropertyUint32(ctx, func_data[2], i + 2);
        JSAtom atom = JS_ValueToAtom(ctx, name);
        int same = js_jit_names_raw(ctx, caller, atom, callee);
        JS_FreeAtom(ctx, atom);
        JS_FreeValue(ctx, caller);
        JS_FreeValue(ctx, name);
        JS_FreeValue(ctx, callee);
        if (!same) return js_jit_call_no_jit(ctx, func_data[0], this_val, argc, argv);
    }
    int32_t fn_slot = 0;
    JS_ToInt32(ctx, &fn_slot, func_data[1]);
    JSJitEntry entry = (JSJitEntry)(uintptr_t)(uint32_t)fn_slot;
    JSValue result = JS_UNDEFINED;
    entry(ctx, &func_data[0], &this_val, argc, argv, &result);
    if (JS_IsUninitialized(result)) return js_jit_call_no_jit(ctx, func_data[0], this_val, argc, argv);
    return result;
}

/* host.jitBind(soPath, symName, origFn, arity, calls) -> wrapped JSCFunction (for explicit jit.compile) */
static JSValue js_jit_bind(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (chronolog_jit_proving) return JS_ThrowInternalError(ctx, "jit disabled during proving");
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

    int64_t calls = 0;
    if (argc >= 5 && JS_GetLength(ctx, argv[4], &calls)) return JS_EXCEPTION;
    JSValue data[3] = { argv[2], JS_NewInt32(ctx, (int32_t)(uintptr_t)fn), argc >= 5 ? argv[4] : JS_UNDEFINED };
    JSValue wrapped = JS_NewCFunctionData(ctx, js_jit_trampoline, arity, (int)calls, 3, data);
    JS_FreeValue(ctx, data[1]);
    return wrapped;
}

/* host.jitAttach(fn, soPath, symName, general) -> bool: binds compiled Wasm directly into JSFunctionBytecode */
static JSValue js_jit_attach(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 3 || chronolog_jit_proving) return JS_FALSE;
    JSJitBytecodeInfo info;
    if (!js_jit_inspect_fn(ctx, argv[0], &info)) return JS_FALSE;
    const char *path = JS_ToCString(ctx, argv[1]);
    const char *sym = JS_ToCString(ctx, argv[2]);
    if (!path || !sym) {
        if (path) JS_FreeCString(ctx, path);
        if (sym) JS_FreeCString(ctx, sym);
        return JS_FALSE;
    }
    void *handle = chronolog_dlopen(path, 1 /* RTLD_LAZY */);
    JS_FreeCString(ctx, path);
    if (!handle) {
        JS_FreeCString(ctx, sym);
        chronolog_jit_enabled = 0; /* dlopen unavailable: fall back silently to pure interpretation */
        return JS_FALSE;
    }
    void *entry = chronolog_dlsym(handle, sym);
    JS_FreeCString(ctx, sym);
    if (!entry) return JS_FALSE;
    js_jit_set_entry(info.bc_ptr, entry, argc > 3 && JS_ToBool(ctx, argv[3]) ? 3 : 1);
    return JS_TRUE;
}

/* host.jitAttachOsr(fn, targetPc, exitPc, soPath, symName) -> bool: registers compiled OSR loop kernel */
static JSValue js_jit_attach_osr(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 5 || chronolog_jit_proving) return JS_FALSE;
    JSJitBytecodeInfo info;
    if (!js_jit_inspect_fn(ctx, argv[0], &info)) return JS_FALSE;
    uint32_t target_pc = 0, exit_pc = 0;
    JS_ToUint32(ctx, &target_pc, argv[1]);
    JS_ToUint32(ctx, &exit_pc, argv[2]);
    const char *path = JS_ToCString(ctx, argv[3]);
    const char *sym = JS_ToCString(ctx, argv[4]);
    if (!path || !sym) {
        if (path) JS_FreeCString(ctx, path);
        if (sym) JS_FreeCString(ctx, sym);
        return JS_FALSE;
    }
    void *handle = chronolog_dlopen(path, 1 /* RTLD_LAZY */);
    JS_FreeCString(ctx, path);
    if (!handle) {
        JS_FreeCString(ctx, sym);
        chronolog_jit_enabled = 0;
        return JS_FALSE;
    }
    void *entry = chronolog_dlsym(handle, sym);
    JS_FreeCString(ctx, sym);
    if (!entry) return JS_FALSE;
    JSJitOsrSlot *slot = jit_osr_alloc(info.bc_ptr, target_pc);
    if (!slot) return JS_FALSE;
    slot->exit_pc = exit_pc;
    slot->entry = (JSJitOsrEntry)entry;
    slot->state = 1;
    jit_osr_made++;
    return JS_TRUE;
}

/* host.jitInspect(fn) -> { bytecode, argCount, varCount, stackSize, cpoolCount, closureVarCount, ... } | null */
static JSValue js_jit_inspect(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_NULL;
    JSJitBytecodeInfo info;
    if (!js_jit_builtins_raw(ctx) || !js_jit_inspect_fn(ctx, argv[0], &info)) return JS_NULL;
    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "bytecode", JS_NewArrayBufferCopy(ctx, info.byte_code_buf, (size_t)info.byte_code_len));
    JS_SetPropertyStr(ctx, obj, "argCount", JS_NewInt32(ctx, info.arg_count));
    JS_SetPropertyStr(ctx, obj, "varCount", JS_NewInt32(ctx, info.var_count));
    JS_SetPropertyStr(ctx, obj, "stackSize", JS_NewInt32(ctx, info.stack_size));
    JS_SetPropertyStr(ctx, obj, "varRefCount", JS_NewInt32(ctx, info.var_ref_count));
    JS_SetPropertyStr(ctx, obj, "closureVarCount", JS_NewInt32(ctx, info.closure_var_count));
    JS_SetPropertyStr(ctx, obj, "closureNames", js_jit_closure_names_raw(ctx, argv[0]));
    JS_SetPropertyStr(ctx, obj, "cpoolCount", JS_NewInt32(ctx, info.cpool_count));
    JS_SetPropertyStr(ctx, obj, "isStrict", JS_NewBool(ctx, info.is_strict_mode != 0));
    JS_SetPropertyStr(ctx, obj, "funcKind", JS_NewInt32(ctx, info.func_kind));
    JS_SetPropertyStr(ctx, obj, "simpleParams", JS_NewBool(ctx, info.has_simple_parameter_list != 0));
    JS_SetPropertyStr(ctx, obj, "needHomeObject", JS_NewBool(ctx, info.need_home_object != 0));
    JS_SetPropertyStr(ctx, obj, "superAllowed", JS_NewBool(ctx, info.super_allowed != 0));
    if (info.func_name != JS_ATOM_NULL) {
        const char *nm = JS_AtomToCString(ctx, info.func_name);
        JS_SetPropertyStr(ctx, obj, "name", nm ? JS_NewString(ctx, nm) : JS_NewString(ctx, ""));
        if (nm) JS_FreeCString(ctx, nm);
    } else {
        JS_SetPropertyStr(ctx, obj, "name", JS_NewString(ctx, ""));
    }
    if (info.source && info.source_len > 0) {
        JS_SetPropertyStr(ctx, obj, "source", JS_NewStringLen(ctx, info.source, (size_t)info.source_len));
    }
    return obj;
}

static JSValue js_jit_opcodes(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    return js_jit_opcode_table(ctx);
}

static JSValue js_jit_set_enabled(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc >= 1) chronolog_jit_enabled = (!chronolog_jit_proving && JS_ToBool(ctx, argv[0])) ? 1 : 0;
    return JS_NewBool(ctx, chronolog_jit_enabled != 0);
}

static JSValue js_jit_get_enabled(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    return JS_NewBool(ctx, chronolog_jit_enabled != 0);
}

static void init_chronolog_jit_env(void) {
    const char *p = getenv("CHRONOLOG_PROVING");
    if (p && (strcasecmp(p, "1") == 0 || strcasecmp(p, "true") == 0 ||
              strcasecmp(p, "on") == 0 || strcasecmp(p, "yes") == 0)) {
        chronolog_jit_proving = 1;
        chronolog_jit_enabled = 0;
        chronolog_jit_eager = 0;
        return;
    }
    const char *v = getenv("CHRONOLOG_JIT");
    if (v && (strcasecmp(v, "0") == 0 || strcasecmp(v, "false") == 0 ||
              strcasecmp(v, "off") == 0 || strcasecmp(v, "no") == 0)) {
        chronolog_jit_enabled = 0;
    } else {
        chronolog_jit_enabled = 1;
        chronolog_jit_eager = v && strcasecmp(v, "eager") == 0;
    }
}

#else
static JSValue js_jit_bind(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    return JS_ThrowInternalError(ctx, "jit unavailable during bytecode emission");
}
static JSValue js_jit_attach(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv; return JS_FALSE;
}
static JSValue js_jit_attach_osr(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv; return JS_FALSE;
}
static JSValue js_jit_inspect(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv; return JS_NULL;
}
static JSValue js_jit_opcodes(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv; return JS_NULL;
}
static JSValue js_jit_set_enabled(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv; return JS_FALSE;
}
static JSValue js_jit_get_enabled(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv; return JS_FALSE;
}
static void init_chronolog_jit_env(void) {}
static int js_jit_builtins_raw(JSContext *ctx) { (void)ctx; return 1; }
#endif

#endif /* CHRONOLOG_JS_JIT_RUNTIME_H */
