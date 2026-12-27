// SPDX-License-Identifier: MIT
// fuzz-main <directory of modules without imports>: calls every export of each and prints what comes of it, as fuzz.ts does in another engine
#include "../cwasm.h"
#include <algorithm>
#include <cinttypes>
#include <cstdio>
#include <cstring>
#include <dirent.h>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>
static uint32_t rnd; static uint32_t next() { rnd = uint32_t(uint64_t(rnd) * 48271 % 2147483647); return rnd; }
static std::string show(const wasm_val_t &v) {
  char b[40]; uint64_t l = 0; memcpy(&l, &v.of, 8);
  switch (v.kind) {
    case WASM_I32: case WASM_F32: if (v.kind == WASM_F32 && (l & 0x7fffffff) > 0x7f800000) return "nan"; snprintf(b, sizeof b, "%" PRIx32, uint32_t(l)); return b;
    case WASM_I64: case WASM_F64: if (v.kind == WASM_F64 && (l & ~(1ull << 63)) > 0x7ffull << 52) return "nan"; snprintf(b, sizeof b, "%" PRIx64, l); return b;
    default: return v.of.ref ? "ref" : "null";
  }
}
int main(int, char **argv) {
  std::vector<std::string> files; DIR *d = opendir(argv[1]); while (const dirent *e = readdir(d)) if (strstr(e->d_name, ".wasm")) files.push_back(e->d_name);
  closedir(d); std::sort(files.begin(), files.end());
  for (const std::string &file : files) {
    wasm_store_t *store = wasm_store_new(wasm_engine_new());
    std::ifstream f(std::string(argv[1]) + "/" + file, std::ios::binary); std::stringstream b; b << f.rdbuf(); std::string s = b.str();
    printf("%s", file.c_str()); fflush(stdout);
    const wasm_byte_vec_t bytes{s.size(), s.data()}; wasm_module_t *m = wasm_module_new(store, &bytes);
    if (!m) { printf(" refused %s\n", cwasm_error(store)); wasm_store_delete(store); continue; }
    const wasm_extern_vec_t none{0, nullptr}; wasm_trap_t *trap = nullptr; wasm_instance_t *i = wasm_instance_new(store, m, &none, &trap);
    const auto why = [&](wasm_trap_t *t) { if (cwasm_trap_exn(t)) return std::string("exception"); wasm_message_t x; wasm_trap_message(t, &x); std::string r = x.data; wasm_byte_vec_delete(&x); wasm_trap_delete(t); return r; };
    if (!i) { printf(" not instantiated: %s\n", trap ? why(trap).c_str() : cwasm_error(store)); wasm_module_delete(m); wasm_store_delete(store); continue; }
    printf("\n");
    wasm_exporttype_vec_t names; wasm_module_exports(m, &names); wasm_extern_vec_t x; wasm_instance_exports(i, &x); rnd = 12345;
    for (int round = 0; round < 3; round++) for (size_t k = 0; k < x.size; k++) {
      wasm_func_t *fn = wasm_extern_as_func(x.data[k]); if (!fn) continue;
      wasm_functype_t *t = wasm_func_type(fn); const wasm_valtype_vec_t *p = wasm_functype_params(t), *r = wasm_functype_results(t); bool odd = false;
      std::vector<wasm_val_t> a(p->size + 1), o(r->size + 1);
      for (size_t n = 0; n < p->size; n++) {
        a[n].kind = wasm_valtype_kind(p->data[n]); odd |= a[n].kind == WASM_V128 || a[n].kind == WASM_EXNREF; a[n].of.i64 = 0; const uint32_t v = next() % 7 ? next() % 100 : next();
        switch (a[n].kind) { case WASM_I32: a[n].of.i32 = int32_t(v); break; case WASM_I64: a[n].of.i64 = v; break; case WASM_F32: a[n].of.f32 = float(v); break; case WASM_F64: a[n].of.f64 = v; break; default: a[n].of.ref = nullptr; }
      }
      for (size_t n = 0; n < r->size; n++) { const auto kind = wasm_valtype_kind(r->data[n]); odd |= kind == WASM_V128 || kind == WASM_EXNREF; }
      wasm_functype_delete(t);
      if (odd) continue;
      const wasm_val_vec_t av{a.size() - 1, a.data()}; wasm_val_vec_t ov{o.size() - 1, o.data()};
      printf("  %zu:", k); fflush(stdout);
      if (wasm_trap_t *t2 = wasm_func_call(fn, &av, &ov)) printf(" %s\n", why(t2).c_str());
      else { for (size_t n = 0; n < ov.size; n++) { printf(" %s", show(ov.data[n]).c_str()); wasm_val_delete(&ov.data[n]); } printf("\n"); }
    }
    for (size_t k = 0; k < x.size; k++) {
      if (wasm_memory_t *mem = wasm_extern_as_memory(x.data[k])) {
        const uint8_t *q = reinterpret_cast<uint8_t *>(wasm_memory_data(mem)); const size_t n = wasm_memory_data_size(mem); uint32_t h = 1;
        for (size_t at = 0; at + 4 <= n; at += 4) { uint32_t w; memcpy(&w, q + at, 4); h = (h ^ w) * 16777619u; h ^= h >> 15; }
        printf("  %zu: memory %zu %x\n", k, n, h);
      } else if (wasm_table_t *tab = wasm_extern_as_table(x.data[k])) printf("  %zu: table %u\n", k, wasm_table_size(tab));
      else if (wasm_global_t *g = wasm_extern_as_global(x.data[k])) { wasm_val_t v; wasm_global_get(g, &v); if (v.kind == WASM_V128 || v.kind == WASM_EXNREF) continue; printf("  %zu: global %s\n", k, show(v).c_str()); wasm_val_delete(&v); }
    }
    wasm_extern_vec_delete(&x); wasm_exporttype_vec_delete(&names); wasm_instance_delete(i); wasm_module_delete(m); wasm_store_delete(store);
  }
}
