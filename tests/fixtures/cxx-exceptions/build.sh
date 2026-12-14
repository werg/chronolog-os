#!/bin/sh
# Rebuild main.wasm with wasi-sdk 34 (clang 23), the compiler of the OS's own clang:
#   WASI_SDK=$(nix build --no-link --print-out-paths .#autoport.clang.sdk) ./build.sh
# The compiler emits standard Wasm exceptions; the sysroot's eh/ C++ runtime adds the legacy form.
set -eu
cd "$(dirname "$0")"
"$WASI_SDK/bin/clang++" --target=wasm32-wasip1 -fwasm-exceptions -Oz -s -ffile-prefix-map="$PWD"=. -o main.wasm main.cpp -lunwind
sha256sum main.wasm
