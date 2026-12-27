// SPDX-License-Identifier: MIT
// Modules, instances and what they are made of: the C API of wasm.h over side modules that `translate` writes and the kernel's dlopen loads.
#include "cwasm.h"
#include "translate.h"
#include <cstddef>
#include <cstdio>
#include <cxxabi.h>
#include <memory>
#include <mutex>
#include <pthread.h>
#include <typeinfo>
#include <unistd.h>
#include <unordered_map>
#include <unwind.h>
#include <utility>

using namespace cwasm;

extern "C" {
__attribute__((import_module("env"), import_name("dlopen"))) void *cwasm_dlopen(const char *path, int flags);
__attribute__((import_module("env"), import_name("dlsym"))) void *cwasm_dlsym(void *handle, const char *name);
__attribute__((import_module("env"), import_name("dlerror"))) const char *cwasm_dlerror(void);
extern char __stack_low __attribute__((weak));
}
#define TO_LIBRARIES(name) __attribute__((export_name(#name), used)) name

// ---- objects ----
struct wasm_ref_t {
  enum Is : uint8_t { Func, GlobalObject, TableObject, MemoryObject, Tag, Foreign, Exn, TrapObject, ModuleObject, InstanceObject };
  Is is; bool marked = false; uint32_t handles = 1; // handles: how many the program has
  wasm_store_t *store; void *info = nullptr; void (*info_end)(void *) = nullptr;
  wasm_ref_t(Is is, wasm_store_t *store);
  virtual ~wasm_ref_t() { if (info_end) info_end(info); }
  virtual void reach(std::vector<wasm_ref_t *> &) {}
};
struct wasm_extern_t : wasm_ref_t { using wasm_ref_t::wasm_ref_t; };

namespace {
struct Kept;
union Slot { uint32_t i; uint64_t l; float f; double d; uint8_t v[16]; wasm_ref_t *ref; };

// What every module agrees on: a type's number, and the functions that call one of the type with a buffer
struct TypeRecord { uint32_t index = 0, id = 0, enter = 0, tail = 0; std::string key; std::vector<Type> params, results; uint32_t bytes = 0; bool known = false; };
// A place in the program's table: whose function it is
struct Place { TypeRecord *type = nullptr; wasm_ref_t *owner = nullptr; uint32_t index = 0, tail = 0; };

struct Process {
  std::recursive_mutex lock;
  std::unordered_map<std::string, std::unique_ptr<TypeRecord>> types; std::vector<TypeRecord *> records; uint32_t long_types = 0;
  Place *places[1024] = {}; // 4,096 at a time: they never move, as threads read them without the lock
  struct Span { uint8_t *at; size_t n; }; std::vector<Span> spans; // of memory that was a region's
  std::unordered_map<uint64_t, std::shared_ptr<Kept>> kept; size_t kept_bytes = 0;
  std::unordered_map<uint64_t, std::weak_ptr<Kept>> known;
  uint32_t files = 0;
  cwasm_bytes_t bytes{}; std::unordered_map<void *, std::weak_ptr<struct Region>> over; // of shared memories: by their bytes
};
Process &process() { static Process *p = new Process; return *p; }
Place &place_at(uint32_t i) { return process().places[i >> 12][i & 4095]; }
using Locked = std::lock_guard<std::recursive_mutex>;

// A side module that is loaded: one instance has it at a time
struct Head { uint32_t *tail; wasm_func_t **functions; struct wasm_instance_t *instance; };
struct Library { uint32_t init = 0, base = 0; Head head{}; std::vector<wasm_func_t *> functions; uint32_t pins = 0; std::weak_ptr<Kept> kept; };

// A module's bytes, what was read of them, and its libraries that no instance has
struct Kept {
  std::unique_ptr<uint8_t[]> bytes; Module m; std::vector<TypeRecord *> types; std::vector<Library *> free;
  std::vector<uint32_t> function_at; // of each function: where it lies in its library's part of the table, or 0
};

// ---- the memory of user memories: whole pages from the engine, zero where nobody has written ----
constexpr size_t kPage = 65536;
uint8_t *more(size_t n) {
  const size_t at = __builtin_wasm_memory_grow(0, n / kPage);
  return at == size_t(-1) ? nullptr : reinterpret_cast<uint8_t *>(at * kPage);
}
uint8_t *take(size_t n) {
  if (n == 0) return reinterpret_cast<uint8_t *>(kPage);
  Process &p = process(); size_t best = p.spans.size();
  for (size_t i = 0; i < p.spans.size(); i++) if (p.spans[i].n >= n && (best == p.spans.size() || p.spans[i].n < p.spans[best].n)) best = i;
  if (best == p.spans.size()) return more(n);
  uint8_t *const at = p.spans[best].at;
  if ((p.spans[best].n -= n) == 0) p.spans.erase(p.spans.begin() + ptrdiff_t(best)); else p.spans[best].at += n;
  memset(at, 0, n);
  return at;
}
void give(uint8_t *at, size_t n) {
  if (n == 0) return;
  auto &s = process().spans; size_t i = 0;
  while (i < s.size() && s[i].at < at) i++;
  s.insert(s.begin() + ptrdiff_t(i), {at, n});
  if (i + 1 < s.size() && s[i].at + s[i].n == s[i + 1].at) { s[i].n += s[i + 1].n; s.erase(s.begin() + ptrdiff_t(i) + 1); }
  if (i > 0 && s[i - 1].at + s[i - 1].n == s[i].at) { s[i - 1].n += s[i].n; s.erase(s.begin() + ptrdiff_t(i)); }
}
bool extend(uint8_t *at, size_t have, size_t want) {
  if (have == 0) return false;
  uint8_t *const end = at + have; const size_t n = want - have;
  if (reinterpret_cast<size_t>(end) == __builtin_wasm_memory_size(0) * kPage) return __builtin_wasm_memory_grow(0, n / kPage) != size_t(-1);
  auto &s = process().spans;
  for (size_t i = 0; i < s.size(); i++) if (s[i].at == end) {
    if (s[i].n < n) return false;
    memset(end, 0, n);
    if ((s[i].n -= n) == 0) s.erase(s.begin() + ptrdiff_t(i)); else s[i].at += n;
    return true;
  }
  return false;
}

struct User { Library *library; uint32_t index; wasm_store_t *store; }; // of a memory or table: a library with its place in globals, and whose it is

struct Region {
  uint8_t *at = nullptr; size_t room = 0; uint32_t pages = 0, most = 65536; bool shared = false, is64 = false;
  void (*end)(void *) = nullptr; // for bytes that are not ours
  std::vector<User> users;
  ~Region() {
    Process &p = process(); Locked l(p.lock); if (!end) { give(at, room); return; }
    if (const auto o = p.over.find(at); o != p.over.end() && o->second.expired()) p.over.erase(o);
    end(at);
  }
  uint32_t size() const { return uint32_t(__atomic_load_n(&pages, __ATOMIC_SEQ_CST) * kPage); }
  void tell(const User &u) const { reinterpret_cast<void (*)(uint32_t, uint32_t, uint32_t)>(u.library->base + kSetMemory)(u.index, uint32_t(reinterpret_cast<uintptr_t>(at)), size()); }
};
struct Pair { uint32_t value, id; }; // of a table: a reference as a number, and a function's type
} // namespace

struct wasm_store_t {
  std::vector<wasm_ref_t *> objects; size_t fresh = 0, fresh_bytes = 0, limit = 20000;
  uint32_t running = 0, handles = 0, growths = 0; bool closed = false, collecting = false;
  std::string error; std::vector<uint32_t> tail; wasm_tag_t *js_tag = nullptr; uint32_t stack = 0;
};
struct wasm_engine_t {}; struct wasm_config_t {};

wasm_ref_t::wasm_ref_t(Is is, wasm_store_t *store) : is(is), store(store) { store->objects.push_back(this); store->fresh++; store->handles++; }

struct wasm_func_t : wasm_extern_t {
  TypeRecord *type; uint32_t place = 0, index = 0;
  wasm_instance_t *instance = nullptr;  // of a module's own
  Library *library = nullptr;           // of a host's: the one that has the function which calls it
  wasm_func_callback_t plain = nullptr; wasm_func_callback_with_env_t with_env = nullptr; void *env = nullptr; void (*env_end)(void *) = nullptr;
  wasm_func_t(wasm_store_t *s, TypeRecord *t) : wasm_extern_t(Func, s), type(t) {}
  ~wasm_func_t() override;
  void reach(std::vector<wasm_ref_t *> &) override;
};
struct wasm_global_t : wasm_extern_t {
  alignas(16) Slot cell{}; Type type; bool mut;
  wasm_global_t(wasm_store_t *s, Type t, bool mut) : wasm_extern_t(GlobalObject, s), type(t), mut(mut) {}
  void reach(std::vector<wasm_ref_t *> &) override;
};
struct wasm_table_t : wasm_extern_t {
  Pair *at = nullptr; uint32_t size = 0, room = 0; uint64_t most = 0xffffffff; bool has_max = false, is64 = false; Type type; std::vector<User> users;
  wasm_table_t(wasm_store_t *s, Type t) : wasm_extern_t(TableObject, s), type(t) {}
  ~wasm_table_t() override { free(at); }
  void reach(std::vector<wasm_ref_t *> &) override;
  void tell(const User &u) const { reinterpret_cast<void (*)(uint32_t, uint32_t, uint32_t)>(u.library->base + kSetTable)(u.index, uint32_t(reinterpret_cast<uintptr_t>(at)), size); }
};
struct wasm_memory_t : wasm_extern_t {
  std::shared_ptr<Region> region; bool has_max = false;
  explicit wasm_memory_t(wasm_store_t *s) : wasm_extern_t(MemoryObject, s) {}
};
struct wasm_shared_memory_t { std::shared_ptr<Region> region; };
struct wasm_tag_t : wasm_extern_t {
  TypeRecord *type;
  wasm_tag_t(wasm_store_t *s, TypeRecord *t) : wasm_extern_t(Tag, s), type(t) {}
};
struct wasm_foreign_t : wasm_ref_t { explicit wasm_foreign_t(wasm_store_t *s) : wasm_ref_t(Foreign, s) {} };
// An exception. Modules know it by where its body lies: the tag at 8, the values from 16 on
struct wasm_exn_t : wasm_ref_t {
  struct alignas(16) Body { wasm_exn_t *self; uint32_t none; wasm_tag_t *tag; uint32_t none2; uint8_t values[1]; };
  Body *body; wasm_trap_t *trap = nullptr; // trap: not an exception of the program's, no handler gets it
  wasm_exn_t(wasm_store_t *s, wasm_tag_t *tag, uint32_t bytes) : wasm_ref_t(Exn, s) {
    body = static_cast<Body *>(aligned_alloc(16, (16 + bytes + 31) & ~15u)); body->self = this; body->tag = tag;
  }
  ~wasm_exn_t() override { free(body); }
  void reach(std::vector<wasm_ref_t *> &) override;
};
struct wasm_trap_t : wasm_ref_t {
  std::string message; uint32_t code = 0; wasm_exn_t *exn = nullptr;
  wasm_trap_t(wasm_store_t *s, std::string text, uint32_t code = 0) : wasm_ref_t(TrapObject, s), message(std::move(text)), code(code) {}
  void reach(std::vector<wasm_ref_t *> &out) override { if (exn) out.push_back(exn); }
};
struct wasm_module_t : wasm_ref_t {
  std::shared_ptr<Kept> kept;
  wasm_module_t(wasm_store_t *s, std::shared_ptr<Kept> k) : wasm_ref_t(ModuleObject, s), kept(std::move(k)) {}
};
struct wasm_shared_module_t { std::shared_ptr<Kept> kept; };
struct wasm_instance_t : wasm_ref_t {
  std::shared_ptr<Kept> kept; Library *library = nullptr;
  std::vector<wasm_func_t *> functions; // of each function: its object, if there is one
  std::vector<wasm_table_t *> tables; std::vector<wasm_memory_t *> memories; std::vector<wasm_global_t *> globals; std::vector<wasm_tag_t *> tags;
  std::vector<Slot> values;             // of globals that are no objects
  std::vector<bool> no_data, no_elem;
  wasm_instance_t(wasm_store_t *s, std::shared_ptr<Kept> k) : wasm_ref_t(InstanceObject, s), kept(std::move(k)) {}
  ~wasm_instance_t() override;
  void reach(std::vector<wasm_ref_t *> &) override;
};
struct wasm_frame_t {};

// ---- what can still be reached ----
namespace {
void drop_users(std::vector<User> &users, const Library *l) { std::erase_if(users, [&](const User &u) { return u.library == l; }); }
void reach_value(Type t, uint32_t v, std::vector<wasm_ref_t *> &out) {
  if (!v || !isRef(t)) return;
  const Type h = t & kHeap;
  if (h == kHExtern) out.push_back(reinterpret_cast<wasm_ref_t *>(v));
  else if (h == kHExn) out.push_back(reinterpret_cast<wasm_exn_t::Body *>(v)->self);
  else if (!(h & kNamed) || h == kHFunc) { if (wasm_ref_t *const o = place_at(v).owner) out.push_back(o); }
}
void collect(wasm_store_t *s) {
  if (s->running || s->collecting) return;
  Locked l(process().lock);
  s->collecting = true;
  std::vector<wasm_ref_t *> open;
  for (auto *o : s->objects) if (o->handles) open.push_back(o);
  if (s->js_tag) open.push_back(s->js_tag);
  while (!open.empty()) {
    wasm_ref_t *const o = open.back(); open.pop_back();
    if (!o || o->marked) continue;
    o->marked = true; o->reach(open);
  }
  std::vector<wasm_ref_t *> gone; size_t n = 0;
  for (auto *o : s->objects) if (o->marked) { o->marked = false; s->objects[n++] = o; } else gone.push_back(o);
  s->objects.resize(n);
  // Instances first: their libraries still know the functions and memories
  for (auto *&o : gone) if (o->is == wasm_ref_t::InstanceObject) { delete o; o = nullptr; }
  for (auto *o : gone) delete o;
  s->fresh = s->fresh_bytes = 0; s->limit = n * 2 > 20000 ? n * 2 : 20000;
  s->collecting = false;
}
void maybe_collect(wasm_store_t *s) { if (!s->running && (s->fresh > s->limit || s->fresh_bytes > (64u << 20))) collect(s); }
template <class T> T *held(T *o) { if (o) { o->handles++; o->store->handles++; } return o; }
void release(wasm_ref_t *o) {
  if (!o) return;
  wasm_store_t *const s = o->store;
  o->handles--; s->handles--;
  if (s->closed && s->handles == 0 && !s->collecting) { collect(s); delete s; }
}
} // namespace

void wasm_func_t::reach(std::vector<wasm_ref_t *> &out) { if (instance) out.push_back(instance); }
void wasm_global_t::reach(std::vector<wasm_ref_t *> &out) { reach_value(type, cell.i, out); }
void wasm_table_t::reach(std::vector<wasm_ref_t *> &out) { for (uint32_t i = 0; i < size; i++) reach_value(type, at[i].value, out); }
void wasm_exn_t::reach(std::vector<wasm_ref_t *> &out) {
  if (trap) out.push_back(trap);
  if (!body->tag) return;
  out.push_back(body->tag);
  uint32_t at = 0; for (Type t : body->tag->type->params) { uint32_t v; memcpy(&v, body->values + at, 4); reach_value(t, v, out); at += slotBytes(t); }
}
void wasm_instance_t::reach(std::vector<wasm_ref_t *> &out) {
  for (auto *f : functions) if (f && f->instance != this) out.push_back(f);
  for (auto *x : tables) out.push_back(x);
  for (auto *x : memories) out.push_back(x);
  for (auto *x : globals) if (x) out.push_back(x);
  for (auto *x : tags) out.push_back(x);
  for (size_t i = 0; i < values.size(); i++) reach_value(kept->m.globals[i].type, values[i].i, out);
}
// A library whose instance is gone goes to the next instance, once no function of a host's has its place there any more
static void unused(Library *l) { if (!l->pins && !l->head.instance) if (const auto k = l->kept.lock()) k->free.push_back(l); }
wasm_instance_t::~wasm_instance_t() {
  if (!library) return;
  // Its functions' objects go with it, or went before: nothing reaches one without the other
  const Module &m = kept->m;
  for (uint32_t f = m.nfi; f < m.funcs.size(); f++) if (m.slot[f]) place_at(library->base + m.slot[f]).owner = nullptr;
  for (auto *x : memories) drop_users(x->region->users, library);
  for (auto *x : tables) drop_users(x->users, library);
  library->head.instance = nullptr; unused(library);
}
wasm_func_t::~wasm_func_t() {
  if (env_end) env_end(env);
  if (!instance && place) place_at(place).owner = nullptr;
  if (library) { library->pins--; unused(library); }
}

// ---- types ----
namespace {
Type type_of_kind(wasm_valkind_t k) {
  switch (k) {
    case WASM_I32: return kI32; case WASM_I64: return kI64; case WASM_F32: return kF32; case WASM_F64: return kF64; case WASM_V128: return kV128;
    case WASM_FUNCREF: return kFuncRef; case WASM_EXNREF: return kExnRef; default: return kExternRef;
  }
}
wasm_valkind_t kind_of_type(Type t) {
  switch (t) { case kI32: return WASM_I32; case kI64: return WASM_I64; case kF32: return WASM_F32; case kF64: return WASM_F64; case kV128: return WASM_V128; }
  const Type h = t & kHeap;
  return h == kHExtern || h == kHNoExtern ? wasm_valkind_t(WASM_EXTERNREF) : h == kHExn || h == kHNoExn ? wasm_valkind_t(WASM_EXNREF) : wasm_valkind_t(WASM_FUNCREF);
}
bool is_function(Type t) { return isRef(t) && kind_of_type(t) == WASM_FUNCREF; }

TypeRecord *record(const std::string &key, uint32_t id) {
  Process &p = process(); auto &r = p.types[key];
  if (!r) {
    r = std::make_unique<TypeRecord>(); r->key = key; r->id = id ? id : 0x80000001u + p.long_types++;
    r->index = uint32_t(p.records.size()); p.records.push_back(r.get());
  }
  return r.get();
}
// A module's type as everything outside the module sees it: a function type is its record, not its number there
Type outside(const std::vector<TypeRecord *> &types, Type t) {
  return isRef(t) && (t & kHeap) < kNamed ? (t & ~kHeap) | types[t & kHeap]->index : t;
}
void take_types(const Module &m, std::vector<TypeRecord *> &types) {
  Locked l(process().lock);
  for (uint32_t t = 0; t < m.functypes.size(); t++) {
    const FuncType &f = m.functypes[t];
    types.push_back(f.canon != t ? types[f.canon] : record(m.keys[t], f.id));
  }
  for (uint32_t t = 0; t < m.functypes.size(); t++) {
    TypeRecord &r = *types[t]; const FuncType &f = m.functypes[t];
    if (r.known) continue;
    for (uint32_t i = 0; i < f.np; i++) r.params.push_back(outside(types, m.params(t)[i]));
    for (uint32_t i = 0; i < f.nr; i++) r.results.push_back(outside(types, m.results(t)[i]));
    uint32_t a = 0, b = 0; for (Type x : r.params) a += slotBytes(x); for (Type x : r.results) b += slotBytes(x);
    r.bytes = (a > b ? a : b) + 16; r.known = true;
  }
}
// Whether every `a` is a `b`, both as seen from outside
bool matches(Type a, Type b) {
  if (a == b) return true;
  if (!isRef(a) || !isRef(b) || ((a & kNull) && !(b & kNull))) return false;
  const Type x = a & kHeap, y = b & kHeap;
  if (x == y) return true;
  switch (y) {
    case kHFunc: return x < kNamed || x == kHNoFunc; case kHExtern: return x == kHNoExtern; case kHExn: return x == kHNoExn;
    default: return y < kNamed && x == kHNoFunc;
  }
}
} // namespace

struct wasm_valtype_t { wasm_valkind_t kind; Type type; };
struct wasm_externtype_t { wasm_externkind_t kind; explicit wasm_externtype_t(wasm_externkind_t k) : kind(k) {} virtual ~wasm_externtype_t() = default; virtual wasm_externtype_t *copy() const = 0; };
struct wasm_functype_t : wasm_externtype_t {
  wasm_valtype_vec_t params{}, results{};
  explicit wasm_functype_t(wasm_externkind_t k = WASM_EXTERN_FUNC) : wasm_externtype_t(k) {}
  ~wasm_functype_t() override { wasm_valtype_vec_delete(&params); wasm_valtype_vec_delete(&results); }
  wasm_functype_t *copy() const override { auto *t = new wasm_functype_t(kind); wasm_valtype_vec_copy(&t->params, &params); wasm_valtype_vec_copy(&t->results, &results); return t; }
};
struct wasm_globaltype_t : wasm_externtype_t {
  wasm_valtype_t content; wasm_mutability_t mut;
  wasm_globaltype_t(wasm_valtype_t c, wasm_mutability_t m) : wasm_externtype_t(WASM_EXTERN_GLOBAL), content(c), mut(m) {}
  wasm_globaltype_t *copy() const override { return new wasm_globaltype_t(content, mut); }
};
struct wasm_tabletype_t : wasm_externtype_t {
  wasm_valtype_t element; wasm_limits_t limits;
  wasm_tabletype_t(wasm_valtype_t e, wasm_limits_t l) : wasm_externtype_t(WASM_EXTERN_TABLE), element(e), limits(l) {}
  wasm_tabletype_t *copy() const override { return new wasm_tabletype_t(element, limits); }
};
struct wasm_memorytype_t : wasm_externtype_t {
  wasm_limits_t limits; bool shared = false;
  explicit wasm_memorytype_t(wasm_limits_t l, bool shared = false) : wasm_externtype_t(WASM_EXTERN_MEMORY), limits(l), shared(shared) {}
  wasm_memorytype_t *copy() const override { return new wasm_memorytype_t(limits, shared); }
};
struct wasm_importtype_t { wasm_name_t module, name; wasm_externtype_t *type; };
struct wasm_exporttype_t { wasm_name_t name; wasm_externtype_t *type; };

namespace {
wasm_valtype_t valtype(Type t) { return {kind_of_type(t), t}; }
wasm_functype_t *functype(const Type *p, size_t np, const Type *r, size_t nr, wasm_externkind_t kind = WASM_EXTERN_FUNC) {
  auto *t = new wasm_functype_t(kind);
  wasm_valtype_vec_new_uninitialized(&t->params, np); for (size_t i = 0; i < np; i++) t->params.data[i] = new wasm_valtype_t(valtype(p[i]));
  wasm_valtype_vec_new_uninitialized(&t->results, nr); for (size_t i = 0; i < nr; i++) t->results.data[i] = new wasm_valtype_t(valtype(r[i]));
  return t;
}
wasm_functype_t *functype(const TypeRecord *r, wasm_externkind_t kind = WASM_EXTERN_FUNC) { return functype(r->params.data(), r->params.size(), r->results.data(), r->results.size(), kind); }

// The bytes of a type section's entry for a type of the API
void encode(std::vector<uint8_t> &out, const wasm_functype_t *t) {
  const auto u32 = [&](size_t v) { while (v >= 0x80) { out.push_back(uint8_t(v) | 0x80); v >>= 7; } out.push_back(uint8_t(v)); };
  const auto list = [&](const wasm_valtype_vec_t &v) {
    u32(v.size);
    for (size_t i = 0; i < v.size; i++) switch (v.data[i]->kind) {
      case WASM_EXTERNREF: out.push_back(0x6f); break; case WASM_FUNCREF: out.push_back(0x70); break; case WASM_EXNREF: out.push_back(0x69); break;
      default: out.push_back(uint8_t(type_of_kind(v.data[i]->kind)));
    }
  };
  out.push_back(0x60); list(t->params); list(t->results);
}
void section(std::vector<uint8_t> &to, uint8_t id, const std::vector<uint8_t> &body) {
  to.push_back(id); size_t v = body.size(); while (v >= 0x80) { to.push_back(uint8_t(v) | 0x80); v >>= 7; } to.push_back(uint8_t(v));
  to.insert(to.end(), body.begin(), body.end());
}
TypeRecord *record(const wasm_functype_t *t) {
  std::vector<uint8_t> bytes{0, 'a', 's', 'm', 1, 0, 0, 0}, body{1}; encode(body, t); section(bytes, 1, body);
  Module m; parse(m, bytes.data(), uint32_t(bytes.size()));
  std::vector<TypeRecord *> types; take_types(m, types);
  return types[0];
}

// ---- traps and exceptions ----
// What is thrown through the frames of both programs and libraries, with C++'s tag
struct Unwound { wasm_exn_t *exn; };
thread_local struct { void *header = nullptr; Unwound *thrown = nullptr; } in_flight;

[[noreturn]] void raise(wasm_exn_t *e) {
  if (in_flight.header) { in_flight.thrown->exn = e; __builtin_wasm_throw(0, in_flight.header); } // a library caught the last one, and it is free
  void *const p = __cxxabiv1::__cxa_allocate_exception(sizeof(Unwound));
  in_flight.thrown = new (p) Unwound{e};
  in_flight.header = static_cast<_Unwind_Exception *>(p) - 1;
  __cxxabiv1::__cxa_throw(p, const_cast<std::type_info *>(&typeid(Unwound)), nullptr);
}
const char *const trap_text[kTraps] = {
  "", "memory access out of bounds", "Maximum call stack size exceeded", "unreachable", "table index is out of bounds", "null function or function signature mismatch",
  "divide by zero", "divide result unrepresentable", "float unrepresentable in integer range", "dereferencing a null pointer", "operation does not support unaligned accesses",
  "table index is out of bounds", "table index is out of bounds", "memory access out of bounds", "element segment out of bounds", "Atomics.wait cannot be called in this context", "remainder by zero", "rethrowing null value",
};
wasm_trap_t *make_trap(wasm_store_t *s, uint32_t code) { return new wasm_trap_t(s, trap_text[code], code); }
[[noreturn]] void raise(wasm_trap_t *t) { // takes the handle
  wasm_exn_t *e = t->exn;
  if (!e) { e = new wasm_exn_t(t->store, nullptr, 0); e->trap = t; e->handles--; e->store->handles--; }
  release(t);
  raise(e);
}
thread_local wasm_store_t *current = nullptr; // the store whose code runs
[[noreturn]] void trap(uint32_t code) { raise(make_trap(current, code)); }

uint32_t stack_end() {
  pthread_attr_t a; void *low = nullptr; size_t n = 0;
  if (pthread_getattr_np(pthread_self(), &a) == 0) { pthread_attr_getstack(&a, &low, &n); pthread_attr_destroy(&a); }
  const uint32_t here = uint32_t(reinterpret_cast<uintptr_t>(__builtin_frame_address(0))); uint32_t end = uint32_t(reinterpret_cast<uintptr_t>(low));
  if (n == 0 || end > here || here - end > (1u << 28)) end = &__stack_low && uint32_t(reinterpret_cast<uintptr_t>(&__stack_low)) < here && here - uint32_t(reinterpret_cast<uintptr_t>(&__stack_low)) < (64u << 20)
    ? uint32_t(reinterpret_cast<uintptr_t>(&__stack_low)) : here > (1u << 20) ? here - (192u << 10) : 0;
  const uint32_t keep = here - end > (1u << 20) ? 256u << 10 : 80u << 10; // for the C++ code that a library's code calls
  return end + keep;
}

struct Running { // its code runs: nothing of the store is freed, and traps know it
  wasm_store_t *before, *s;
  explicit Running(wasm_store_t *s) : before(current), s(s) { current = s; s->running++; }
  ~Running() { s->running--; current = before; }
};
// Calls the function at `place` with the values at `buffer`; gives what left it, if it did not return
wasm_trap_t *enter(wasm_store_t *s, const TypeRecord *t, uint32_t place, void *buffer) {
  Running r(s);
  try { reinterpret_cast<void (*)(uint32_t, void *)>(t->enter)(place, buffer); }
  catch (const Unwound &u) {
    in_flight.header = nullptr;
    wasm_exn_t *const e = u.exn;
    if (e->trap) return held(e->trap);
    auto *trap = new wasm_trap_t(s, "wasm exception"); trap->exn = e;
    return trap;
  }
  return nullptr;
}

// ---- references as numbers ----
void give_place(wasm_func_t *f);
uint32_t place_of(wasm_func_t *f) { if (!f->place) give_place(f); return f->place; }
wasm_func_t *function_at(uint32_t place) {
  const Place &p = place_at(place);
  if (p.owner->is == wasm_ref_t::Func) return static_cast<wasm_func_t *>(p.owner);
  auto *i = static_cast<wasm_instance_t *>(p.owner); wasm_func_t *&f = i->functions[p.index];
  if (!f) { f = new wasm_func_t(i->store, p.type); f->handles--; f->store->handles--; f->instance = i; f->index = p.index; f->place = place; }
  return f;
}
uint32_t number(Type t, wasm_ref_t *r) {
  if (!r) return 0;
  switch (kind_of_type(t)) {
    case WASM_FUNCREF: return place_of(static_cast<wasm_func_t *>(r));
    case WASM_EXNREF: return uint32_t(reinterpret_cast<uintptr_t>(static_cast<wasm_exn_t *>(r)->body));
    default: return uint32_t(reinterpret_cast<uintptr_t>(r));
  }
}
wasm_ref_t *reference(Type t, uint32_t v) { // a handle
  if (!v) return nullptr;
  switch (kind_of_type(t)) {
    case WASM_FUNCREF: return held(function_at(v));
    case WASM_EXNREF: return held(reinterpret_cast<wasm_exn_t::Body *>(v)->self);
    default: return held(reinterpret_cast<wasm_ref_t *>(v));
  }
}
uint32_t type_number(Type t, uint32_t v) { return v && is_function(t) ? place_at(v).type->id : 0; }
void put(uint8_t *at, Type t, const wasm_val_t &v) {
  if (isRef(t)) { const uint32_t n = number(t, v.of.ref); memcpy(at, &n, 4); }
  else if (t == kV128) memset(at, 0, 16);
  else memcpy(at, &v.of, 8);
}
void get(const uint8_t *at, Type t, wasm_val_t *v) {
  v->kind = kind_of_type(t); v->of.i64 = 0;
  if (isRef(t)) { uint32_t n; memcpy(&n, at, 4); v->of.ref = reference(t, n); }
  else memcpy(&v->of, at, t == kI32 || t == kF32 ? 4 : 8);
}
} // namespace

// ---- what libraries call ----
namespace { Slot evaluate(wasm_instance_t *i, uint32_t at); }
extern "C" {
[[noreturn]] void TO_LIBRARIES(cwasm_trap)(uint32_t code) { trap(code); }
void TO_LIBRARIES(cwasm_host)(wasm_func_t *f, uint8_t *buffer) {
  const TypeRecord *const t = f->type; const size_t np = t->params.size(), nr = t->results.size();
  wasm_store_t *const store = current; wasm_trap_t *trap;
  {
    wasm_val_t few[16]; std::unique_ptr<wasm_val_t[]> many(np + nr > 16 ? new wasm_val_t[np + nr] : nullptr);
    wasm_val_t *const v = many ? many.get() : few; wasm_val_vec_t args{np, v}, results{nr, v + np};
    uint32_t at = 0; bool refs = false;
    for (size_t i = 0; i < np; i++) { get(buffer + at, t->params[i], &v[i]); at += slotBytes(t->params[i]); refs |= isRef(t->params[i]); }
    for (size_t i = 0; i < nr; i++) { v[np + i].kind = kind_of_type(t->results[i]); v[np + i].of.i64 = 0; }
    trap = f->with_env ? f->with_env(f->env, &args, &results) : f->plain(&args, &results);
    current = store;
    if (refs) for (size_t i = 0; i < np; i++) wasm_val_delete(&v[i]);
    at = 0;
    if (!trap) for (size_t i = 0; i < nr; i++) { put(buffer + at, t->results[i], v[np + i]); at += slotBytes(t->results[i]); }
    for (size_t i = 0; i < nr; i++) if (isRef(t->results[i])) wasm_val_delete(&v[np + i]);
  }
  if (trap) raise(trap);
}
[[noreturn]] void TO_LIBRARIES(cwasm_throw)(wasm_tag_t *tag, const uint8_t *values) {
  uint32_t n = 0; for (Type t : tag->type->params) n += slotBytes(t);
  auto *e = new wasm_exn_t(current, tag, n); e->handles--; e->store->handles--;
  memcpy(e->body->values, values, n);
  raise(e);
}
// Whether what a library caught is an exception of the program's: its body, or 0 for a trap or anything of C++
void *TO_LIBRARIES(cwasm_caught)(void *header) {
  return header == in_flight.header && !in_flight.thrown->exn->trap ? in_flight.thrown->exn->body : nullptr;
}
[[noreturn]] void TO_LIBRARIES(cwasm_throw_ref)(wasm_exn_t::Body *b) { raise(b->self); }

static int32_t grow(wasm_store_t *s, Region *r, uint32_t delta) { // the pages it had, or -1
  Locked l(process().lock); const uint32_t had = r->pages;
  if (delta == 0) return int32_t(had);
  if (delta > r->most - had || uint64_t(had) + delta > 65535) return -1;
  const uint32_t pages = had + delta; const size_t need = pages * kPage;
  if (need > r->room) {
    if (r->shared) return -1; // it cannot move: another thread may be using it
    size_t most = r->most * kPage; if (r->most > 65535) most = size_t(65535) * kPage;
    size_t want = need + (need / 2 > (1u << 20) ? need / 2 : 1u << 20) / kPage * kPage;
    if (want > most || want < need) want = most;
    if (extend(r->at, r->room, need)) r->room = need;
    else {
      uint8_t *at = take(want); if (!at && want > need) at = take(want = need);
      if (!at) return -1;
      memcpy(at, r->at, r->size()); give(r->at, r->room); r->at = at; r->room = want;
    }
  }
  __atomic_store_n(&r->pages, pages, __ATOMIC_SEQ_CST); s->growths++;
  for (const User &u : r->users) if (u.store == s) r->tell(u); // a library's globals are another thread's own: those look when they need to (cwasm_seen)
  return int32_t(had);
}
int32_t TO_LIBRARIES(cwasm_grow)(uint32_t delta, Head *h, uint32_t x) {
  return grow(h->instance->store, h->instance->memories[x]->region.get(), delta);
}
void TO_LIBRARIES(cwasm_seen)(Head *h, uint32_t x) { h->instance->memories[x]->region->tell({h->instance->library, x, nullptr}); }
void TO_LIBRARIES(cwasm_memory_init)(uint32_t d, uint32_t s, uint32_t n, Head *h, uint32_t x, uint32_t segment) {
  wasm_instance_t *const i = h->instance; const Data &data = i->kept->m.datas[segment]; const Region *const r = i->memories[x]->region.get();
  const uint32_t have = i->no_data[segment] ? 0 : data.n;
  if (uint64_t(s) + n > have || uint64_t(d) + n > r->size()) trap(kTrapMemory);
  memcpy(r->at + d, i->kept->m.bytes + data.at + s, n);
}
void TO_LIBRARIES(cwasm_data_drop)(Head *h, uint32_t segment) { h->instance->no_data[segment] = true; }

static bool table_grow(wasm_table_t *t, uint32_t delta, uint32_t value) {
  const uint64_t size = uint64_t(t->size) + delta;
  if (size > t->most || size > 10000000) return false;
  if (size > t->room) {
    uint64_t room = t->room ? uint64_t(t->room) * 2 : size; if (room < size) room = size; if (room > t->most) room = t->most;
    auto *at = static_cast<Pair *>(realloc(t->at, room * sizeof(Pair))); if (!at) return false;
    t->at = at; t->room = uint32_t(room);
  }
  const Pair p{value, type_number(t->type, value)};
  for (uint32_t i = t->size; i < size; i++) t->at[i] = p;
  t->size = uint32_t(size);
  for (const User &u : t->users) t->tell(u);
  return true;
}
void TO_LIBRARIES(cwasm_table_set)(uint32_t i, uint32_t v, Head *h, uint32_t x) {
  wasm_table_t *const t = h->instance->tables[x];
  if (i >= t->size) trap(kTrapTable);
  t->at[i] = {v, type_number(t->type, v)};
}
int32_t TO_LIBRARIES(cwasm_table_grow)(uint32_t v, uint32_t n, Head *h, uint32_t x) {
  wasm_table_t *const t = h->instance->tables[x]; const uint32_t had = t->size;
  return table_grow(t, n, v) ? int32_t(had) : -1;
}
void TO_LIBRARIES(cwasm_table_fill)(uint32_t i, uint32_t v, uint32_t n, Head *h, uint32_t x) {
  wasm_table_t *const t = h->instance->tables[x];
  if (uint64_t(i) + n > t->size) trap(kTrapTable);
  const Pair p{v, type_number(t->type, v)};
  for (uint32_t k = 0; k < n; k++) t->at[i + k] = p;
}
void TO_LIBRARIES(cwasm_table_copy)(uint32_t d, uint32_t s, uint32_t n, Head *h, uint32_t x, uint32_t y) {
  wasm_table_t *const to = h->instance->tables[x], *const from = h->instance->tables[y];
  if (uint64_t(d) + n > to->size || uint64_t(s) + n > from->size) trap(kTrapTable);
  if (n) memmove(to->at + d, from->at + s, n * sizeof(Pair));
}
static void table_init(wasm_instance_t *i, uint32_t d, uint32_t s, uint32_t n, uint32_t x, uint32_t segment) {
  const Module &m = i->kept->m; const Elem &e = m.elems[segment]; wasm_table_t *const t = i->tables[x];
  const uint32_t have = i->no_elem[segment] ? 0 : e.n;
  if (uint64_t(s) + n > have || uint64_t(d) + n > t->size) trap(kTrapTable);
  if (!e.exprs) {
    for (uint32_t k = 0; k < n; k++) {
      const uint32_t f = e.funcs[s + k], place = f < m.nfi ? place_of(i->functions[f]) : i->library->base + m.slot[f];
      t->at[d + k] = {place, place_at(place).type->id};
    }
    return;
  }
  Reader r{m.bytes, m.bytes + e.items, m.bytes + m.size};
  for (uint32_t k = 0; k < s + n; k++) {
    if (k >= s) { const uint32_t v = evaluate(i, r.pos()).i; t->at[d + k - s] = {v, type_number(t->type, v)}; }
    for (uint8_t o; (o = r.u8()) != 0x0b;) switch (o) { // past the expression
      case 0x41: case 0x42: r.s64(); break; case 0x43: r.skip(4); break; case 0x44: r.skip(8); break;
      case 0x23: case 0xd2: r.u32(); break; case 0xd0: r.s33(); break; case 0xfd: r.u32(); r.skip(16); break;
    }
  }
}
void TO_LIBRARIES(cwasm_table_init)(uint32_t d, uint32_t s, uint32_t n, Head *h, uint32_t x, uint32_t segment) { table_init(h->instance, d, s, n, x, segment); }
void TO_LIBRARIES(cwasm_elem_drop)(Head *h, uint32_t segment) { h->instance->no_elem[segment] = true; }

int32_t TO_LIBRARIES(cwasm_wait32)(int32_t *at, int32_t expected, int64_t timeout, uint32_t shared) {
  if (!shared) trap(kTrapWait);
  return __builtin_wasm_memory_atomic_wait32(at, expected, timeout);
}
int32_t TO_LIBRARIES(cwasm_wait64)(long long *at, int64_t expected, int64_t timeout, uint32_t shared) {
  if (!shared) trap(kTrapWait);
  return __builtin_wasm_memory_atomic_wait64(at, expected, timeout);
}
int JS_AtomicsWake(void *at, int n) __attribute__((weak)); // those that wait there in JavaScript, if there is any
int32_t TO_LIBRARIES(cwasm_notify)(int32_t *at, uint32_t n, uint32_t shared) {
  if (!shared) return 0;
  uint32_t woken = __builtin_wasm_memory_atomic_notify(at, n);
  if (JS_AtomicsWake && woken < n) woken += JS_AtomicsWake(at, n - woken > INT32_MAX ? INT32_MAX : int(n - woken));
  return int32_t(woken);
}
uint32_t TO_LIBRARIES(cwasm_tail_target)(uint32_t place) { const Place &p = place_at(place); return p.tail ? p.tail : place; }
} // extern "C"

// ---- modules ----
namespace {
Library *open(Kept &k) {
  Process &p = process();
  if (!k.free.empty()) { Library *l = k.free.back(); k.free.pop_back(); return l; }
  const std::vector<uint8_t> code = translate(k.m);
  char path[64]; snprintf(path, sizeof path, "/tmp/.wasm-%d-%u.so", int(getpid()), p.files++);
  FILE *f = fopen(path, "wb");
  if (!f) bad("cannot write %s", path);
  const bool wrote = fwrite(code.data(), 1, code.size(), f) == code.size();
  const bool closed = fclose(f) == 0;
  void *const handle = wrote && closed ? cwasm_dlopen(path, 2) : nullptr;
  unlink(path);
  if (!handle) bad("%s", wrote && closed ? cwasm_dlerror() : "no room for the module in /tmp");
  auto *l = new Library;
  l->init = uint32_t(reinterpret_cast<uintptr_t>(cwasm_dlsym(handle, "cwasm_init")));
  std::vector<uint64_t> zeros(k.m.layout.bytes / 8 + 1);
  l->base = reinterpret_cast<uint32_t (*)(void *)>(l->init)(zeros.data());
  const uint32_t end = l->base + kFirstSlot + uint32_t(k.m.funcs.size() * 2 + k.m.thunks.size() * 2) + 1;
  if (end > 1024u << 12) bad("too many functions");
  for (uint32_t c = l->base >> 12; c <= end >> 12; c++) if (!p.places[c]) p.places[c] = new Place[4096];
  for (const auto &t : k.m.thunks) {
    TypeRecord *r = k.types[t.type];
    if (t.enter && !r->enter) r->enter = l->base + t.enter;
    if (t.tail && !r->tail) r->tail = l->base + t.tail;
  }
  l->functions.resize(k.m.nfi + 1); l->head.functions = l->functions.data();
  return l;
}

uint64_t hash(const uint8_t *p, size_t n) {
  uint64_t h = 0x9e3779b97f4a7c15ull ^ n;
  const auto mix = [&](uint64_t v) { h = (h ^ v) * 0xff51afd7ed558ccdull; h ^= h >> 32; };
  for (; n >= 8; p += 8, n -= 8) { uint64_t v; memcpy(&v, p, 8); mix(v); }
  uint64_t v = 0; if (n) memcpy(&v, p, n); mix(v);
  return h;
}
std::shared_ptr<Kept> compile(const uint8_t *bytes, size_t n, bool load) {
  if (n > 0x40000000) bad("module too large");
  Process &p = process(); Locked l(p.lock);
  const uint64_t h = hash(bytes, n);
  if (const auto it = p.known.find(h); it != p.known.end()) if (auto k = it->second.lock(); k && k->m.size == n && !memcmp(k->m.bytes, bytes, n)) return k;
  auto k = std::make_shared<Kept>();
  k->bytes.reset(new uint8_t[n ? n : 1]); memcpy(k->bytes.get(), bytes, n);
  parse(k->m, k->bytes.get(), uint32_t(n));
  if (!load) { translate(k->m); return k; }
  take_types(k->m, k->types);
  k->free.push_back(open(*k)); k->free.back()->kept = k;
  p.known[h] = k;
  // A library stays loaded, so a small module that is made again finds its own
  if (n < (1u << 18) && p.kept_bytes < (16u << 20)) { p.kept[h] = k; p.kept_bytes += n; }
  return k;
}
wasm_name_t name_of(Bytes b) { wasm_name_t n; wasm_byte_vec_new(&n, b.n, b.at); return n; }
wasm_limits_t limits_of(const Limits &l) { return {uint32_t(l.min > 0xffffffff ? 0xffffffff : l.min), l.has_max && l.max < 0xffffffff ? uint32_t(l.max) : wasm_limits_max_default}; }
wasm_externtype_t *externtype(const Module &m, Kind kind, uint32_t index) {
  switch (kind) {
    case kFunc: { const uint32_t t = m.funcs[index]; return functype(m.params(t), m.functypes[t].np, m.results(t), m.functypes[t].nr); }
    case kTable: return new wasm_tabletype_t(valtype(m.tables[index].type), limits_of(m.tables[index].lim));
    case kMemory: return new wasm_memorytype_t(limits_of(m.memories[index]), m.memories[index].shared);
    case kGlobal: return new wasm_globaltype_t(valtype(m.globals[index].type), m.globals[index].mut ? WASM_VAR : WASM_CONST);
    default: { const uint32_t t = m.tags[index]; return functype(m.params(t), m.functypes[t].np, nullptr, 0, WASM_EXTERN_TAG); }
  }
}
} // namespace

extern "C" {
wasm_config_t *wasm_config_new(void) { return new wasm_config_t; }
void wasm_config_delete(wasm_config_t *c) { delete c; }
wasm_engine_t *wasm_engine_new(void) { return new wasm_engine_t; }
wasm_engine_t *wasm_engine_new_with_config(wasm_config_t *c) { delete c; return new wasm_engine_t; }
void wasm_engine_delete(wasm_engine_t *e) { delete e; }
wasm_store_t *wasm_store_new(wasm_engine_t *) { return new wasm_store_t; }
void wasm_store_delete(wasm_store_t *s) {
  if (!s) return;
  s->closed = true;
  if (s->js_tag) release(std::exchange(s->js_tag, nullptr)); // the last handle's end frees the rest
  else if (s->handles == 0) { collect(s); delete s; }
}
const char *cwasm_error(const wasm_store_t *s) { return s->error.c_str(); }
void cwasm_collect(wasm_store_t *s) { collect(s); }

wasm_module_t *wasm_module_new(wasm_store_t *s, const wasm_byte_vec_t *binary) {
  maybe_collect(s); s->error.clear();
  try { return new wasm_module_t(s, compile(reinterpret_cast<const uint8_t *>(binary->data), binary->size, true)); }
  catch (const Error &e) { s->error = e.text; return nullptr; }
}
bool wasm_module_validate(wasm_store_t *s, const wasm_byte_vec_t *binary) {
  s->error.clear();
  try { compile(reinterpret_cast<const uint8_t *>(binary->data), binary->size, false); return true; }
  catch (const Error &e) { s->error = e.text; return false; }
}
void wasm_module_imports(const wasm_module_t *module, wasm_importtype_vec_t *out) {
  const Module &m = module->kept->m;
  wasm_importtype_vec_new_uninitialized(out, m.imports.size());
  for (size_t i = 0; i < m.imports.size(); i++) out->data[i] = new wasm_importtype_t{name_of(m.imports[i].module), name_of(m.imports[i].name), externtype(m, m.imports[i].kind, m.imports[i].index)};
}
void wasm_module_exports(const wasm_module_t *module, wasm_exporttype_vec_t *out) {
  const Module &m = module->kept->m;
  wasm_exporttype_vec_new_uninitialized(out, m.exports.size());
  for (size_t i = 0; i < m.exports.size(); i++) out->data[i] = new wasm_exporttype_t{name_of(m.exports[i].name), externtype(m, m.exports[i].kind, m.exports[i].index)};
}
void wasm_module_serialize(const wasm_module_t *module, wasm_byte_vec_t *out) { wasm_byte_vec_new(out, module->kept->m.size, reinterpret_cast<const char *>(module->kept->m.bytes)); }
wasm_module_t *wasm_module_deserialize(wasm_store_t *s, const wasm_byte_vec_t *bytes) { return wasm_module_new(s, bytes); }
wasm_shared_module_t *wasm_module_share(const wasm_module_t *m) { return new wasm_shared_module_t{m->kept}; }
wasm_module_t *wasm_module_obtain(wasm_store_t *s, const wasm_shared_module_t *m) { return new wasm_module_t(s, m->kept); }
void wasm_shared_module_delete(wasm_shared_module_t *m) { delete m; }
size_t cwasm_module_custom_sections(const wasm_module_t *module, const char *name, size_t size, wasm_byte_vec_t *out, size_t room) {
  const Module &m = module->kept->m; size_t found = 0;
  Reader r{m.bytes, m.bytes + 8, m.bytes + m.size};
  while (!r.done()) {
    const uint8_t id = r.u8(); const uint32_t n = r.u32(); const uint8_t *const end = r.p + n;
    if (id == 0) { const uint32_t k = r.u32(); if (k == size && !memcmp(r.p, name, k)) { if (found < room) out[found] = {size_t(end - r.p - k), reinterpret_cast<char *>(const_cast<uint8_t *>(r.p + k))}; found++; } }
    r.p = end;
  }
  return found;
}
}

// ---- instances ----
namespace {
// The value of the constant expression at `at`, which `parse` has checked
Slot evaluate(wasm_instance_t *i, uint32_t at) {
  const Module &m = i->kept->m; Reader r{m.bytes, m.bytes + at, m.bytes + m.size}; std::vector<Slot> s;
  for (;;) {
    Slot v{}; const uint8_t o = r.u8();
    switch (o) {
      case 0x41: v.i = uint32_t(r.s32()); break;
      case 0x42: v.l = uint64_t(r.s64()); break;
      case 0x43: memcpy(&v, r.p, 4); r.skip(4); break;
      case 0x44: memcpy(&v, r.p, 8); r.skip(8); break;
      case 0xfd: r.u32(); memcpy(&v, r.p, 16); r.skip(16); break;
      case 0x23: { const uint32_t g = r.u32(); v = i->globals[g] ? i->globals[g]->cell : i->values[g]; break; }
      case 0xd0: r.s33(); break;
      case 0xd2: { const uint32_t f = r.u32(); v.i = f < m.nfi ? place_of(i->functions[f]) : i->library->base + m.slot[f]; break; }
      case 0x0b: return s.back();
      default: {
        const Slot b = s.back(); s.pop_back(); const Slot a = s.back(); s.pop_back();
        switch (o) {
          case 0x6a: v.i = a.i + b.i; break; case 0x6b: v.i = a.i - b.i; break; case 0x6c: v.i = a.i * b.i; break;
          case 0x7c: v.l = a.l + b.l; break; case 0x7d: v.l = a.l - b.l; break; case 0x7e: v.l = a.l * b.l; break;
        }
      }
    }
    s.push_back(v);
  }
}

[[noreturn]] void unlinkable(const Module &m, size_t i, const char *what) {
  bad("Import #%u \"%.*s\" \"%.*s\": %s", unsigned(i), int(m.imports[i].module.n > 60 ? 60 : m.imports[i].module.n), m.imports[i].module.at, int(m.imports[i].name.n > 60 ? 60 : m.imports[i].name.n), m.imports[i].name.at, what);
}
void take_imports(wasm_instance_t *o, const wasm_extern_vec_t *imports) {
  Kept &k = *o->kept; const Module &m = k.m;
  if ((imports ? imports->size : 0) < m.imports.size()) bad("%u imports are needed", unsigned(m.imports.size()));
  for (size_t i = 0; i < m.imports.size(); i++) {
    const Import &x = m.imports[i]; wasm_extern_t *const e = imports->data[i];
    static const wasm_ref_t::Is kinds[] = {wasm_ref_t::Func, wasm_ref_t::TableObject, wasm_ref_t::MemoryObject, wasm_ref_t::GlobalObject, wasm_ref_t::Tag};
    static const char *const needs[] = {"function import requires a callable", "table import requires a WebAssembly.Table", "memory import must be a WebAssembly.Memory object", "global import must be a number, valid Wasm reference, or WebAssembly.Global object", "tag import requires a WebAssembly.Tag"};
    if (!e || e->is != kinds[x.kind]) unlinkable(m, i, needs[x.kind]);
    if (e->store != o->store) unlinkable(m, i, "it belongs to another store");
    switch (x.kind) {
      case kFunc: { auto *f = static_cast<wasm_func_t *>(e); if (f->type != k.types[m.funcs[x.index]]) unlinkable(m, i, "imported function does not match the expected type"); o->functions[x.index] = f; break; }
      case kTable: {
        auto *t = static_cast<wasm_table_t *>(e); const Limits &l = m.tables[x.index].lim;
        if (outside(k.types, m.tables[x.index].type) != t->type) unlinkable(m, i, "imported table does not match the expected type");
        if (t->is64 != l.is64) unlinkable(m, i, "imported table has another index type");
        if (t->size < l.min) unlinkable(m, i, "table import has fewer elements than the initial size needed");
        if (l.has_max && (!t->has_max || t->most > l.max)) unlinkable(m, i, "table import has a larger maximum size than the module's declared maximum, or none");
        o->tables.push_back(t); break;
      }
      case kMemory: {
        auto *t = static_cast<wasm_memory_t *>(e); const Limits &l = m.memories[x.index]; const Region &r = *t->region;
        if (r.shared != l.shared) unlinkable(m, i, l.shared ? "mismatch in shared state of memory, declared = 1, imported = 0" : "mismatch in shared state of memory, declared = 0, imported = 1");
        if (r.is64 != l.is64) unlinkable(m, i, "imported memory has another index type");
        if (r.pages < l.min) unlinkable(m, i, "memory import has fewer pages than the declared initial size");
        if (l.has_max && (!t->has_max || r.most > l.max)) unlinkable(m, i, "memory import has a larger maximum size than the module's declared maximum, or none");
        o->memories.push_back(t); break;
      }
      case kGlobal: {
        auto *g = static_cast<wasm_global_t *>(e); const Global &l = m.globals[x.index];
        if (g->mut != l.mut) unlinkable(m, i, "imported global does not match the expected mutability");
        if (const Type want = outside(k.types, l.type); l.mut ? want != g->type : !matches(g->type, want)) unlinkable(m, i, "imported global does not match the expected type");
        o->globals[x.index] = g; break;
      }
      default: { auto *t = static_cast<wasm_tag_t *>(e); if (t->type != k.types[m.tags[x.index]]) unlinkable(m, i, "imported tag does not match the expected type"); o->tags.push_back(t); }
    }
  }
}
template <class T> T *unheld(T *o) { o->handles--; o->store->handles--; return o; }

wasm_memory_t *new_memory(wasm_store_t *s, uint64_t min, uint64_t max, bool has_max, bool shared, bool is64) {
  if (min > 65535 || (has_max && max < min)) return nullptr;
  auto r = std::make_shared<Region>(); r->shared = shared; r->is64 = is64; r->pages = uint32_t(min); r->most = has_max && max < 65536 ? uint32_t(max) : 65536;
  size_t room = min * kPage;
  if (shared) { // it never moves, so it has its room from the start: all of it if that is not too much
    const size_t most = r->most >= 4096 ? (size_t(4096) * kPage > room ? size_t(4096) * kPage : room) : size_t(r->most) * kPage;
    room = most;
  }
  Process &p = process(); Locked l(p.lock);
  s->fresh_bytes += room;
  if (shared && p.bytes.make) { r->at = static_cast<uint8_t *>(p.bytes.make(room ? room : 1)); if (!r->at) return nullptr; r->end = p.bytes.end; r->room = room; p.over[r->at] = r; auto *m = new wasm_memory_t(s); m->region = std::move(r); m->has_max = has_max; return m; }
  uint8_t *at = take(room);
  if (!at) { collect(s); at = take(room); }
  if (!at && shared) at = take(room = min * kPage);
  if (!at) return nullptr;
  r->at = at; r->room = room;
  auto *m = new wasm_memory_t(s); m->region = std::move(r); m->has_max = has_max;
  return m;
}
wasm_table_t *new_table(wasm_store_t *s, Type type, uint64_t min, uint64_t max, bool has_max, bool is64, uint32_t value) {
  auto *t = new wasm_table_t(s, type); t->has_max = has_max; t->is64 = is64; if (has_max) t->most = max;
  if (!table_grow(t, uint32_t(min), value)) { release(t); return nullptr; }
  return t;
}

void fill(wasm_instance_t *o, std::vector<uint64_t> &context) {
  Kept &k = *o->kept; const Module &m = k.m; const Layout &l = m.layout; Library *const lib = o->library;
  uint8_t *const c = reinterpret_cast<uint8_t *>(context.data());
  const auto set = [&](uint32_t g, uint32_t v) { memcpy(c + l.at[g], &v, 4); };
  const auto address = [](const void *p) { return uint32_t(reinterpret_cast<uintptr_t>(p)); };
  set(l.inst, address(&lib->head)); set(l.stack, o->store->stack);
  for (uint32_t i = 0; i < m.memories.size(); i++) { const Region &r = *o->memories[i]->region; const uint32_t at = l.memories + 4 * i, n = r.size(); set(at, address(r.at)); set(at + 1, n); set(at + 2, n ? n - 3 : 0); set(at + 3, n ? n - 7 : 0); }
  for (uint32_t i = 0; i < m.tables.size() && i < o->tables.size(); i++) { set(l.tables + 2 * i, address(o->tables[i]->at)); set(l.tables + 2 * i + 1, o->tables[i]->size); }
  for (uint32_t i = 0; i < m.nfi; i++) set(l.funcs + i, o->functions[i]->place);
  for (uint32_t i = 0; i < m.tags.size(); i++) set(l.tags + i, address(o->tags[i]));
  for (uint32_t i = 0; i < m.long_ids.size(); i++) set(l.ids + i, k.types[m.long_ids[i]]->id);
  for (uint32_t i = 0; i < m.globals.size(); i++) {
    if (m.globals[i].cell) set(l.globals + i, address(&o->globals[i]->cell));
    else memcpy(c + l.at[l.globals + i], o->globals[i] ? &o->globals[i]->cell : &o->values[i], slotBytes(m.globals[i].type));
  }
}

// Everything up to the start function; throws `Error` for what cannot be linked, and gives a trap for what goes wrong after
wasm_trap_t *instantiate(wasm_instance_t *o, const wasm_extern_vec_t *imports) {
  Kept &k = *o->kept; const Module &m = k.m; wasm_store_t *const s = o->store; Process &p = process();
  o->functions.assign(m.funcs.size(), nullptr); o->globals.assign(m.globals.size(), nullptr); o->values.assign(m.globals.size(), Slot{});
  o->no_data.assign(m.datas.size(), false); o->no_elem.assign(m.elems.size(), false);
  take_imports(o, imports);
  {
    Locked l(p.lock);
    o->library = open(k); o->library->kept = o->kept;
  }
  Library *const lib = o->library; lib->head.instance = o;
  if (!s->stack) s->stack = stack_end();
  if (m.has_tail && s->tail.empty()) s->tail.resize(4 + 1000 * 4 + 4);
  lib->head.tail = s->tail.data() ? reinterpret_cast<uint32_t *>((reinterpret_cast<uintptr_t>(s->tail.data()) + 15) & ~uintptr_t(15)) : nullptr;
  for (uint32_t f = 0; f < m.funcs.size(); f++) {
    if (!m.slot[f]) continue;
    const uint32_t place = lib->base + m.slot[f];
    if (f >= m.nfi) { place_at(place) = {k.types[m.funcs[f]], o, f, m.tail_body[f] ? lib->base + m.tail_body[f] : 0}; continue; }
    wasm_func_t *const x = o->functions[f]; lib->functions[f] = x;
    if (!x->place) { x->place = place; x->library = lib; lib->pins++; place_at(place) = {x->type, x, 0, 0}; }
  }
  for (uint32_t i = m.nmi; i < m.memories.size(); i++) {
    const Limits &l = m.memories[i];
    wasm_memory_t *const x = new_memory(s, l.min, l.max, l.has_max, l.shared, l.is64);
    if (!x) return new wasm_trap_t(s, "WebAssembly.Instance(): Out of memory: Cannot allocate Wasm memory for new instance", kTraps);
    o->memories.push_back(unheld(x));
  }
  for (uint32_t i = m.nxi; i < m.tags.size(); i++) o->tags.push_back(unheld(new wasm_tag_t(s, k.types[m.tags[i]])));
  std::vector<bool> exported(m.globals.size());
  for (const Export &e : m.exports) if (e.kind == kGlobal) exported[e.index] = true;
  for (uint32_t i = m.ngi; i < m.globals.size(); i++) {
    const Global &g = m.globals[i]; const Slot v = evaluate(o, g.init);
    if (!g.cell && !exported[i]) { o->values[i] = v; continue; }
    auto *x = unheld(new wasm_global_t(s, outside(k.types, g.type), g.mut)); x->cell = v; o->globals[i] = x;
  }
  for (uint32_t i = m.nti; i < m.tables.size(); i++) {
    const Table &t = m.tables[i]; const uint32_t v = t.init ? evaluate(o, t.init).i : 0;
    wasm_table_t *const x = new_table(s, outside(k.types, t.type), t.lim.min, t.lim.max, t.lim.has_max, t.lim.is64, v);
    if (!x) return new wasm_trap_t(s, "WebAssembly.Instance(): Out of memory: Cannot allocate Wasm table for new instance", kTraps);
    o->tables.push_back(unheld(x));
  }
  {
    Locked l(process().lock);
    for (uint32_t i = 0; i < m.memories.size(); i++) o->memories[i]->region->users.push_back({lib, i, s});
    for (uint32_t i = 0; i < m.tables.size(); i++) o->tables[i]->users.push_back({lib, i, s});
  }
  std::vector<uint64_t> context(m.layout.bytes / 8 + 2);
  fill(o, context);
  reinterpret_cast<uint32_t (*)(void *)>(lib->init)(context.data());

  Running running(s);
  try {
    for (uint32_t i = 0; i < m.elems.size(); i++) {
      const Elem &e = m.elems[i];
      if (e.mode == 0) {
        const Slot at = evaluate(o, e.offset); const uint64_t d = m.tables[e.table].lim.is64 ? at.l : at.i;
        if (d > 0xffffffff) trap(kTrapTable);
        table_init(o, uint32_t(d), 0, e.n, e.table, i);
      }
      if (e.mode != 1) o->no_elem[i] = true;
    }
    for (uint32_t i = 0; i < m.datas.size(); i++) {
      const Data &d = m.datas[i]; if (!d.active) continue;
      const Slot v = evaluate(o, d.offset); const uint64_t at = m.memories[d.memory].is64 ? v.l : v.i; const Region &r = *o->memories[d.memory]->region;
      if (at > r.size() || d.n > r.size() - at) trap(kTrapData);
      memcpy(r.at + at, m.bytes + d.at, d.n);
      o->no_data[i] = true;
    }
  } catch (const Unwound &u) { in_flight.header = nullptr; return held(u.exn->trap); }
  if (m.start < 0) return nullptr;
  const uint32_t place = m.start < m.nfi ? place_of(o->functions[size_t(m.start)]) : lib->base + m.slot[size_t(m.start)];
  uint64_t none[2];
  return enter(s, k.types[m.funcs[size_t(m.start)]], place, none);
}

// A place in the table for a host's function that no module imports: a module that only passes it on gives it one
void give_place(wasm_func_t *f) {
  std::unique_ptr<wasm_functype_t> t(functype(f->type));
  std::vector<uint8_t> bytes{0, 'a', 's', 'm', 1, 0, 0, 0}, types{1};
  encode(types, t.get()); section(bytes, 1, types); section(bytes, 2, {1, 0, 0, 0, 0}); section(bytes, 7, {1, 0, 0, 0});
  auto *o = new wasm_instance_t(f->store, compile(bytes.data(), bytes.size(), true));
  wasm_extern_t *in[1] = {f}; const wasm_extern_vec_t imports{1, in};
  if (wasm_trap_t *trap = instantiate(o, &imports)) release(trap);
  release(o);
}
} // namespace

extern "C" {
wasm_instance_t *wasm_instance_new(wasm_store_t *s, const wasm_module_t *module, const wasm_extern_vec_t *imports, wasm_trap_t **out) {
  maybe_collect(s); s->error.clear();
  if (out) *out = nullptr;
  auto *o = new wasm_instance_t(s, module->kept);
  try {
    wasm_trap_t *const trap = instantiate(o, imports);
    if (!trap) return o;
    if (out) *out = trap; else release(trap);
  } catch (const Error &e) { s->error = e.text; }
  release(o);
  return nullptr;
}
void wasm_instance_exports(const wasm_instance_t *o, wasm_extern_vec_t *out) {
  const Module &m = o->kept->m;
  wasm_extern_vec_new_uninitialized(out, m.exports.size());
  for (size_t i = 0; i < m.exports.size(); i++) {
    const Export &e = m.exports[i]; wasm_extern_t *x = nullptr;
    switch (e.kind) {
      case kFunc: x = e.index < m.nfi ? o->functions[e.index] : function_at(o->library->base + m.slot[e.index]); break;
      case kTable: x = o->tables[e.index]; break;
      case kMemory: x = o->memories[e.index]; break;
      case kGlobal: x = o->globals[e.index]; break;
      case kTag: x = o->tags[e.index]; break;
    }
    out->data[i] = held(x);
  }
}

// ---- functions ----
static wasm_func_t *new_function(wasm_store_t *s, const wasm_functype_t *t) {
  try { return new wasm_func_t(s, record(t)); } catch (const Error &e) { s->error = e.text; return nullptr; }
}
wasm_func_t *wasm_func_new(wasm_store_t *s, const wasm_functype_t *t, wasm_func_callback_t f) { auto *o = new_function(s, t); if (o) o->plain = f; return o; }
wasm_func_t *wasm_func_new_with_env(wasm_store_t *s, const wasm_functype_t *t, wasm_func_callback_with_env_t f, void *env, void (*end)(void *)) {
  auto *o = new_function(s, t); if (o) { o->with_env = f; o->env = env; o->env_end = end; } return o;
}
wasm_functype_t *wasm_func_type(const wasm_func_t *f) { return functype(f->type); }
size_t wasm_func_param_arity(const wasm_func_t *f) { return f->type->params.size(); }
size_t wasm_func_result_arity(const wasm_func_t *f) { return f->type->results.size(); }
uint32_t cwasm_func_index(const wasm_func_t *f) { return f->index; }
void *cwasm_func_host_env(const wasm_func_t *f) { return f->env; }
wasm_trap_t *wasm_func_call(const wasm_func_t *f, const wasm_val_vec_t *args, wasm_val_vec_t *results) {
  const TypeRecord *const t = f->type; wasm_store_t *const s = f->store;
  if (!f->instance) return f->with_env ? f->with_env(f->env, args, results) : f->plain(args, results);
  maybe_collect(s);
  alignas(16) uint8_t few[256]; std::unique_ptr<uint64_t[]> many(t->bytes > sizeof few ? new uint64_t[t->bytes / 8 + 1] : nullptr);
  uint8_t *const buffer = many ? reinterpret_cast<uint8_t *>(many.get()) : few;
  uint32_t at = 0; for (size_t i = 0; i < t->params.size(); i++) { put(buffer + at, t->params[i], args->data[i]); at += slotBytes(t->params[i]); }
  if (wasm_trap_t *trap = enter(s, t, f->place, buffer)) return trap;
  at = 0; for (size_t i = 0; i < t->results.size(); i++) { get(buffer + at, t->results[i], &results->data[i]); at += slotBytes(t->results[i]); }
  return nullptr;
}
wasm_trap_t *cwasm_func_call_raw(const wasm_func_t *f, void *values) {
  maybe_collect(f->store);
  return enter(f->store, f->type, place_of(const_cast<wasm_func_t *>(f)), values); }

// ---- globals, tables, memories ----
wasm_global_t *wasm_global_new(wasm_store_t *s, const wasm_globaltype_t *t, const wasm_val_t *v) {
  auto *g = new wasm_global_t(s, type_of_kind(t->content.kind), t->mut == WASM_VAR); put(g->cell.v, g->type, *v); return g;
}
wasm_globaltype_t *wasm_global_type(const wasm_global_t *g) { return new wasm_globaltype_t(valtype(g->type), g->mut ? WASM_VAR : WASM_CONST); }
void wasm_global_get(const wasm_global_t *g, wasm_val_t *out) { get(g->cell.v, g->type, out); }
void wasm_global_set(wasm_global_t *g, const wasm_val_t *v) { put(g->cell.v, g->type, *v); }

wasm_table_t *wasm_table_new(wasm_store_t *s, const wasm_tabletype_t *t, wasm_ref_t *init) {
  const Type type = type_of_kind(t->element.kind);
  if (t->limits.min > 10000000 || t->limits.max < t->limits.min) return nullptr;
  return new_table(s, type, t->limits.min, t->limits.max, t->limits.max != wasm_limits_max_default, false, number(type, init));
}
wasm_tabletype_t *wasm_table_type(const wasm_table_t *t) { return new wasm_tabletype_t(valtype(t->type), {t->size, t->has_max && t->most < 0xffffffff ? uint32_t(t->most) : wasm_limits_max_default}); }
wasm_ref_t *wasm_table_get(const wasm_table_t *t, wasm_table_size_t i) { return i < t->size ? reference(t->type, t->at[i].value) : nullptr; }
bool wasm_table_set(wasm_table_t *t, wasm_table_size_t i, wasm_ref_t *r) {
  if (i >= t->size) return false;
  const uint32_t v = number(t->type, r); t->at[i] = {v, type_number(t->type, v)}; return true;
}
wasm_table_size_t wasm_table_size(const wasm_table_t *t) { return t->size; }
bool wasm_table_grow(wasm_table_t *t, wasm_table_size_t n, wasm_ref_t *init) { return table_grow(t, n, number(t->type, init)); }

wasm_memory_t *wasm_memory_new(wasm_store_t *s, const wasm_memorytype_t *t) {
  maybe_collect(s);
  return new_memory(s, t->limits.min, t->limits.max, t->limits.max != wasm_limits_max_default, t->shared, false);
}
wasm_memorytype_t *wasm_memory_type(const wasm_memory_t *m) { return new wasm_memorytype_t({m->region->pages, m->has_max ? m->region->most : wasm_limits_max_default}, m->region->shared); }
byte_t *wasm_memory_data(wasm_memory_t *m) { return reinterpret_cast<byte_t *>(m->region->at); }
size_t wasm_memory_data_size(const wasm_memory_t *m) { return m->region->size(); }
wasm_memory_pages_t wasm_memory_size(const wasm_memory_t *m) { return m->region->pages; }
bool wasm_memory_grow(wasm_memory_t *m, wasm_memory_pages_t n) { return grow(m->store, m->region.get(), n) >= 0; }
int32_t cwasm_memory_grow(wasm_memory_t *m, uint32_t n) { return grow(m->store, m->region.get(), n); }
bool cwasm_memory_is_shared(const wasm_memory_t *m) { return m->region->shared; }
wasm_shared_memory_t *cwasm_memory_share(const wasm_memory_t *m) { return new wasm_shared_memory_t{m->region}; }
wasm_memory_t *cwasm_memory_obtain(wasm_store_t *s, const wasm_shared_memory_t *m) { auto *o = new wasm_memory_t(s); o->region = m->region; o->has_max = true; return o; }
void cwasm_shared_memory_delete(wasm_shared_memory_t *m) { delete m; }
void cwasm_shared_bytes(const cwasm_bytes_t *b) { Locked l(process().lock); process().bytes = *b; }
wasm_memory_t *cwasm_memory_over(wasm_store_t *s, void *bytes, uint32_t pages, uint32_t most) {
  Process &p = process(); Locked l(p.lock); std::shared_ptr<Region> r;
  if (const auto o = p.over.find(bytes); o != p.over.end()) r = o->second.lock();
  if (!r) {
    const size_t room = p.bytes.room && bytes ? p.bytes.room(bytes) : 0;
    if (room == 0 || pages > room / kPage || pages > most) return nullptr;
    r = std::make_shared<Region>(); r->at = static_cast<uint8_t *>(bytes); r->room = room / kPage * kPage; r->pages = pages; r->most = most < 65536 ? most : 65536; r->shared = true;
    p.bytes.keep(bytes); r->end = p.bytes.end; p.over[bytes] = r;
  }
  auto *m = new wasm_memory_t(s); m->region = std::move(r); m->has_max = true; return m;
}
void cwasm_module_bytes(const wasm_module_t *m, wasm_byte_vec_t *b) { *b = {m->kept->m.size, reinterpret_cast<char *>(m->kept->bytes.get())}; }
uint32_t cwasm_growths(const wasm_store_t *s) { return s->growths; }

// ---- tags, exceptions, traps, foreign objects ----
wasm_tag_t *cwasm_tag_new(wasm_store_t *s, const wasm_functype_t *t) { try { return new wasm_tag_t(s, record(t)); } catch (const Error &e) { s->error = e.text; return nullptr; } }
wasm_functype_t *cwasm_tag_type(const wasm_tag_t *t) { return functype(t->type, WASM_EXTERN_TAG); }
wasm_tag_t *cwasm_js_tag(wasm_store_t *s) {
  if (!s->js_tag) { wasm_functype_t *t = wasm_functype_new_1_0(wasm_valtype_new_externref()); s->js_tag = cwasm_tag_new(s, t); wasm_functype_delete(t); }
  return s->js_tag;
}
wasm_exn_t *cwasm_exn_new(wasm_store_t *s, const wasm_tag_t *tag, const wasm_val_vec_t *v) {
  uint32_t n = 0; for (Type t : tag->type->params) n += slotBytes(t);
  auto *e = new wasm_exn_t(s, const_cast<wasm_tag_t *>(tag), n);
  uint32_t at = 0; for (size_t i = 0; i < tag->type->params.size(); i++) { put(e->body->values + at, tag->type->params[i], v->data[i]); at += slotBytes(tag->type->params[i]); }
  return e;
}
wasm_tag_t *cwasm_exn_tag(const wasm_exn_t *e) { return e->body->tag; }
void cwasm_exn_values(const wasm_exn_t *e, wasm_val_vec_t *out) {
  const auto &p = e->body->tag->type->params; wasm_val_vec_new_uninitialized(out, p.size());
  uint32_t at = 0; for (size_t i = 0; i < p.size(); i++) { get(e->body->values + at, p[i], &out->data[i]); at += slotBytes(p[i]); }
}
wasm_exn_t *cwasm_ref_as_exn(wasm_ref_t *r) { return r && r->is == wasm_ref_t::Exn ? static_cast<wasm_exn_t *>(r) : nullptr; }
wasm_ref_t *cwasm_exn_as_ref(wasm_exn_t *e) { return e; }
wasm_trap_t *cwasm_trap_of_exn(const wasm_exn_t *e) { auto *t = new wasm_trap_t(e->store, "wasm exception"); t->exn = const_cast<wasm_exn_t *>(e); return t; }
wasm_exn_t *cwasm_trap_exn(const wasm_trap_t *t) { return t->exn; }
bool cwasm_trap_is_stack_overflow(const wasm_trap_t *t) { return t->code == kTrapStack; }

wasm_trap_t *wasm_trap_new(wasm_store_t *s, const wasm_message_t *m) { return new wasm_trap_t(s, std::string(m->data, m->size && !m->data[m->size - 1] ? m->size - 1 : m->size)); }
void wasm_trap_message(const wasm_trap_t *t, wasm_message_t *out) { wasm_byte_vec_new(out, t->message.size() + 1, t->message.c_str()); }
wasm_frame_t *wasm_trap_origin(const wasm_trap_t *) { return nullptr; }
void wasm_trap_trace(const wasm_trap_t *, wasm_frame_vec_t *out) { *out = {0, nullptr}; }
void wasm_frame_delete(wasm_frame_t *f) { delete f; }
wasm_frame_t *wasm_frame_copy(const wasm_frame_t *) { return new wasm_frame_t; }
wasm_instance_t *wasm_frame_instance(const wasm_frame_t *) { return nullptr; }
uint32_t wasm_frame_func_index(const wasm_frame_t *) { return 0; }
size_t wasm_frame_func_offset(const wasm_frame_t *) { return 0; }
size_t wasm_frame_module_offset(const wasm_frame_t *) { return 0; }
wasm_foreign_t *wasm_foreign_new(wasm_store_t *s) { return new wasm_foreign_t(s); }

// ---- references ----
#define REFERENCE(name) \
  void wasm_##name##_delete(wasm_##name##_t *o) { release(o); } \
  wasm_##name##_t *wasm_##name##_copy(const wasm_##name##_t *o) { return held(const_cast<wasm_##name##_t *>(o)); } \
  bool wasm_##name##_same(const wasm_##name##_t *a, const wasm_##name##_t *b) { return a == b; } \
  void *wasm_##name##_get_host_info(const wasm_##name##_t *o) { return o->info; } \
  void wasm_##name##_set_host_info(wasm_##name##_t *o, void *info) { o->info = info; o->info_end = nullptr; } \
  void wasm_##name##_set_host_info_with_finalizer(wasm_##name##_t *o, void *info, void (*end)(void *)) { o->info = info; o->info_end = end; }
#define KIND(name, which) \
  REFERENCE(name) \
  wasm_ref_t *wasm_##name##_as_ref(wasm_##name##_t *o) { return o; } \
  const wasm_ref_t *wasm_##name##_as_ref_const(const wasm_##name##_t *o) { return o; } \
  wasm_##name##_t *wasm_ref_as_##name(wasm_ref_t *r) { return r && (which) ? static_cast<wasm_##name##_t *>(r) : nullptr; } \
  const wasm_##name##_t *wasm_ref_as_##name##_const(const wasm_ref_t *r) { return r && (which) ? static_cast<const wasm_##name##_t *>(r) : nullptr; }
#define EXTERNAL(name, object) \
  wasm_extern_t *wasm_##name##_as_extern(wasm_##name##_t *o) { return o; } \
  const wasm_extern_t *wasm_##name##_as_extern_const(const wasm_##name##_t *o) { return o; } \
  wasm_##name##_t *wasm_extern_as_##name(wasm_extern_t *e) { return e && e->is == wasm_ref_t::object ? static_cast<wasm_##name##_t *>(e) : nullptr; } \
  const wasm_##name##_t *wasm_extern_as_##name##_const(const wasm_extern_t *e) { return e && e->is == wasm_ref_t::object ? static_cast<const wasm_##name##_t *>(e) : nullptr; }
REFERENCE(ref)
KIND(func, r->is == wasm_ref_t::Func)
KIND(global, r->is == wasm_ref_t::GlobalObject)
KIND(table, r->is == wasm_ref_t::TableObject)
KIND(memory, r->is == wasm_ref_t::MemoryObject)
KIND(trap, r->is == wasm_ref_t::TrapObject)
KIND(foreign, r->is == wasm_ref_t::Foreign)
KIND(module, r->is == wasm_ref_t::ModuleObject)
KIND(instance, r->is == wasm_ref_t::InstanceObject)
KIND(extern, r->is <= wasm_ref_t::Tag)
EXTERNAL(func, Func)
EXTERNAL(global, GlobalObject)
EXTERNAL(table, TableObject)
EXTERNAL(memory, MemoryObject)
wasm_tag_t *cwasm_extern_as_tag(wasm_extern_t *e) { return e && e->is == wasm_ref_t::Tag ? static_cast<wasm_tag_t *>(e) : nullptr; }
wasm_extern_t *cwasm_tag_as_extern(wasm_tag_t *t) { return t; }
wasm_externkind_t wasm_extern_kind(const wasm_extern_t *e) {
  static const wasm_externkind_t kinds[] = {WASM_EXTERN_FUNC, WASM_EXTERN_GLOBAL, WASM_EXTERN_TABLE, WASM_EXTERN_MEMORY, WASM_EXTERN_TAG};
  return kinds[e->is];
}
wasm_externtype_t *wasm_extern_type(const wasm_extern_t *e) {
  switch (e->is) {
    case wasm_ref_t::Func: return wasm_func_type(static_cast<const wasm_func_t *>(e));
    case wasm_ref_t::GlobalObject: return wasm_global_type(static_cast<const wasm_global_t *>(e));
    case wasm_ref_t::TableObject: return wasm_table_type(static_cast<const wasm_table_t *>(e));
    case wasm_ref_t::MemoryObject: return wasm_memory_type(static_cast<const wasm_memory_t *>(e));
    default: return cwasm_tag_type(static_cast<const wasm_tag_t *>(e));
  }
}

// ---- types of the API ----
wasm_valtype_t *wasm_valtype_new(wasm_valkind_t k) { return new wasm_valtype_t{k, type_of_kind(k)}; }
void wasm_valtype_delete(wasm_valtype_t *t) { delete t; }
wasm_valtype_t *wasm_valtype_copy(const wasm_valtype_t *t) { return new wasm_valtype_t(*t); }
wasm_valkind_t wasm_valtype_kind(const wasm_valtype_t *t) { return t->kind; }
wasm_functype_t *wasm_functype_new(wasm_valtype_vec_t *p, wasm_valtype_vec_t *r) { auto *t = new wasm_functype_t; t->params = *p; t->results = *r; return t; }
const wasm_valtype_vec_t *wasm_functype_params(const wasm_functype_t *t) { return &t->params; }
const wasm_valtype_vec_t *wasm_functype_results(const wasm_functype_t *t) { return &t->results; }
wasm_globaltype_t *wasm_globaltype_new(wasm_valtype_t *c, wasm_mutability_t m) { auto *t = new wasm_globaltype_t(*c, m); delete c; return t; }
const wasm_valtype_t *wasm_globaltype_content(const wasm_globaltype_t *t) { return &t->content; }
wasm_mutability_t wasm_globaltype_mutability(const wasm_globaltype_t *t) { return t->mut; }
wasm_tabletype_t *wasm_tabletype_new(wasm_valtype_t *e, const wasm_limits_t *l) { auto *t = new wasm_tabletype_t(*e, *l); delete e; return t; }
const wasm_valtype_t *wasm_tabletype_element(const wasm_tabletype_t *t) { return &t->element; }
const wasm_limits_t *wasm_tabletype_limits(const wasm_tabletype_t *t) { return &t->limits; }
static wasm_memorytype_t *memorytype(const wasm_limits_t *l, bool shared) {
  if (l->min > 65536 || (l->max != wasm_limits_max_default && (l->max > 65536 || l->max < l->min))) return nullptr;
  return new wasm_memorytype_t(*l, shared);
}
wasm_memorytype_t *wasm_memorytype_new(const wasm_limits_t *l) { return memorytype(l, false); }
wasm_memorytype_t *cwasm_memorytype_new_shared(const wasm_limits_t *l) { return l->max == wasm_limits_max_default ? nullptr : memorytype(l, true); }
bool cwasm_memorytype_is_shared(const wasm_memorytype_t *t) { return t->shared; }
const wasm_limits_t *wasm_memorytype_limits(const wasm_memorytype_t *t) { return &t->limits; }
wasm_externkind_t wasm_externtype_kind(const wasm_externtype_t *t) { return t->kind; }
void wasm_externtype_delete(wasm_externtype_t *t) { delete t; }
wasm_externtype_t *wasm_externtype_copy(const wasm_externtype_t *t) { return t->copy(); }
#define TYPE(name, number) \
  void wasm_##name##_delete(wasm_##name##_t *t) { delete t; } \
  wasm_##name##_t *wasm_##name##_copy(const wasm_##name##_t *t) { return t->copy(); } \
  wasm_externtype_t *wasm_##name##_as_externtype(wasm_##name##_t *t) { return t; } \
  const wasm_externtype_t *wasm_##name##_as_externtype_const(const wasm_##name##_t *t) { return t; } \
  wasm_##name##_t *wasm_externtype_as_##name(wasm_externtype_t *t) { return t->kind == number ? static_cast<wasm_##name##_t *>(t) : nullptr; } \
  const wasm_##name##_t *wasm_externtype_as_##name##_const(const wasm_externtype_t *t) { return t->kind == number ? static_cast<const wasm_##name##_t *>(t) : nullptr; }
TYPE(functype, WASM_EXTERN_FUNC)
TYPE(globaltype, WASM_EXTERN_GLOBAL)
TYPE(tabletype, WASM_EXTERN_TABLE)
TYPE(memorytype, WASM_EXTERN_MEMORY)
wasm_functype_t *cwasm_externtype_as_tag_functype(const wasm_externtype_t *t) { return t->kind == WASM_EXTERN_TAG ? static_cast<wasm_functype_t *>(const_cast<wasm_externtype_t *>(t)) : nullptr; }

wasm_importtype_t *wasm_importtype_new(wasm_name_t *m, wasm_name_t *n, wasm_externtype_t *t) { return new wasm_importtype_t{*m, *n, t}; }
void wasm_importtype_delete(wasm_importtype_t *t) { if (t) { wasm_byte_vec_delete(&t->module); wasm_byte_vec_delete(&t->name); delete t->type; delete t; } }
wasm_importtype_t *wasm_importtype_copy(const wasm_importtype_t *t) { auto *c = new wasm_importtype_t{{}, {}, t->type->copy()}; wasm_byte_vec_copy(&c->module, &t->module); wasm_byte_vec_copy(&c->name, &t->name); return c; }
const wasm_name_t *wasm_importtype_module(const wasm_importtype_t *t) { return &t->module; }
const wasm_name_t *wasm_importtype_name(const wasm_importtype_t *t) { return &t->name; }
const wasm_externtype_t *wasm_importtype_type(const wasm_importtype_t *t) { return t->type; }
wasm_exporttype_t *wasm_exporttype_new(wasm_name_t *n, wasm_externtype_t *t) { return new wasm_exporttype_t{*n, t}; }
void wasm_exporttype_delete(wasm_exporttype_t *t) { if (t) { wasm_byte_vec_delete(&t->name); delete t->type; delete t; } }
wasm_exporttype_t *wasm_exporttype_copy(const wasm_exporttype_t *t) { auto *c = new wasm_exporttype_t{{}, t->type->copy()}; wasm_byte_vec_copy(&c->name, &t->name); return c; }
const wasm_name_t *wasm_exporttype_name(const wasm_exporttype_t *t) { return &t->name; }
const wasm_externtype_t *wasm_exporttype_type(const wasm_exporttype_t *t) { return t->type; }

// ---- values and vectors ----
void wasm_val_delete(wasm_val_t *v) { if (v->kind >= WASM_EXTERNREF) { release(v->of.ref); v->of.ref = nullptr; } }
void wasm_val_copy(wasm_val_t *out, const wasm_val_t *v) { *out = *v; if (v->kind >= WASM_EXTERNREF) held(v->of.ref); }
#define VECTOR(name, element, copy, end) \
  void wasm_##name##_vec_new_empty(wasm_##name##_vec_t *out) { *out = {0, nullptr}; } \
  void wasm_##name##_vec_new_uninitialized(wasm_##name##_vec_t *out, size_t n) { *out = {n, n ? static_cast<element *>(calloc(n, sizeof(element))) : nullptr}; } \
  void wasm_##name##_vec_new(wasm_##name##_vec_t *out, size_t n, element const from[]) { wasm_##name##_vec_new_uninitialized(out, n); if (n) memcpy(out->data, from, n * sizeof(element)); } \
  void wasm_##name##_vec_copy(wasm_##name##_vec_t *out, const wasm_##name##_vec_t *from) { \
    wasm_##name##_vec_new_uninitialized(out, from->size); for (size_t i = 0; i < from->size; i++) { element *to = &out->data[i]; element const *x = &from->data[i]; copy; } } \
  void wasm_##name##_vec_delete(wasm_##name##_vec_t *v) { for (size_t i = 0; i < v->size; i++) { element *x = &v->data[i]; (void)x; end; } free(v->data); *v = {0, nullptr}; }
#define POINTERS(name) VECTOR(name, wasm_##name##_t *, *to = *x ? wasm_##name##_copy(*x) : nullptr, if (*x) wasm_##name##_delete(*x))
VECTOR(byte, wasm_byte_t, *to = *x, )
VECTOR(val, wasm_val_t, wasm_val_copy(to, x), wasm_val_delete(x))
POINTERS(valtype) POINTERS(functype) POINTERS(globaltype) POINTERS(tabletype) POINTERS(memorytype) POINTERS(externtype) POINTERS(importtype) POINTERS(exporttype)
POINTERS(frame) POINTERS(extern)
} // extern "C"
