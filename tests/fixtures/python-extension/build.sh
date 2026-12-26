#!/bin/sh
# Rebuild hello.cpython-313-wasm32-wasi-threads.so with the pyext toolchain in side mode (the compiler pip
# builds wheels with: position-independent, a side module for the dynamic interpreter's dlopen)
# against the headers of the CPython it loads into:
#   PYEXT=$(nix build --no-link --print-out-paths .#autoport.python.sideToolchain) \
#   CPYTHON=$(nix build --no-link --print-out-paths .#autoport.python.cpython) ./build.sh
set -eu
cd "$(dirname "$0")"
"$PYEXT/bin/pyext-cc" -shared -O2 -I"$CPYTHON/include/python3.13" -o hello.cpython-313-wasm32-wasi-threads.so hello.c
sha256sum hello.cpython-313-wasm32-wasi-threads.so
