#!/bin/sh
# Rebuild main.wasm and libprompt.so with wasi-sdk 34 (clang 23), the compiler of the OS's cc, with
# cc's flags (packages/nix-autoport/clang/driver.c) and the dynamic-linking flags of Chronolog's
# docs/WASI_DYNAMIC_LINKING.md:
#   WASI_SDK=$(nix build --no-link --print-out-paths .#autoport.clang.sdk) ./build.sh
# The main is an ordinary executable that exports everything it links; -u keeps aligned_alloc,
# which the host calls to place a side module's data.
# start-directory.c is what every program built by the OS's cc has: without it wasi-libc starts at "/",
# and the kernel, which resolves dlopen's relative paths, is never told of the directory in PWD.
set -eu
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
CC="$WASI_SDK/bin/clang --target=wasm32-wasip1 -Oz -ffile-prefix-map=$PWD=. -mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false"
$CC -s -o main.wasm main.c ../../../packages/nix-autoport/start-directory.c -Wl,--export-all -Wl,--export-table -Wl,--growable-table \
  -Wl,--allow-undefined-file=chronolog-dl.syms -Wl,-u,aligned_alloc
$CC -fPIC -c libprompt.c -o "$tmp/libprompt.o"
$CC -shared -nostdlib -Wl,--no-entry -Wl,--unresolved-symbols=import-dynamic -Wl,--export=__wasm_call_ctors \
  -Wl,--experimental-pic -o libprompt.so "$tmp/libprompt.o"
sha256sum main.wasm libprompt.so
