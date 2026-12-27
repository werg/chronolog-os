// SPDX-License-Identifier: MIT
// load-main <module>...: what parsing, translating and loading each costs in the system
#include "../cwasm.h"
#include "../translate.h"
#include <cstdio>
#include <ctime>
#include <fstream>
#include <sstream>
static double now() { timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return double(t.tv_sec) * 1e3 + double(t.tv_nsec) / 1e6; }
int main(int argc, char **argv) {
  wasm_store_t *store = wasm_store_new(wasm_engine_new());
  for (int i = 1; i < argc; i++) {
    std::ifstream f(argv[i], std::ios::binary); std::stringstream b; b << f.rdbuf(); const std::string s = b.str();
    const double t0 = now(); cwasm::Module m; cwasm::parse(m, reinterpret_cast<const uint8_t *>(s.data()), uint32_t(s.size()));
    const double t1 = now(); const size_t n = cwasm::translate(m).size(); const double t2 = now();
    const wasm_byte_vec_t bytes{s.size(), const_cast<char *>(s.data())}; wasm_module_t *module = wasm_module_new(store, &bytes); const double t3 = now();
    printf("%s: %zu -> %zu bytes, parse %.1f ms, translate %.1f ms, all of wasm_module_new %.1f ms%s\n", argv[i], s.size(), n, t1 - t0, t2 - t1, t3 - t2, module ? "" : cwasm_error(store)); fflush(stdout);
  }
}
