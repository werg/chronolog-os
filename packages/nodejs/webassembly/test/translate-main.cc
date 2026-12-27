// SPDX-License-Identifier: MIT
// translate <in.wasm> [out.so], or paths of modules on stdin: the translation alone, on any machine. Each `x.wasm` from stdin gives `x.so`, and a line
#include "../translate.h"
#include <chrono>
#include <cstdio>
#include <iostream>
static bool one(const char *from, const char *to, bool time) {
  FILE *f = fopen(from, "rb"); if (!f) { perror(from); return false; }
  std::vector<uint8_t> in; uint8_t buffer[65536]; size_t n;
  while ((n = fread(buffer, 1, sizeof buffer, f)) > 0) in.insert(in.end(), buffer, buffer + n);
  fclose(f); in.shrink_to_fit(); // so that a checker of memory sees a read past the end
  try {
    const auto t0 = std::chrono::steady_clock::now();
    cwasm::Module m; cwasm::parse(m, in.data(), uint32_t(in.size()));
    const auto out = cwasm::translate(m);
    const auto t1 = std::chrono::steady_clock::now();
    if (time) fprintf(stderr, "%zu -> %zu bytes, %lld us\n", in.size(), out.size(), (long long)std::chrono::duration_cast<std::chrono::microseconds>(t1 - t0).count());
    if (to) { FILE *o = fopen(to, "wb"); fwrite(out.data(), 1, out.size(), o); fclose(o); }
    return true;
  } catch (const cwasm::Error &e) { fprintf(time ? stderr : stdout, "refused: %s\n", e.text.c_str()); return false; }
}
int main(int argc, char **argv) {
  if (argc > 1) return one(argv[1], argc > 2 ? argv[2] : nullptr, true) ? 0 : 2;
  for (std::string line; std::getline(std::cin, line);) if (one(line.c_str(), (line.substr(0, line.size() - 5) + ".so").c_str(), false)) puts("ok");
}
