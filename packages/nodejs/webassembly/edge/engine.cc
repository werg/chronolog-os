// SPDX-License-Identifier: MIT
// The QuickJS of Edge.js under ../js/webassembly.cc, and what Edge.js calls of it. Calls of numbers talk to the engine
// itself: through Node's interface a call costs ten times as much.
#include "../js/engine.h"
#include "edge_environment.h"
#include "webassembly/edge_wasm.h"
#include "internal/napi_env.h"
#include "internal/napi_util.h"
#include "internal/napi_value.h"
#include <quickjs.h>
#include <cstring>
#include <mutex>

// Another SharedArrayBuffer over the bytes of one, which stay as long as one of them does; and the bytes alone (edge-patch.py adds these to Edge.js' Node-API)
extern "C" napi_status unofficial_napi_create_sharedarraybuffer_over(napi_env, void *data, size_t, napi_value *);
extern "C" void *unofficial_napi_shared_data_new(size_t);
extern "C" void unofficial_napi_shared_data_keep(void *);
extern "C" void unofficial_napi_shared_data_release(void *);
extern "C" size_t unofficial_napi_shared_data_room(void *);

struct KeptFunction { JSValue f; };

namespace {
// One number in every thread's engine, as Edge.js has it for its own classes: an engine that is given a number does not count it, and would give it out again
JSClassID owner = 0;

bool number_to_wasm(JSContext *ctx, wasm_valkind_t k, JSValueConst v, uint8_t *to) {
  switch (k) {
    case WASM_I32: { int32_t n; if (JS_ToInt32(ctx, &n, v)) return false; memcpy(to, &n, 4); return true; }
    case WASM_I64: { int64_t n; if (JS_ToBigInt64(ctx, &n, v)) return false; memcpy(to, &n, 8); return true; }
    default: { double n; if (JS_ToFloat64(ctx, &n, v)) return false; if (k == WASM_F64) memcpy(to, &n, 8); else { const float f = float(n); memcpy(to, &f, 4); } return true; }
  }
}
JSValue number_to_js(JSContext *ctx, wasm_valkind_t k, const void *from) {
  int32_t i; int64_t l; float f; double d;
  switch (k) {
    case WASM_I32: memcpy(&i, from, 4); return JS_NewInt32(ctx, i);
    case WASM_I64: memcpy(&l, from, 8); return JS_NewBigInt64(ctx, l);
    case WASM_F32: memcpy(&f, from, 4); return JS_NewNumber(ctx, f);
    default: memcpy(&d, from, 8); return JS_NewNumber(ctx, d);
  }
}
JSValue rethrow(napi_env env) {
  JSContext *ctx = env->context();
  if (env->termination_requested()) { napi_util__::clear_last_exception(env); return napi_util__::throw_termination(ctx); }
  return napi_util__::rethrow_last_exception(env, ctx) ? JS_EXCEPTION : JS_UNDEFINED;
}
JSValue call_export(JSContext *, JSValueConst, int argc, JSValueConst *argv, int, JSValue *data) {
  JSClassID any; auto *x = static_cast<Exported *>(JS_GetAnyOpaque(data[0], &any)); const Signature &g = x->g; napi_env env = x->env; JSContext *ctx = env->context();
  const size_t np = g.params.size(), nr = g.results.size();
  if (g.numbers && np <= 32 && nr <= 1) {
    uint64_t v[33];
    for (size_t i = 0; i < np; i++) if (!number_to_wasm(ctx, g.params[i], int(i) < argc ? argv[i] : JS_UNDEFINED, reinterpret_cast<uint8_t *>(&v[i]))) return JS_EXCEPTION;
    wasm_trap_t *const trap = cwasm_func_call_raw(x->f, v);
    if ((trap || cwasm_growths(x->store) != *x->growths) && !wasm_after_raw(x->s, trap)) return rethrow(env);
    return nr ? number_to_js(ctx, g.results[0], v) : JS_UNDEFINED;
  }
  napi_handle_scope scope; napi_open_handle_scope(env, &scope);
  std::vector<napi_value> in(np);
  for (size_t i = 0; i < np; i++) in[i] = env->wrap_value_in_current_scope(int(i) < argc ? argv[i] : JS_UNDEFINED, false);
  const napi_value r = wasm_call(x, np, in.data());
  const JSValue got = r ? JS_DupValue(ctx, napi_quickjs_value_inner(env, r)) : rethrow(env);
  napi_close_handle_scope(env, scope);
  return got;
}
} // namespace

bool engine_setup(napi_env env, std::string *error) {
  static const JSClassDef def{"WebAssembly function", [](JSRuntime *rt, JSValue v) { (void)rt; JSClassID any; if (auto *x = static_cast<Exported *>(JS_GetAnyOpaque(v, &any))) wasm_exported_delete(x); }, nullptr, nullptr, nullptr};
  JSRuntime *rt = JS_GetRuntime(env->context());
  { static std::mutex lock; const std::lock_guard<std::mutex> hold(lock); JS_NewClassID(rt, &owner); }
  if (JS_NewClass(rt, owner, &def) != 0) { if (error) *error = "the class of WebAssembly functions is taken"; return false; }
  return true;
}
napi_value engine_export(napi_env env, Exported *x, const char *name) {
  JSContext *ctx = env->context(); JSValue o = JS_NewObjectClass(ctx, owner); JS_SetOpaque(o, x); // the function has it, and it has `x`
  napi_value fn = env->wrap_value_in_current_scope(JS_NewCFunctionData(ctx, call_export, int(x->g.params.size()), 0, 1, &o), true); JS_FreeValue(ctx, o);
  JS_DefinePropertyValueStr(ctx, napi_quickjs_value_inner(env, fn), "name", JS_NewString(ctx, name), JS_PROP_CONFIGURABLE);
  return fn;
}
KeptFunction *engine_function_keep(napi_env env, napi_value f) { return new KeptFunction{JS_DupValue(env->context(), napi_quickjs_value_inner(env, f))}; }
napi_value engine_function_value(napi_env env, KeptFunction *f) { return env->wrap_value_in_current_scope(f->f, false); }
void engine_function_drop(napi_env env, KeptFunction *f) { JS_FreeValue(env->context(), f->f); delete f; }
bool engine_call_numbers(napi_env env, KeptFunction *f, const Signature &g, const wasm_val_t *args, wasm_val_t *result) {
  JSContext *ctx = env->context(); const size_t n = g.params.size();
  JSValue few[12]; std::vector<JSValue> many(n > 12 ? n : 0); JSValue *const in = n > 12 ? many.data() : few;
  for (size_t i = 0; i < n; i++) in[i] = number_to_js(ctx, g.params[i], &args[i].of);
  const JSValue r = JS_Call(ctx, f->f, JS_UNDEFINED, int(n), in);
  for (size_t i = 0; i < n; i++) JS_FreeValue(ctx, in[i]);
  if (!JS_IsException(r)) {
    const bool ok = !result || number_to_wasm(ctx, g.results[0], r, reinterpret_cast<uint8_t *>(&result->of));
    JS_FreeValue(ctx, r); return ok;
  }
  return false;
}
napi_value engine_thrown(napi_env env) { return env->wrap_value_in_current_scope(JS_GetException(env->context()), true); }
bool engine_terminating(napi_env env) { return env->termination_requested(); }
const cwasm_bytes_t *engine_shared_bytes() {
  static const cwasm_bytes_t bytes{unofficial_napi_shared_data_new, unofficial_napi_shared_data_keep, unofficial_napi_shared_data_release, unofficial_napi_shared_data_room};
  return &bytes;
}
napi_status engine_shared_buffer(napi_env env, void *data, size_t size, napi_value *result) { return unofficial_napi_create_sharedarraybuffer_over(env, data, size, result); }

// ---- what Edge.js calls ----
namespace {
State *state_of(napi_env env) { return EdgeEnvironmentGetSlotData<State>(env, kEdgeEnvironmentSlotQuickJsWebAssemblyState); }
}

bool EdgeInstallQuickJsWebAssembly(napi_env env, std::string *error) {
  State *const s = wasm_install(env, error); if (!s) return false;
  EdgeEnvironmentSetOpaqueSlot(env, kEdgeEnvironmentSlotQuickJsWebAssemblyState, s);
  napi_add_env_cleanup_hook(env, [](void *p) {
    auto *s = static_cast<State *>(p); EdgeEnvironmentClearOpaqueSlot(wasm_env(s), kEdgeEnvironmentSlotQuickJsWebAssemblyState); wasm_uninstall(s);
  }, s);
  return true;
}

// For messages between threads, binding_messaging.cc asks: what stands for a module or a shared memory (null: it is neither), and what that stood for
napi_value EdgeWebAssemblyToMessage(napi_env env, napi_value v) { State *const s = state_of(env); return s ? wasm_to_message(s, v) : nullptr; }
napi_value EdgeWebAssemblyFromMessage(napi_env env, napi_value data) { State *const s = state_of(env); return s ? wasm_from_message(s, data) : nullptr; }

// For node:wasi (binding_wasi.cc): the memory that a WebAssembly.Memory stands for (null: it is none), and where its bytes are now
void *EdgeWebAssemblyMemory(napi_env env, napi_value v) { State *const s = state_of(env); return s ? wasm_memory_of(s, v) : nullptr; }
void EdgeWebAssemblyMemoryBytes(void *memory, char **data, size_t *size) {
  auto *m = static_cast<wasm_memory_t *>(memory); *data = wasm_memory_data(m); *size = wasm_memory_data_size(m);
}
