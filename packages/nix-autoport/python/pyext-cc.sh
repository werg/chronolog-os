#!@bash@
# SPDX-License-Identifier: MIT
# The C/C++ compiler a Python package build sees (meson's cross file, setuptools' CC/LDSHARED).
# Compiles and links with wasi-sdk for wasm32-wasip1 with Wasm exception handling (C++ exceptions
# and setjmp/longjmp over exnref, the OS `wasm-eh-v1` profile) and without position-independent
# code. A `-shared` link -- an extension module -- becomes one relocatable object instead (see
# pyext-link.mjs); the interpreter image links those objects statically, as there is no dlopen.
# libchronolog-posix's headers come ahead of wasi-libc's, as for the interpreter (cpython.nix).
# @driver@ is clang or clang++.
set -u
flags=(-fwasm-exceptions -mllvm -wasm-use-legacy-eh=false -mllvm -wasm-enable-sjlj
  -isystem @posix@/include -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_GETPID -D_WASI_EMULATED_MMAN
  "-ffile-prefix-map=${NIX_BUILD_TOP:-/build}=/build")
args=()
compile=0
shared=0
for a in "$@"; do
  case "$a" in
    # A compile or preprocess is a compile whatever else is on the line (meson's cython sanity
    # check compiles with `-c -o x.so`; probes add -shared to compiles).
    -c|-S|-E|-M|-MM|-fsyntax-only) compile=1; args+=("$a") ;;
    -shared) shared=1 ;;
    -fPIC|-fpic|-fPIE|-fpie|-pie|-pthread) ;;
    # GNU ld options wasm-ld does not have; meson and setuptools add them to every link.
    -Wl,--as-needed|-Wl,--no-as-needed|-Wl,--allow-shlib-undefined|-Wl,--no-undefined|-Wl,--start-group|-Wl,--end-group|-Wl,-z,relro|-Wl,-z,now|-Wl,-z,noexecstack|-Wl,-O1|-Wl,--version-script=*|-Wl,-soname,*) ;;
    *) args+=("$a") ;;
  esac
done
if [ $compile = 0 ] && [ $shared = 1 ]; then
  # An extension module link. Sources on the line are compiled first by this wrapper ("$0").
  exec @node@ @link@ @sdk@ "$0" "$@"
fi
if [ $compile = 1 ] || [ $# = 0 ]; then
  exec @sdk@/bin/@driver@ "${flags[@]}" "${args[@]}"
fi
# An executable: configure and meson probes, or a build-time helper the build never runs.
exec @sdk@/bin/@driver@ "${flags[@]}" "${args[@]}" -L@posix@/lib -lchronolog-posix -lunwind -lsetjmp \
  -lwasi-emulated-signal -lwasi-emulated-process-clocks -lwasi-emulated-mman
