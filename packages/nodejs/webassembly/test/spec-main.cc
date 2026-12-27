// SPDX-License-Identifier: MIT
// spec-main <directory made by spec.ts> [-v] [-to line] [-part k n] [only this file]: runs the specification's tests through wasm.h
#include "../cwasm.h"
#include <cinttypes>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <map>
#include <sstream>
#include <string>
#include <vector>
using std::string;

static wasm_store_t *store;
struct Inst { wasm_module_t *module; wasm_instance_t *instance; std::map<string, wasm_extern_t *> exports; };
static std::map<string, Inst *> registered, named; static std::map<string, wasm_module_t *> defined;
static Inst *last; static wasm_module_t *last_module;
static std::map<string, wasm_foreign_t *> foreigns;

static string unhex(const string &s) { string o; for (size_t i = 1; i + 1 < s.size(); i += 2) o += char(strtol(s.substr(i, 2).c_str(), nullptr, 16)); return o; }
static wasm_foreign_t *foreign(const string &n) { auto &f = foreigns[n]; if (!f) f = wasm_foreign_new(store); return f; }

static wasm_trap_t *ignore(const wasm_val_vec_t *, wasm_val_vec_t *) { return nullptr; }
static Inst *spectest() {
  auto *o = new Inst{};
  const auto func = [&](const char *name, std::vector<wasm_valkind_t> p) {
    wasm_valtype_vec_t params, results; std::vector<wasm_valtype_t *> v; for (auto k : p) v.push_back(wasm_valtype_new(k));
    wasm_valtype_vec_new(&params, v.size(), v.data()); wasm_valtype_vec_new_empty(&results);
    wasm_functype_t *t = wasm_functype_new(&params, &results); o->exports[name] = wasm_func_as_extern(wasm_func_new(store, t, ignore)); wasm_functype_delete(t);
  };
  func("print", {}); func("print_i32", {WASM_I32}); func("print_i64", {WASM_I64}); func("print_f32", {WASM_F32}); func("print_f64", {WASM_F64});
  func("print_i32_f32", {WASM_I32, WASM_F32}); func("print_f64_f64", {WASM_F64, WASM_F64});
  const auto global = [&](const char *name, wasm_val_t v) {
    wasm_globaltype_t *t = wasm_globaltype_new(wasm_valtype_new(v.kind), WASM_CONST); o->exports[name] = wasm_global_as_extern(wasm_global_new(store, t, &v)); wasm_globaltype_delete(t);
  };
  wasm_val_t v; v.kind = WASM_I32; v.of.i32 = 666; global("global_i32", v); v.kind = WASM_I64; v.of.i64 = 666; global("global_i64", v);
  v.kind = WASM_F32; v.of.f32 = 666.6f; global("global_f32", v); v.kind = WASM_F64; v.of.f64 = 666.6; global("global_f64", v);
  wasm_limits_t l{10, 20}; wasm_tabletype_t *t = wasm_tabletype_new(wasm_valtype_new(WASM_FUNCREF), &l); o->exports["table"] = wasm_table_as_extern(wasm_table_new(store, t, nullptr)); wasm_tabletype_delete(t);
  l = {1, 2}; wasm_memorytype_t *m = wasm_memorytype_new(&l); o->exports["memory"] = wasm_memory_as_extern(wasm_memory_new(store, m)); wasm_memorytype_delete(m);
  m = cwasm_memorytype_new_shared(&l); o->exports["shared_memory"] = wasm_memory_as_extern(wasm_memory_new(store, m)); wasm_memorytype_delete(m);
  return o;
}

static string why; // of the last load: "refused", "link" or "trap", and the text
static wasm_module_t *load(const string &path) {
  std::ifstream f(path, std::ios::binary); std::stringstream b; b << f.rdbuf(); const string s = b.str();
  const wasm_byte_vec_t bytes{s.size(), const_cast<char *>(s.data())};
  wasm_module_t *m = wasm_module_new(store, &bytes); if (!m) why = string("refused: ") + cwasm_error(store);
  return m;
}
static string text_of(const wasm_trap_t *t) { wasm_message_t m; wasm_trap_message(t, &m); string s = m.data; wasm_byte_vec_delete(&m); if (cwasm_trap_exn(t)) s = "exception"; return s; }
static Inst *start(wasm_module_t *m) {
  wasm_importtype_vec_t types; wasm_module_imports(m, &types); std::vector<wasm_extern_t *> in; string missing;
  for (size_t i = 0; i < types.size; i++) {
    const wasm_name_t *a = wasm_importtype_module(types.data[i]), *b = wasm_importtype_name(types.data[i]);
    const auto r = registered.find(string(a->data, a->size)); wasm_extern_t *e = nullptr;
    if (r != registered.end()) { const auto x = r->second->exports.find(string(b->data, b->size)); if (x != r->second->exports.end()) e = x->second; }
    if (!e) missing = string(a->data, a->size) + "." + string(b->data, b->size);
    in.push_back(e);
  }
  wasm_importtype_vec_delete(&types);
  if (!missing.empty()) { why = "link: unknown import " + missing; return nullptr; }
  const wasm_extern_vec_t v{in.size(), in.data()}; wasm_trap_t *trap = nullptr;
  wasm_instance_t *i = wasm_instance_new(store, m, &v, &trap);
  if (!i) { why = trap ? "trap: " + text_of(trap) : string("link: ") + cwasm_error(store); if (trap) wasm_trap_delete(trap); return nullptr; }
  auto *o = new Inst{m, i, {}}; wasm_exporttype_vec_t names; wasm_extern_vec_t externs; wasm_module_exports(m, &names); wasm_instance_exports(i, &externs);
  for (size_t k = 0; k < names.size; k++) { const wasm_name_t *n = wasm_exporttype_name(names.data[k]); o->exports[string(n->data, n->size)] = wasm_extern_copy(externs.data[k]); }
  wasm_exporttype_vec_delete(&names); wasm_extern_vec_delete(&externs);
  return o;
}

struct Value { wasm_valkind_t kind; union { uint32_t i; uint64_t l; uint8_t v[16]; wasm_ref_t *ref; }; };
static int lane_bytes(const string &t) { return t == "i8" ? 1 : t == "i16" ? 2 : t[1] == '3' ? 4 : 8; }
static Value parse(const string &s) {
  Value o{}; const size_t c = s.find(':'); const string t = s.substr(0, c), v = s.substr(c + 1);
  if (t == "v128") {
    o.kind = WASM_V128; const size_t d = v.find(':'); const int n = lane_bytes(v.substr(0, d)); std::stringstream l(v.substr(d + 1)); string x; int at = 0;
    while (std::getline(l, x, ',')) { const uint64_t b = strtoull(x.c_str(), nullptr, 16); memcpy(o.v + at, &b, size_t(n)); at += n; }
    return o;
  }
  if (t[0] == 'i' || t[0] == 'f') if (t.size() == 3) { o.kind = t == "i32" ? WASM_I32 : t == "i64" ? WASM_I64 : t == "f32" ? WASM_F32 : WASM_F64; o.l = strtoull(v.c_str(), nullptr, 16); return o; }
  o.kind = t == "externref" ? WASM_EXTERNREF : t == "exnref" ? wasm_valkind_t(WASM_EXNREF) : WASM_FUNCREF;
  o.ref = v == "null" ? nullptr : wasm_foreign_as_ref(foreign(v));
  return o;
}
static bool lane(const string &t, const string &x, uint64_t got) {
  const bool d = t == "f64"; const uint64_t sign = d ? 1ull << 63 : 1u << 31, canon = d ? 0x7ff8ull << 48 : 0x7fc00000u;
  if (x == "nc") return (got & ~sign) == canon;
  if (x == "na") return (got & canon) == canon;
  return strtoull(x.c_str(), nullptr, 16) == got;
}
static bool equal(const string &want, const Value &got) {
  if (const size_t slash = want.find('/'); slash != string::npos) return equal(want.substr(0, slash), got) || equal(want.substr(slash + 1), got);
  const size_t c = want.find(':'); const string t = want.substr(0, c), v = want.substr(c + 1);
  if (t == "v128") {
    if (got.kind != WASM_V128) return false;
    const size_t d = v.find(':'); const string lt = v.substr(0, d); const int n = lane_bytes(lt); std::stringstream l(v.substr(d + 1)); string x; int at = 0;
    while (std::getline(l, x, ',')) { uint64_t b = 0; memcpy(&b, got.v + at, size_t(n)); at += n; if (!lane(lt, x, b)) return false; }
    return true;
  }
  if (t == "i32") return got.kind == WASM_I32 && lane(t, v, got.i);
  if (t == "i64") return got.kind == WASM_I64 && lane(t, v, got.l);
  if (t == "f32") return got.kind == WASM_F32 && lane(t, v, got.i);
  if (t == "f64") return got.kind == WASM_F64 && lane(t, v, got.l);
  if (got.kind < WASM_EXTERNREF) return false;
  if (v == "null" || t == "refnull" || t == "nullref" || t == "nullfuncref" || t == "nullexternref" || t == "nullexnref") return got.ref == nullptr;
  if (v == "any") return got.ref != nullptr;
  return t == "externref" ? got.ref == wasm_foreign_as_ref(foreign(v)) : got.ref != nullptr;
}
static string show(const Value &v) {
  char b[80]; if (v.kind == WASM_V128) { uint64_t x[2]; memcpy(x, v.v, 16); snprintf(b, sizeof b, "v128:%016" PRIx64 "%016" PRIx64, x[1], x[0]); }
  else snprintf(b, sizeof b, "%d:%" PRIx64, v.kind, v.kind >= WASM_EXTERNREF ? uint64_t(uintptr_t(v.ref)) : v.kind == WASM_I32 || v.kind == WASM_F32 ? v.i : v.l);
  return b;
}

// Does what an action says; fills `out`, or gives the trap's text in `trap`; false if it cannot be done
static bool act(std::istringstream &in, std::vector<Value> &out, string &trap) {
  string what, module, field, x; in >> what >> module >> field;
  Inst *const i = module == "-" ? last : named[unhex(module)];
  if (!i) { trap = "no instance"; return false; }
  const auto e = i->exports.find(unhex(field)); if (e == i->exports.end()) { trap = "no such export"; return false; }
  if (what == "get") {
    wasm_global_t *g = wasm_extern_as_global(e->second); wasm_val_t v; wasm_global_get(g, &v);
    Value o{}; o.kind = v.kind; memcpy(&o.l, &v.of, 8); out.push_back(o); return true;
  }
  wasm_func_t *const f = wasm_extern_as_func(e->second); if (!f) { trap = "no function"; return false; }
  std::vector<Value> args; while (in >> x && x != "=") args.push_back(parse(x));
  wasm_functype_t *t = wasm_func_type(f); const wasm_valtype_vec_t *p = wasm_functype_params(t), *r = wasm_functype_results(t); bool vectors = false;
  for (size_t k = 0; k < p->size; k++) vectors |= wasm_valtype_kind(p->data[k]) == WASM_V128;
  for (size_t k = 0; k < r->size; k++) vectors |= wasm_valtype_kind(r->data[k]) == WASM_V128;
  wasm_trap_t *failed;
  if (vectors) {
    std::vector<uint64_t> buffer((p->size + r->size) * 2 + 2); uint8_t *at = reinterpret_cast<uint8_t *>(buffer.data());
    for (const Value &a : args) { memcpy(at, a.v, a.kind == WASM_V128 ? 16 : 8); at += a.kind == WASM_V128 ? 16 : 8; }
    failed = cwasm_func_call_raw(f, buffer.data()); at = reinterpret_cast<uint8_t *>(buffer.data());
    if (!failed) for (size_t k = 0; k < r->size; k++) { Value o{}; o.kind = wasm_valtype_kind(r->data[k]); const size_t n = o.kind == WASM_V128 ? 16 : 8; memcpy(o.v, at, n); at += n; out.push_back(o); }
  } else {
    std::vector<wasm_val_t> a(args.size() + 1), b(r->size + 1);
    for (size_t k = 0; k < args.size(); k++) { a[k].kind = args[k].kind; memcpy(&a[k].of, &args[k].l, 8); }
    const wasm_val_vec_t av{args.size(), a.data()}; wasm_val_vec_t bv{r->size, b.data()};
    failed = wasm_func_call(f, &av, &bv);
    if (!failed) for (size_t k = 0; k < r->size; k++) { Value o{}; o.kind = b[k].kind; memcpy(&o.l, &b[k].of, 8); out.push_back(o); }
  }
  wasm_functype_delete(t);
  if (failed) { trap = text_of(failed); wasm_trap_delete(failed); }
  return true;
}

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  const string dir = argv[1]; bool verbose = false; string only; int last_line = 0, part = 0, parts = 1, files = 0;
  for (int i = 2; i < argc; i++) if (!strcmp(argv[i], "-v")) verbose = true; else if (!strcmp(argv[i], "-to")) last_line = atoi(argv[++i]); else if (!strcmp(argv[i], "-part")) { part = atoi(argv[++i]); parts = atoi(argv[++i]); } else only = argv[i];
  store = wasm_store_new(wasm_engine_new());
  std::ifstream f(dir + "/commands"); string line, file; bool on = true;
  struct Count { int passed = 0, failed = 0, refused = 0; }; std::map<string, Count> counts; Count file_count;
  string suite; bool broken = false; // the current module could not be made, because what it uses is refused
  while (std::getline(f, line)) {
    std::istringstream in(line); string what, a, b; int at; in >> what;
    if (what == "file") {
      in >> file; suite = file.substr(0, file.find('/')); on = files++ % parts != part ? false : only.empty() || file == only || file.substr(file.find('/') + 1) == only;
      registered.clear(); registered["spectest"] = spectest(); named.clear(); defined.clear(); last = nullptr; broken = false;
      if (on && verbose) { printf("%s\n", file.c_str()); fflush(stdout); }
      continue;
    }
    if (!on) continue;
    in >> at; Count &c = counts[suite]; if (last_line && at > last_line) break;
    const auto fail = [&](const string &text) { c.failed++; printf("%s:%d %s: %s\n", file.c_str(), at, what.c_str(), text.substr(0, 300).c_str()); fflush(stdout); };
    if (what == "module" || what == "define") {
      in >> a >> b; broken = false; wasm_module_t *m = load(dir + "/" + a);
      if (!m) { broken = true; last = nullptr; c.refused++; if (verbose) printf("%s:%d %s\n", file.c_str(), at, why.c_str()); continue; }
      last_module = m; if (b != "-") defined[unhex(b)] = m;
      if (what == "define") { c.passed++; continue; }
      last = start(m); if (!last) { broken = true; fail(why); continue; }
      if (b != "-") named[unhex(b)] = last;
      c.passed++;
    } else if (what == "instance") {
      in >> a >> b; wasm_module_t *m = b == "-" ? last_module : defined[unhex(b)]; if (!m) { c.refused++; continue; }
      last = start(m); if (!last) { fail(why); continue; }
      if (a != "-") named[unhex(a)] = last;
      c.passed++;
    } else if (what == "register") {
      in >> a >> b; Inst *i = a == "-" ? last : named[unhex(a)]; if (i) registered[unhex(b)] = i;
    } else if (what == "action" || what == "return") {
      if (broken) { c.refused++; continue; }
      std::vector<Value> got; string trap; std::istringstream copy(line); const bool done = act(in, got, trap);
      if (!done || !trap.empty()) { if (trap == "no instance") c.refused++; else fail("trap: " + trap); continue; }
      if (what == "action") { c.passed++; continue; }
      string x; std::vector<string> want; bool after = false; while (copy >> x) { if (after) want.push_back(x); else if (x == "=") after = true; }
      bool ok = want.size() == got.size(); for (size_t i = 0; ok && i < got.size(); i++) ok = equal(want[i], got[i]);
      if (ok) c.passed++; else { string t = line + "  got"; for (const Value &v : got) t += " " + show(v); fail(t); }
    } else if (what == "trap" || what == "exhaustion" || what == "exception") {
      if (broken) { c.refused++; continue; }
      in >> a; std::vector<Value> got; string trap; const bool done = act(in, got, trap);
      if (!done && trap == "no instance") { c.refused++; continue; }
      if (!done || trap.empty()) { fail("no trap: " + unhex(a) + " " + trap); continue; }
      if ((what == "exception") != (trap == "exception")) { fail("wants " + unhex(a) + ", has " + trap); continue; }
      if (what == "exhaustion" && trap != "Maximum call stack size exceeded") { fail("wants " + unhex(a) + ", has " + trap); continue; }
      c.passed++; if (verbose && what == "trap") printf("  %s = %s\n", unhex(a).c_str(), trap.c_str());
    } else if (what == "invalid" || what == "malformed") {
      in >> a >> b; wasm_module_t *m = load(dir + "/" + a); if (m) { fail("accepted: " + unhex(b)); wasm_module_delete(m); } else c.passed++;
    } else if (what == "unlinkable" || what == "uninstantiable") {
      in >> a >> b; wasm_module_t *m = load(dir + "/" + a); if (!m) { c.refused++; continue; }
      Inst *i = start(m); const string want = what == "unlinkable" ? "link" : "trap";
      if (i) fail("no failure: " + unhex(b)); else if (why.compare(0, 4, want)) fail("wants " + unhex(b) + ", has " + why); else c.passed++;
      wasm_module_delete(m);
    } else c.refused++;
  }
  for (const auto &[name, c] : counts) printf("%s: %d passed, %d failed, %d refused or skipped\n", name.c_str(), c.passed, c.failed, c.refused);
  return 0;
}
