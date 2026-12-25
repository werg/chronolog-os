#!@bash@
# SPDX-License-Identifier: MIT
# The C/C++ compiler a Python package build sees (meson's cross file, setuptools' CC/LDSHARED).
# Compiles and links with wasi-sdk for wasm32-wasip1 with Wasm exception handling (C++ exceptions
# and setjmp/longjmp over exnref, the OS `wasm-eh-v1` profile). An extension module (`-shared`):
#   static (@side@ = 0): no position-independent code, and the link becomes one relocatable object
#     (pyext-link.mjs) that an interpreter image links in;
#   side (@side@ = 1): position-independent code, and the link is a side module (dylink.0) for the
#     interpreter's dlopen. It links no library of its own: libc, libc++, libsetjmp and the Python
#     C API are imports that the dynamic interpreter exports (image.mjs --dynamic).
# libchronolog-posix's headers come ahead of wasi-libc's, as for the interpreter (cpython.nix).
# @driver@ is clang or clang++.
set -u
side=@side@
# SIMD of fixed width, which gives the same bits everywhere; the runtime refuses the relaxed kind.
flags=(-msimd128 -fwasm-exceptions -mllvm -wasm-use-legacy-eh=false -mllvm -wasm-enable-sjlj
  -isystem @posix@/include -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_GETPID -D_WASI_EMULATED_MMAN
  "-ffile-prefix-map=${NIX_BUILD_TOP:-/build}=/build")
# A side module binds a symbol it defines with default visibility to its own definition only through
# a GOT entry; a weak function it calls directly becomes an `env` import that the loader binds only
# from a module loaded earlier, so it is refused. pybind11 gives its exception classes default
# visibility under libc++ (to share them between modules); in a side module they stay in its own
# hidden namespace, as every other pybind11 symbol does.
[ $side = 1 ] && flags+=(-fPIC -DPYBIND11_EXPORT_EXCEPTION=)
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
    # Link-time optimization would compile at link time, where the exception and setjmp/longjmp
    # lowering above does not apply (matplotlib sets b_lto).
    -flto|-flto=*|-ffat-lto-objects|-fno-fat-lto-objects) ;;
    # GNU ld options wasm-ld does not have; meson and setuptools add them to every link.
    -Wl,--as-needed|-Wl,--no-as-needed|-Wl,--allow-shlib-undefined|-Wl,--no-undefined|-Wl,--start-group|-Wl,--end-group|-Wl,-z,relro|-Wl,-z,now|-Wl,-z,noexecstack|-Wl,-O1|-Wl,--version-script=*|-Wl,-soname,*) ;;
    *) args+=("$a") ;;
  esac
done
if [ $compile = 0 ] && [ $shared = 1 ] && [ $side = 1 ]; then
  # Libraries the interpreter exports whole are imports, not archives to link in (image.mjs
  # exportedArchives): libc, libm, zlib, the C++ runtime.
  sideargs=()
  for a in "${args[@]}"; do
    case "$a" in
      -lc|-lm|-ldl|-lpthread|-lrt|-lutil|-lz|-lc++|-lc++abi|-lstdc++|-lunwind|-lsetjmp|-lwasi-emulated-*) ;;
      *) sideargs+=("$a") ;;
    esac
  done
  exec @sdk@/bin/@driver@ "${flags[@]}" "${sideargs[@]}" -shared -nostdlib -Wl,--no-entry \
    -Wl,--unresolved-symbols=import-dynamic -Wl,--export=__wasm_call_ctors -Wl,--strip-debug
fi
if [ $compile = 0 ] && [ $shared = 1 ]; then
  # An extension module link. Sources on the line are compiled first by this wrapper ("$0").
  exec @node@ @link@ @sdk@ "$0" "$@"
fi
if [ $compile = 1 ] || [ $# = 0 ]; then
  exec @sdk@/bin/@driver@ "${flags[@]}" "${args[@]}"
fi
# An executable: configure and meson probes, or a build-time helper the build never runs.
exec @sdk@/bin/@driver@ "${flags[@]}" "${args[@]}" -L@posix@/lib -lchronolog-posix-base -lunwind -lsetjmp \
  -lwasi-emulated-signal -lwasi-emulated-process-clocks -lwasi-emulated-mman
