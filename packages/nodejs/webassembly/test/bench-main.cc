// SPDX-License-Identifier: MIT
// bench-main <bench.wasm>: the functions of bench.c translated, beside the same ones linked into this program (-DGUEST)
#include "../wasm.h"
#include <cstdio>
#include <ctime>
#include <fstream>
#include <sstream>
#include <string>
extern "C" { uint32_t bench_hash(uint32_t), bench_sort(uint32_t), bench_matrix(uint32_t), bench_calls(uint32_t), bench_map(uint32_t); }
static double now() { timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return double(t.tv_sec) * 1e3 + double(t.tv_nsec) / 1e6; }
int main(int argc, char **argv) {
  struct { const char *name; uint32_t (*own)(uint32_t); uint32_t n; } all[] = {{"bench_hash", bench_hash, 150}, {"bench_sort", bench_sort, 40}, {"bench_matrix", bench_matrix, 80}, {"bench_calls", bench_calls, 32}, {"bench_map", bench_map, 400}};
  const std::string only = argc > 2 ? argv[2] : ""; const bool own = only == "own";
  std::ifstream f(argv[1], std::ios::binary); std::stringstream b; b << f.rdbuf(); std::string s = b.str();
  wasm_store_t *store = wasm_store_new(wasm_engine_new()); const wasm_byte_vec_t bytes{s.size(), s.data()};
  wasm_module_t *m = wasm_module_new(store, &bytes); if (!m) { puts("refused"); return 1; }
  const wasm_extern_vec_t none{0, nullptr}; wasm_instance_t *i = wasm_instance_new(store, m, &none, nullptr); if (!i) { puts("no instance"); return 1; }
  wasm_exporttype_vec_t names; wasm_module_exports(m, &names); wasm_extern_vec_t x; wasm_instance_exports(i, &x);
  if (only == "call") { // a call of next to nothing
    for (size_t k = 0; k < x.size; k++) if (std::string(wasm_exporttype_name(names.data[k])->data, wasm_exporttype_name(names.data[k])->size) == "bench_calls") {
      wasm_val_t a, r; a.kind = WASM_I32; a.of.i32 = 1; const wasm_val_vec_t av{1, &a}; wasm_val_vec_t rv{1, &r}; const double t0 = now();
      for (int n = 0; n < 100000; n++) wasm_func_call(wasm_extern_as_func(x.data[k]), &av, &rv);
      printf("%.0f ns a call\n", (now() - t0) * 10);
    }
    return 0;
  }
  for (auto &w : all) for (size_t k = 0; k < x.size; k++) if (std::string(wasm_exporttype_name(names.data[k])->data, wasm_exporttype_name(names.data[k])->size) == w.name && (only.empty() || own || only == w.name)) {
    wasm_val_t a, r; a.kind = WASM_I32; a.of.i32 = int32_t(w.n); const wasm_val_vec_t av{1, &a}; wasm_val_vec_t rv{1, &r}; uint32_t mine = 0;
    for (int again = 0; again < 2; again++) { const double t0 = now(); if (own) mine = w.own(w.n); else { if (wasm_trap_t *t = wasm_func_call(wasm_extern_as_func(x.data[k]), &av, &rv)) { wasm_message_t text; wasm_trap_message(t, &text); printf("trap: %s\n", text.data); return 1; } mine = uint32_t(r.of.i32); } const double t1 = now();
      printf("%s %u: %.1f ms\n", w.name, mine, t1 - t0); }
  }
}
