// SPDX-License-Identifier: MIT
// `WebAssembly` for a JavaScript engine that has none of its own, over wasm.h. The rules of the JavaScript interface are
// in webassembly.js; here, through Node-API, are values, calls in both directions, exceptions and the buffers of
// memories. What Node-API does not give is one file for each engine (engine.h).
#include "engine.h"
#include <cmath>
#include <cstdint>
#include <cstring>
#include <memory>

extern "C" napi_status node_api_create_sharedarraybuffer(napi_env, size_t, void **, napi_value *);

namespace {
const char kSource[] = {
#embed "webassembly.js"
  , 0};

// What the store has of the engine's: all of it is given back before the engine ends, whatever is still in use then
struct Linked { Linked *before = this, *after = this; ~Linked() { before->after = after; after->before = before; } void join(Linked &l) { before = &l; after = l.after; after->before = this; l.after = this; } };
struct Buffer;
}
struct State {
  napi_env env; wasm_store_t *store; uint32_t growths = 0; std::vector<Buffer *> buffers; Linked values, imports;
  napi_ref functionFor = nullptr, functionHandle = nullptr, error = nullptr, thrown = nullptr, list = nullptr, int64 = nullptr, exnOf = nullptr, toMessage = nullptr, fromMessage = nullptr, memoryHandle = nullptr;
};
namespace {
struct Buffer { State *s; wasm_memory_t *memory; napi_ref view; void *at; size_t size; }; // of a memory: its ArrayBuffer, as long as someone has it
struct Held : Linked {
  State *s; napi_ref value = nullptr;
  Held(State *s, napi_value v) : s(s) { napi_create_reference(s->env, v, 1, &value); join(s->values); }
  ~Held() { drop(); }
  void drop() { if (value) napi_delete_reference(s->env, value); value = nullptr; }
};                                                 // a JavaScript value that a module has as an externref

bool pending(napi_env env) { bool p = false; napi_is_exception_pending(env, &p); return p; }
napi_value undefined(napi_env env) { napi_value v; napi_get_undefined(env, &v); return v; }
napi_value null(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
napi_value number(napi_env env, double n) { napi_value v; napi_create_double(env, n, &v); return v; }
napi_value text(napi_env env, const char *at, size_t n = NAPI_AUTO_LENGTH) { napi_value v; napi_create_string_utf8(env, at, n, &v); return v; }
napi_value text(napi_env env, const wasm_name_t *n) { return text(env, n->data ? n->data : "", n->size); }
double number(napi_env env, napi_value v) { double n = 0; napi_get_value_double(env, v, &n); return n; }
napi_valuetype type_of(napi_env env, napi_value v) { napi_valuetype t = napi_undefined; napi_typeof(env, v, &t); return t; }
napi_value call(State *s, napi_ref f, std::initializer_list<napi_value> args) {
  napi_value fn, r = nullptr; napi_get_reference_value(s->env, f, &fn);
  napi_call_function(s->env, undefined(s->env), fn, args.size(), args.begin(), &r); return r;
}

// Handles are externals that own what they point to
napi_value handle(napi_env env, wasm_ref_t *r) {
  napi_value v; napi_create_external(env, r, [](napi_env, void *r, void *) { wasm_ref_delete(static_cast<wasm_ref_t *>(r)); }, nullptr, &v); return v;
}
wasm_ref_t *ref(napi_env env, napi_value v) { void *r = nullptr; napi_get_value_external(env, v, &r); return static_cast<wasm_ref_t *>(r); }

int32_t to_int32(double n) {
  if (n >= -2147483648.0 && n <= 2147483647.0) return int32_t(n);
  if (!std::isfinite(n)) return 0;
  n = std::fmod(std::trunc(n), 4294967296.0); if (n < 0) n += 4294967296.0;
  return int32_t(uint32_t(n));
}
// A JavaScript value as a module's; false if an exception came of it
bool to_wasm(State *s, wasm_valkind_t kind, napi_value v, wasm_val_t *out) {
  napi_env env = s->env; out->kind = kind; out->of.i64 = 0;
  switch (kind) {
    case WASM_I32: case WASM_F32: case WASM_F64: {
      double n; if (napi_get_value_double(env, v, &n) != napi_ok) { napi_value c; if (napi_coerce_to_number(env, v, &c) != napi_ok || pending(env)) { if (!pending(env)) napi_throw_type_error(env, nullptr, "Cannot convert value to a number"); return false; } n = number(env, c); }
      if (kind == WASM_I32) out->of.i32 = to_int32(n); else if (kind == WASM_F32) out->of.f32 = float(n); else out->of.f64 = n;
      return true;
    }
    case WASM_I64: {
      bool lossless; if (napi_get_value_bigint_int64(env, v, &out->of.i64, &lossless) == napi_ok) return true;
      const napi_value c = call(s, s->int64, {v}); if (pending(env) || !c) return false;
      napi_get_value_bigint_int64(env, c, &out->of.i64, &lossless); return true;
    }
    case WASM_EXTERNREF: {
      if (type_of(env, v) == napi_null) return true;
      wasm_foreign_t *f = wasm_foreign_new(s->store);
      wasm_foreign_set_host_info_with_finalizer(f, new Held(s, v), [](void *p) { delete static_cast<Held *>(p); });
      out->of.ref = wasm_foreign_as_ref(f); return true;
    }
    case WASM_FUNCREF: {
      const napi_valuetype t = type_of(env, v); if (t == napi_null) return true;
      if (t == napi_function) { const napi_value h = call(s, s->functionHandle, {v}); if (h && type_of(env, h) == napi_external) { out->of.ref = wasm_ref_copy(ref(env, h)); return true; } }
      napi_throw_type_error(env, nullptr, "type incompatibility when transforming from/to JS"); return false;
    }
    default: napi_throw_type_error(env, nullptr, "type incompatibility when transforming from/to JS"); return false;
  }
}
napi_value held_value(State *s, const wasm_ref_t *r) {
  auto *h = static_cast<Held *>(wasm_ref_get_host_info(r)); napi_value v = nullptr;
  if (h && h->value) napi_get_reference_value(s->env, h->value, &v);
  return v ? v : undefined(s->env);
}
// A module's value for JavaScript; the reference in it is still the caller's
napi_value to_js(State *s, const wasm_val_t &v) {
  napi_env env = s->env; napi_value r = nullptr;
  switch (v.kind) {
    case WASM_I32: napi_create_int32(env, v.of.i32, &r); return r;
    case WASM_I64: napi_create_bigint_int64(env, v.of.i64, &r); return r;
    case WASM_F32: return number(env, v.of.f32);
    case WASM_F64: return number(env, v.of.f64);
    case WASM_EXTERNREF: return v.of.ref ? held_value(s, v.of.ref) : null(env);
    case WASM_FUNCREF: return v.of.ref ? call(s, s->functionFor, {handle(env, wasm_ref_copy(v.of.ref))}) : null(env);
    default: napi_throw_type_error(env, nullptr, "type incompatibility when transforming from/to JS"); return nullptr;
  }
}

// ---- buffers ----
// A memory that grew has moved, or its buffer has the wrong length: scripts must not see the old one
void refresh(State *s) {
  const uint32_t n = cwasm_growths(s->store); if (n == s->growths) return;
  s->growths = n;
  for (Buffer *b : s->buffers) if (b->view && (wasm_memory_data(b->memory) != b->at || wasm_memory_data_size(b->memory) != b->size)) {
    napi_value v = nullptr; napi_get_reference_value(s->env, b->view, &v);
    if (v && !cwasm_memory_is_shared(b->memory)) napi_detach_arraybuffer(s->env, v);
    napi_delete_reference(s->env, b->view); b->view = nullptr;
  }
}
napi_value memory_buffer(State *s, wasm_memory_t *m) {
  refresh(s);
  auto *b = static_cast<Buffer *>(wasm_memory_get_host_info(m)); napi_value v = nullptr;
  if (!b) {
    b = new Buffer{s, m, nullptr, nullptr, 0}; s->buffers.push_back(b);
    wasm_memory_set_host_info_with_finalizer(m, b, [](void *p) { auto *b = static_cast<Buffer *>(p); if (b->view) napi_delete_reference(b->s->env, b->view); std::erase(b->s->buffers, b); delete b; });
  }
  if (b->view) { napi_get_reference_value(s->env, b->view, &v); if (v && wasm_memory_data_size(m) == b->size) return v; // another thread may have made a shared one larger
    napi_delete_reference(s->env, b->view); b->view = nullptr; }
  b->at = wasm_memory_data(m); b->size = wasm_memory_data_size(m);
  if (cwasm_memory_is_shared(m)) engine_shared_buffer(s->env, b->at, b->size, &v);
  else napi_create_external_arraybuffer(s->env, b->at, b->size, [](napi_env, void *, void *m) { wasm_memory_delete(static_cast<wasm_memory_t *>(m)); }, wasm_memory_copy(m), &v);
  if (v) napi_create_reference(s->env, v, 0, &b->view);
  return v;
}

// ---- exceptions ----
// Throws what ended a call: what JavaScript threw is thrown again as it was
void raise(State *s, wasm_trap_t *t) {
  napi_env env = s->env; napi_value v = nullptr;
  if (auto *h = static_cast<Held *>(wasm_trap_get_host_info(t))) napi_get_reference_value(env, h->value, &v);
  else if (wasm_exn_t *e = cwasm_trap_exn(t)) {
    if (cwasm_exn_tag(e) == cwasm_js_tag(s->store)) {
      wasm_val_vec_t values; cwasm_exn_values(e, &values); v = values.data[0].of.ref ? held_value(s, values.data[0].of.ref) : null(env); wasm_val_vec_delete(&values);
    } else v = call(s, s->exnOf, {handle(env, wasm_ref_copy(cwasm_exn_as_ref(e)))});
  } else {
    wasm_message_t m; wasm_trap_message(t, &m);
    v = call(s, s->error, {number(env, cwasm_trap_is_stack_overflow(t) ? 3 : 2), text(env, m.data)}); wasm_byte_vec_delete(&m);
  }
  wasm_trap_delete(t);
  if (v && !pending(env)) napi_throw(env, v);
}
// What an import threw, on its way through a module
wasm_trap_t *caught(State *s, napi_value v) { // null: Node's interface has it
  napi_env env = s->env;
  if (engine_terminating(env)) { wasm_message_t m; wasm_name_new_from_string_nt(&m, "terminated"); wasm_trap_t *trap = wasm_trap_new(s->store, &m); wasm_byte_vec_delete(&m); return trap; }
  if (!v) napi_get_and_clear_last_exception(env, &v);
  if (!v) v = undefined(env);
  const napi_value what = call(s, s->thrown, {v});
  if (pending(env)) { napi_value none; napi_get_and_clear_last_exception(env, &none); }
  const napi_valuetype t = what ? type_of(env, what) : napi_undefined;
  if (t == napi_external) return cwasm_trap_of_exn(cwasm_ref_as_exn(ref(env, what)));
  if (t == napi_boolean) {
    wasm_message_t m; wasm_name_new_from_string_nt(&m, "trap"); wasm_trap_t *trap = wasm_trap_new(s->store, &m); wasm_byte_vec_delete(&m);
    wasm_trap_set_host_info_with_finalizer(trap, new Held(s, v), [](void *p) { delete static_cast<Held *>(p); });
    return trap;
  }
  wasm_val_t value; to_wasm(s, WASM_EXTERNREF, v, &value); const wasm_val_vec_t values{1, &value};
  wasm_exn_t *e = cwasm_exn_new(s->store, cwasm_js_tag(s->store), &values); wasm_trap_t *trap = cwasm_trap_of_exn(e);
  wasm_val_delete(&value); wasm_ref_delete(cwasm_exn_as_ref(e));
  return trap;
}

// ---- calls ----
Signature signature(const wasm_func_t *f) {
  wasm_functype_t *t = wasm_func_type(f); Signature g; const wasm_valtype_vec_t *p = wasm_functype_params(t), *r = wasm_functype_results(t);
  for (size_t i = 0; i < p->size; i++) g.params.push_back(wasm_valtype_kind(p->data[i]));
  for (size_t i = 0; i < r->size; i++) g.results.push_back(wasm_valtype_kind(r->data[i]));
  for (auto k : g.params) g.odd |= k == WASM_V128 || k == WASM_EXNREF;
  for (auto k : g.results) g.odd |= k == WASM_V128 || k == WASM_EXNREF;
  for (const auto *l : {&g.params, &g.results}) for (auto k : *l) g.numbers &= k < WASM_V128;
  wasm_functype_delete(t); return g;
}
struct Imported : Linked {
  State *s; KeptFunction *f; Signature g;
  Imported(State *s, napi_value f) : s(s), f(engine_function_keep(s->env, f)) { join(s->imports); }
  ~Imported() { drop(); }
  void drop() { if (f) engine_function_drop(s->env, f); f = nullptr; }
};
constexpr size_t kFew = 12;
template <class T> struct Room { // for a call's values; most have few
  T few[kFew]; std::unique_ptr<T[]> many; T *at;
  explicit Room(size_t n) : many(n > kFew ? new T[n] : nullptr), at(many ? many.get() : few) {}
};
void drop(wasm_val_t *v, size_t n) { for (size_t i = 0; i < n; i++) wasm_val_delete(&v[i]); }

struct Scope { napi_env env; napi_handle_scope scope; explicit Scope(napi_env env) : env(env) { napi_open_handle_scope(env, &scope); } ~Scope() { napi_close_handle_scope(env, scope); } };

wasm_trap_t *call_import(void *data, const wasm_val_vec_t *args, wasm_val_vec_t *results) {
  auto *x = static_cast<Imported *>(data); State *const s = x->s; napi_env env = s->env; const size_t n = args->size, nr = results->size;
  if (cwasm_growths(s->store) != s->growths) { Scope scope(env); refresh(s); }
  const Signature &g = x->g;
  if (g.numbers && nr <= 1) {
    if (engine_call_numbers(env, x->f, g, args->data, nr ? &results->data[0] : nullptr)) return nullptr;
    Scope scope(env); return caught(s, engine_thrown(env));
  }
  Scope scope(env);
  do {
    if (g.odd) { napi_throw_type_error(env, nullptr, "type incompatibility when transforming from/to JS"); break; }
    Room<napi_value> in(n); for (size_t i = 0; i < n; i++) in.at[i] = to_js(s, args->data[i]);
    napi_value r = nullptr;
    if (napi_call_function(env, undefined(env), engine_function_value(env, x->f), n, in.at, &r) != napi_ok || !r) { if (!pending(env)) napi_throw_error(env, nullptr, "the call of an import failed"); break; }
    if (nr == 1) to_wasm(s, g.results[0], r, &results->data[0]);
    else if (nr > 1) {
      const napi_value a = call(s, s->list, {r, number(env, double(nr))}); if (pending(env)) break;
      for (size_t i = 0; i < nr; i++) { napi_value e; napi_get_element(env, a, uint32_t(i), &e); if (!to_wasm(s, g.results[i], e, &results->data[i])) break; }
    }
  } while (false);
  return pending(env) || engine_terminating(env) ? caught(s, nullptr) : nullptr;
}

// ---- the functions of `native` ----
template <size_t N> struct Args {
  napi_value v[N]; State *s;
  Args(napi_env env, napi_callback_info info) { size_t n = N; void *data; napi_get_cb_info(env, info, &n, v, nullptr, &data); s = static_cast<State *>(data); }
};
wasm_byte_vec_t bytes_of(napi_env env, napi_value v) {
  napi_typedarray_type t; size_t n = 0, at; void *data = nullptr; napi_value buffer; napi_get_typedarray_info(env, v, &t, &n, &data, &buffer, &at);
  return {n, static_cast<char *>(data)};
}
void fail(State *s, int kind, napi_value where) {
  size_t n = 0; char prefix[200] = ""; napi_get_value_string_utf8(s->env, where, prefix, sizeof prefix, &n);
  napi_throw(s->env, call(s, s->error, {number(s->env, kind), text(s->env, (std::string(prefix) + cwasm_error(s->store)).c_str())}));
}
napi_value compile(napi_env env, napi_callback_info info) {
  Args<2> a(env, info); const wasm_byte_vec_t b = bytes_of(env, a.v[0]);
  wasm_module_t *m = wasm_module_new(a.s->store, &b); if (!m) { fail(a.s, 0, a.v[1]); return nullptr; }
  return handle(env, wasm_module_as_ref(m));
}
napi_value validate(napi_env env, napi_callback_info info) {
  Args<1> a(env, info); const wasm_byte_vec_t b = bytes_of(env, a.v[0]); napi_value r; napi_get_boolean(env, wasm_module_validate(a.s->store, &b), &r); return r;
}
const char *kind_name(wasm_externkind_t k) { return k == WASM_EXTERN_FUNC ? "function" : k == WASM_EXTERN_GLOBAL ? "global" : k == WASM_EXTERN_TABLE ? "table" : k == WASM_EXTERN_MEMORY ? "memory" : "tag"; }
napi_value row(napi_env env, std::initializer_list<napi_value> v) { napi_value a; napi_create_array_with_length(env, v.size(), &a); uint32_t i = 0; for (napi_value x : v) napi_set_element(env, a, i++, x); return a; }
napi_value boolean(napi_env env, bool b) { napi_value r; napi_get_boolean(env, b, &r); return r; }
napi_value imports(napi_env env, napi_callback_info info) {
  Args<1> a(env, info); wasm_importtype_vec_t t; wasm_module_imports(wasm_ref_as_module(ref(env, a.v[0])), &t); napi_value r; napi_create_array_with_length(env, t.size, &r);
  for (size_t i = 0; i < t.size; i++) {
    const wasm_externtype_t *x = wasm_importtype_type(t.data[i]); const auto *g = wasm_externtype_as_globaltype_const(x);
    napi_set_element(env, r, uint32_t(i), row(env, {text(env, wasm_importtype_module(t.data[i])), text(env, wasm_importtype_name(t.data[i])), text(env, kind_name(wasm_externtype_kind(x))),
      number(env, g ? wasm_valtype_kind(wasm_globaltype_content(g)) : -1), boolean(env, g && wasm_globaltype_mutability(g) == WASM_VAR)}));
  }
  wasm_importtype_vec_delete(&t); return r;
}
napi_value exports(napi_env env, napi_callback_info info) {
  Args<1> a(env, info); wasm_exporttype_vec_t t; wasm_module_exports(wasm_ref_as_module(ref(env, a.v[0])), &t); napi_value r; napi_create_array_with_length(env, t.size, &r);
  for (size_t i = 0; i < t.size; i++) napi_set_element(env, r, uint32_t(i), row(env, {text(env, wasm_exporttype_name(t.data[i])), text(env, kind_name(wasm_externtype_kind(wasm_exporttype_type(t.data[i]))))}));
  wasm_exporttype_vec_delete(&t); return r;
}
napi_value custom_sections(napi_env env, napi_callback_info info) {
  Args<2> a(env, info); const wasm_module_t *m = wasm_ref_as_module(ref(env, a.v[0])); size_t n = 0; napi_get_value_string_utf8(env, a.v[1], nullptr, 0, &n);
  std::string name(n + 1, 0); napi_get_value_string_utf8(env, a.v[1], name.data(), n + 1, &n);
  std::vector<wasm_byte_vec_t> found(cwasm_module_custom_sections(m, name.data(), n, nullptr, 0)); cwasm_module_custom_sections(m, name.data(), n, found.data(), found.size());
  napi_value r; napi_create_array_with_length(env, found.size(), &r);
  for (size_t i = 0; i < found.size(); i++) { void *to = nullptr; napi_value b; napi_create_arraybuffer(env, found[i].size, &to, &b); if (found[i].size) memcpy(to, found[i].data, found[i].size); napi_set_element(env, r, uint32_t(i), b); }
  return r;
}
napi_value id(napi_env env, napi_callback_info info) { Args<1> a(env, info); return number(env, double(uintptr_t(ref(env, a.v[0])))); }

napi_value import_new(napi_env env, napi_callback_info info) { // (module, which import, function)
  Args<3> a(env, info); wasm_importtype_vec_t t; wasm_module_imports(wasm_ref_as_module(ref(env, a.v[0])), &t);
  auto *x = new Imported(a.s, a.v[2]);
  wasm_func_t *f = wasm_func_new_with_env(a.s->store, wasm_externtype_as_functype_const(wasm_importtype_type(t.data[size_t(number(env, a.v[1]))])), call_import, x,
    [](void *p) { delete static_cast<Imported *>(p); });
  x->g = signature(f); wasm_importtype_vec_delete(&t);
  return handle(env, wasm_func_as_ref(f));
}
napi_value instantiate(napi_env env, napi_callback_info info) { // (module, handles of the imports, what to begin a message with)
  Args<3> a(env, info); uint32_t n = 0; napi_get_array_length(env, a.v[1], &n); std::vector<wasm_extern_t *> in(n + 1);
  for (uint32_t i = 0; i < n; i++) { napi_value e; napi_get_element(env, a.v[1], i, &e); in[i] = wasm_ref_as_extern(ref(env, e)); }
  const wasm_extern_vec_t imports{n, in.data()}; wasm_trap_t *trap = nullptr;
  wasm_instance_t *i = wasm_instance_new(a.s->store, wasm_ref_as_module(ref(env, a.v[0])), &imports, &trap);
  refresh(a.s);
  if (!i) { if (trap) raise(a.s, trap); else fail(a.s, 1, a.v[2]); return nullptr; }
  wasm_extern_vec_t x; wasm_instance_exports(i, &x); napi_value r; napi_create_array_with_length(env, x.size, &r);
  for (size_t k = 0; k < x.size; k++) napi_set_element(env, r, uint32_t(k), handle(env, wasm_ref_copy(wasm_extern_as_ref(x.data[k]))));
  wasm_extern_vec_delete(&x);
  // What it exports keeps it; one without exports has nobody to reach it, but for what it put into others' tables
  wasm_instance_delete(i);
  return r;
}
napi_value function_new(napi_env env, napi_callback_info info) {
  Args<1> a(env, info); wasm_func_t *f = wasm_ref_as_func(ref(env, a.v[0]));
  return engine_export(env, new Exported{a.s, wasm_func_copy(f), signature(f), env, a.s->store, &a.s->growths}, std::to_string(cwasm_func_index(f)).c_str());
}

napi_value memory_new(napi_env env, napi_callback_info info) { // (min, max or -1, shared)
  Args<3> a(env, info); const double max = number(env, a.v[1]); bool shared; napi_get_value_bool(env, a.v[2], &shared);
  const wasm_limits_t l{uint32_t(number(env, a.v[0])), max < 0 ? wasm_limits_max_default : uint32_t(max)};
  wasm_memorytype_t *t = shared ? cwasm_memorytype_new_shared(&l) : wasm_memorytype_new(&l); wasm_memory_t *m = t ? wasm_memory_new(a.s->store, t) : nullptr;
  if (t) wasm_memorytype_delete(t);
  return m ? handle(env, wasm_memory_as_ref(m)) : null(env);
}
napi_value memory_grow(napi_env env, napi_callback_info info) {
  Args<2> a(env, info); const int32_t had = cwasm_memory_grow(wasm_ref_as_memory(ref(env, a.v[0])), uint32_t(number(env, a.v[1])));
  refresh(a.s); return number(env, had);
}
// What a message to another thread takes: a module's bytes; a shared memory by its buffer and maximum
napi_value module_bytes(napi_env env, napi_callback_info info) {
  Args<1> a(env, info); wasm_byte_vec_t b; cwasm_module_bytes(wasm_ref_as_module(ref(env, a.v[0])), &b); void *to = nullptr; napi_value r = nullptr;
  if (node_api_create_sharedarraybuffer(env, b.size, &to, &r) == napi_ok) memcpy(to, b.data, b.size);
  return r;
}
napi_value memory_most(napi_env env, napi_callback_info info) { // of a shared memory, or -1
  Args<1> a(env, info); const wasm_memory_t *m = wasm_ref_as_memory(ref(env, a.v[0])); if (!cwasm_memory_is_shared(m)) return number(env, -1);
  wasm_memorytype_t *t = wasm_memory_type(m); const uint32_t most = wasm_memorytype_limits(t)->max; wasm_memorytype_delete(t); return number(env, most);
}
napi_value memory_over(napi_env env, napi_callback_info info) { // (all of its buffer, maximum)
  Args<2> a(env, info); const wasm_byte_vec_t b = bytes_of(env, a.v[0]);
  wasm_memory_t *m = cwasm_memory_over(a.s->store, b.data, uint32_t(b.size / 65536), uint32_t(number(env, a.v[1]))); return m ? handle(env, wasm_memory_as_ref(m)) : null(env);
}
napi_value memory_buffer(napi_env env, napi_callback_info info) { Args<1> a(env, info); return memory_buffer(a.s, wasm_ref_as_memory(ref(env, a.v[0]))); }

wasm_ref_t *element(State *s, wasm_valkind_t k, napi_value v) { wasm_val_t x; return to_wasm(s, k, v, &x) ? x.of.ref : nullptr; }
wasm_valkind_t table_kind(const wasm_table_t *t) { wasm_tabletype_t *type = wasm_table_type(t); const wasm_valkind_t k = wasm_valtype_kind(wasm_tabletype_element(type)); wasm_tabletype_delete(type); return k; }
napi_value table_new(napi_env env, napi_callback_info info) { // (kind, min, max or -1, value)
  Args<4> a(env, info); const auto k = wasm_valkind_t(number(env, a.v[0])); const double max = number(env, a.v[2]);
  const wasm_limits_t l{uint32_t(number(env, a.v[1])), max < 0 ? wasm_limits_max_default : uint32_t(max)};
  wasm_ref_t *v = element(a.s, k, a.v[3]); if (pending(env)) return nullptr;
  wasm_tabletype_t *t = wasm_tabletype_new(wasm_valtype_new(k), &l); wasm_table_t *r = wasm_table_new(a.s->store, t, v);
  wasm_tabletype_delete(t); wasm_ref_delete(v);
  return r ? handle(env, wasm_table_as_ref(r)) : null(env);
}
napi_value table_size(napi_env env, napi_callback_info info) { Args<1> a(env, info); return number(env, wasm_table_size(wasm_ref_as_table(ref(env, a.v[0])))); }
napi_value table_kind(napi_env env, napi_callback_info info) { Args<1> a(env, info); return number(env, table_kind(wasm_ref_as_table(ref(env, a.v[0])))); }
napi_value table_get(napi_env env, napi_callback_info info) {
  Args<2> a(env, info); wasm_table_t *t = wasm_ref_as_table(ref(env, a.v[0])); wasm_val_t v; v.kind = table_kind(t); v.of.ref = wasm_table_get(t, uint32_t(number(env, a.v[1])));
  const napi_value r = to_js(a.s, v); wasm_val_delete(&v); return r;
}
napi_value table_set(napi_env env, napi_callback_info info) {
  Args<3> a(env, info); wasm_table_t *t = wasm_ref_as_table(ref(env, a.v[0])); wasm_ref_t *v = element(a.s, table_kind(t), a.v[2]); if (pending(env)) return nullptr;
  wasm_table_set(t, uint32_t(number(env, a.v[1])), v); wasm_ref_delete(v); return undefined(env);
}
napi_value table_grow(napi_env env, napi_callback_info info) {
  Args<3> a(env, info); wasm_table_t *t = wasm_ref_as_table(ref(env, a.v[0])); wasm_ref_t *v = element(a.s, table_kind(t), a.v[2]); if (pending(env)) return nullptr;
  const bool ok = wasm_table_grow(t, uint32_t(number(env, a.v[1])), v); wasm_ref_delete(v); return boolean(env, ok);
}

napi_value global_new(napi_env env, napi_callback_info info) { // (kind, mutable, value)
  Args<3> a(env, info); const auto k = wasm_valkind_t(number(env, a.v[0])); bool mut; napi_get_value_bool(env, a.v[1], &mut); wasm_val_t v;
  if (k == wasm_valkind_t(WASM_V128)) { v.kind = k; v.of.i64 = 0; } else if (!to_wasm(a.s, k, a.v[2], &v)) return nullptr;
  wasm_globaltype_t *t = wasm_globaltype_new(wasm_valtype_new(k), mut ? WASM_VAR : WASM_CONST); wasm_global_t *g = wasm_global_new(a.s->store, t, &v);
  wasm_globaltype_delete(t); wasm_val_delete(&v); return handle(env, wasm_global_as_ref(g));
}
napi_value global_type(napi_env env, napi_callback_info info) {
  Args<1> a(env, info); wasm_globaltype_t *t = wasm_global_type(wasm_ref_as_global(ref(env, a.v[0])));
  const napi_value r = row(env, {number(env, wasm_valtype_kind(wasm_globaltype_content(t))), boolean(env, wasm_globaltype_mutability(t) == WASM_VAR)}); wasm_globaltype_delete(t); return r;
}
napi_value global_get(napi_env env, napi_callback_info info) {
  Args<1> a(env, info); wasm_val_t v; wasm_global_get(wasm_ref_as_global(ref(env, a.v[0])), &v); const napi_value r = to_js(a.s, v); wasm_val_delete(&v); return r;
}
napi_value global_set(napi_env env, napi_callback_info info) { // (global, kind, value)
  Args<3> a(env, info); wasm_val_t v; if (!to_wasm(a.s, wasm_valkind_t(number(env, a.v[1])), a.v[2], &v)) return nullptr;
  wasm_global_set(wasm_ref_as_global(ref(env, a.v[0])), &v); wasm_val_delete(&v); return undefined(env);
}

wasm_tag_t *tag_of(napi_env env, napi_value v) { return cwasm_extern_as_tag(wasm_ref_as_extern(ref(env, v))); }
napi_value tag_new(napi_env env, napi_callback_info info) {
  Args<1> a(env, info); uint32_t n = 0; napi_get_array_length(env, a.v[0], &n); wasm_valtype_vec_t p, r; wasm_valtype_vec_new_uninitialized(&p, n); wasm_valtype_vec_new_empty(&r);
  for (uint32_t i = 0; i < n; i++) { napi_value e; napi_get_element(env, a.v[0], i, &e); p.data[i] = wasm_valtype_new(wasm_valkind_t(number(env, e))); }
  wasm_functype_t *t = wasm_functype_new(&p, &r); wasm_tag_t *tag = cwasm_tag_new(a.s->store, t); wasm_functype_delete(t);
  return handle(env, wasm_extern_as_ref(cwasm_tag_as_extern(tag)));
}
napi_value tag_types(napi_env env, napi_callback_info info) {
  Args<1> a(env, info); wasm_functype_t *t = cwasm_tag_type(tag_of(env, a.v[0])); const wasm_valtype_vec_t *p = wasm_functype_params(t); napi_value r; napi_create_array_with_length(env, p->size, &r);
  for (size_t i = 0; i < p->size; i++) napi_set_element(env, r, uint32_t(i), number(env, wasm_valtype_kind(p->data[i])));
  wasm_functype_delete(t); return r;
}
napi_value exn_new(napi_env env, napi_callback_info info) { // (tag, kinds, values)
  Args<3> a(env, info); uint32_t n = 0; napi_get_array_length(env, a.v[1], &n); std::vector<wasm_val_t> v(n + 1);
  for (uint32_t i = 0; i < n; i++) { napi_value k, e; napi_get_element(env, a.v[1], i, &k); napi_get_element(env, a.v[2], i, &e); if (!to_wasm(a.s, wasm_valkind_t(number(env, k)), e, &v[i])) { drop(v.data(), i); return nullptr; } }
  const wasm_val_vec_t values{n, v.data()}; wasm_exn_t *e = cwasm_exn_new(a.s->store, tag_of(env, a.v[0]), &values); drop(v.data(), n);
  return handle(env, cwasm_exn_as_ref(e));
}
napi_value exn_tag(napi_env env, napi_callback_info info) {
  Args<1> a(env, info); return handle(env, wasm_ref_copy(wasm_extern_as_ref(cwasm_tag_as_extern(cwasm_exn_tag(cwasm_ref_as_exn(ref(env, a.v[0])))))));
}
napi_value exn_values(napi_env env, napi_callback_info info) {
  Args<1> a(env, info); wasm_val_vec_t v; cwasm_exn_values(cwasm_ref_as_exn(ref(env, a.v[0])), &v); napi_value r; napi_create_array_with_length(env, v.size, &r);
  for (size_t i = 0; i < v.size; i++) if (v.data[i].kind != wasm_valkind_t(WASM_V128) && v.data[i].kind != wasm_valkind_t(WASM_EXNREF)) napi_set_element(env, r, uint32_t(i), to_js(a.s, v.data[i]));
  wasm_val_vec_delete(&v); return r;
}
// A call of an export with any signature: null with an exception pending, or what it gave
napi_value general_call(Exported *x, size_t argc, const napi_value *argv) {
  State *const s = x->s; const Signature &g = x->g; napi_env env = s->env;
  const size_t np = g.params.size(), nr = g.results.size();
  if (g.odd) { napi_throw_type_error(env, nullptr, "type incompatibility when transforming from/to JS"); return nullptr; }
  Room<wasm_val_t> v(np + nr);
  for (size_t i = 0; i < np; i++) if (!to_wasm(s, g.params[i], i < argc ? argv[i] : undefined(env), &v.at[i])) { drop(v.at, i); return nullptr; }
  const wasm_val_vec_t args{np, v.at}; wasm_val_vec_t results{nr, v.at + np};
  wasm_trap_t *const trap = wasm_func_call(x->f, &args, &results);
  drop(v.at, np); refresh(s);
  if (trap) { raise(s, trap); return nullptr; }
  if (nr == 0) return undefined(env);
  napi_value r;
  if (nr == 1) r = to_js(s, results.data[0]);
  else { napi_create_array_with_length(env, nr, &r); for (size_t i = 0; i < nr; i++) napi_set_element(env, r, uint32_t(i), to_js(s, results.data[i])); }
  drop(results.data, nr);
  return pending(env) ? nullptr : r;
}

} // namespace


// ---- what engine.h promises ----
napi_env wasm_env(State *s) { return s->env; }
bool wasm_after_raw(State *s, wasm_trap_t *trap) {
  if (!trap && cwasm_growths(s->store) == s->growths) return true;
  Scope scope(s->env); refresh(s); if (trap) raise(s, trap);
  return !trap;
}
napi_value wasm_call(Exported *x, size_t argc, const napi_value *argv) { return general_call(x, argc, argv); }
void wasm_exported_delete(Exported *x) { wasm_func_delete(x->f); delete x; }

State *wasm_install(napi_env env, std::string *error) {
  if (!engine_setup(env, error)) return nullptr;
  auto *s = new State{env, wasm_store_new(wasm_engine_new())};
  cwasm_shared_bytes(engine_shared_bytes());
  static const struct { const char *name; napi_callback f; } functions[] = {
    {"compile", compile}, {"validate", validate}, {"imports", imports}, {"exports", exports}, {"customSections", custom_sections}, {"id", id}, {"importNew", import_new}, {"instantiate", instantiate}, {"functionNew", function_new},
    {"memoryNew", memory_new}, {"memoryGrow", memory_grow}, {"memoryBuffer", memory_buffer}, {"moduleBytes", module_bytes}, {"memoryMost", memory_most}, {"memoryOver", memory_over},
    {"tableNew", table_new}, {"tableSize", table_size}, {"tableKind", table_kind}, {"tableGet", table_get}, {"tableSet", table_set}, {"tableGrow", table_grow},
    {"globalNew", global_new}, {"globalType", global_type}, {"globalGet", global_get}, {"globalSet", global_set}, {"tagNew", tag_new}, {"tagTypes", tag_types}, {"exnNew", exn_new}, {"exnTag", exn_tag}, {"exnValues", exn_values},
  };
  napi_value native, js, install, namespace_ = nullptr, global; napi_create_object(env, &native); napi_create_object(env, &js);
  for (const auto &f : functions) { napi_value v; napi_create_function(env, f.name, NAPI_AUTO_LENGTH, f.f, s, &v); napi_set_named_property(env, native, f.name, v); }
  napi_set_named_property(env, native, "jsTag", handle(env, wasm_ref_copy(wasm_extern_as_ref(cwasm_tag_as_extern(cwasm_js_tag(s->store))))));
  if (napi_run_script(env, text(env, kSource, sizeof kSource - 1), &install) == napi_ok) { const napi_value args[] = {native, js}; napi_call_function(env, undefined(env), install, 2, args, &namespace_); }
  if (!namespace_ || pending(env)) {
    napi_value e = nullptr, t = nullptr; napi_get_and_clear_last_exception(env, &e); char b[300] = ""; size_t n; if (e && napi_coerce_to_string(env, e, &t) == napi_ok) napi_get_value_string_utf8(env, t, b, sizeof b, &n);
    if (error) *error = std::string("WebAssembly could not be set up: ") + b;
    return nullptr;
  }
  const struct { const char *name; napi_ref *to; } wanted[] = {{"functionFor", &s->functionFor}, {"functionHandle", &s->functionHandle}, {"error", &s->error}, {"thrown", &s->thrown}, {"list", &s->list}, {"int64", &s->int64}, {"exnOf", &s->exnOf}, {"toMessage", &s->toMessage}, {"fromMessage", &s->fromMessage}, {"memoryHandle", &s->memoryHandle}};
  for (const auto &w : wanted) { napi_value v; napi_get_named_property(env, js, w.name, &v); napi_create_reference(env, v, 1, w.to); }
  napi_get_global(env, &global);
  napi_property_descriptor d{}; d.utf8name = "WebAssembly"; d.value = namespace_; d.attributes = napi_property_attributes(napi_writable | napi_configurable);
  napi_define_properties(env, global, 1, &d);
  return s;
}
void wasm_uninstall(State *s) {
  for (Linked *l = s->values.after; l != &s->values; l = l->after) static_cast<Held *>(l)->drop();
  for (Linked *l = s->imports.after; l != &s->imports; l = l->after) static_cast<Imported *>(l)->drop();
  for (Buffer *b : s->buffers) if (b->view) { napi_delete_reference(s->env, b->view); b->view = nullptr; }
  wasm_store_delete(s->store); // the last handle ends it
}
napi_value wasm_to_message(State *s, napi_value v) {
  const napi_value r = call(s, s->toMessage, {v}); if (pending(s->env)) return nullptr;
  napi_valuetype t; return r && napi_typeof(s->env, r, &t) == napi_ok && t == napi_object ? r : nullptr;
}
napi_value wasm_from_message(State *s, napi_value data) { return call(s, s->fromMessage, {data}); }
wasm_memory_t *wasm_memory_of(State *s, napi_value v) {
  const napi_value h = call(s, s->memoryHandle, {v}); napi_valuetype t;
  return h && napi_typeof(s->env, h, &t) == napi_ok && t == napi_external ? wasm_ref_as_memory(ref(s->env, h)) : nullptr;
}
