#!/usr/bin/env bash
# Links Bun for Chronolog OS: link.sh <work dir>, after `port.sh … staticlib` and build-c.py. Writes <work dir>/bun.names.wasm
# (before spill.py) and, when it links, <work dir>/bun.wasm.
# Wants SDK, POSIX (the built C library: build/ and include/), JSC_BUILD, ICU (lib/), RUST_LIB (libbun_executable.a), and Node 24
# as NODE or `node`.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
: "${SDK:?}" "${POSIX:?}" "${JSC_BUILD:?}" "${ICU:?}" "${RUST_LIB:?}"
W=$(cd "$1" && pwd)
TARGET="--target=wasm32-wasip1-threads --sysroot=$SDK/share/wasi-sysroot -pthread"
EH="-fwasm-exceptions -mllvm -wasm-use-legacy-eh=false -mllvm -wasm-enable-sjlj"
DEFINES="-D_GNU_SOURCE -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_MMAN -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_GETPID"

# `ar` keeps one member for each name, and two directories have files of the same name
mkdir -p "$W/link"
# Rust declares the C library's functions itself, so it would miss the names that the library's headers give some of them
python3 "$HERE/link/renames.py" "$POSIX/include" "$RUST_LIB" "$W/link/rust.a"
"$SDK/bin/llvm-ranlib" "$W/link/rust.a"
RUST_LIB=$W/link/rust.a
"$SDK/bin/clang" $TARGET $DEFINES -O2 -I"$HERE/epoll/include" -isystem "$POSIX/include" -c "$HERE/epoll/epoll.c" -o "$W/link/epoll.o"
C="$SDK/bin/clang $TARGET $DEFINES -O2 -isystem $POSIX/include"
$C -c "$HERE/link/absent.c" -o "$W/link/absent.o"
$C -c "$HERE/link/spawn.c" -o "$W/link/spawn.o"
python3 "$HERE/link/data.py" "$W/port/build/release-codegen/codegen" "$W/link/data.s"
"$SDK/bin/clang" $TARGET -c "$W/link/data.s" -o "$W/link/data.o"
# Native addons are loaded as packages/nodejs loads them, so that one build of an addon serves both: the kernel's dlopen, and the same
# names given to it (packages/nodejs/names.ts takes Node-API's and libuv's from the archives of a directory: Bun's own here)
rm -rf "$W/link/api" && mkdir -p "$W/link/api"
"$SDK/bin/llvm-ar" rcsT "$W/link/api/bun.a" "$W"/obj/bun/*.o
ln -s "$RUST_LIB" "$W/link/api/rust.a"
printf 'dlopen\ndlsym\ndlclose\ndlerror\n' > "$W/link/dl.txt"
"${NODE:-node}" "$HERE/../../nodejs/names.ts" "$SDK/bin/llvm-nm" "$SDK/share/wasi-sysroot" \
  "$(ls "$SDK"/lib/clang/*/lib/wasm32-unknown-wasip1-threads/libclang_rt.builtins.a)" "$POSIX/build/libchronolog-posix.a" \
  "$W/link/api" "$W/link/names.txt"
WRAP=$(printf ',--wrap=%s' close dup2 read write readv writev recv recvfrom recvmsg send sendto sendmsg accept accept4)

link() {
  "$SDK/bin/clang++" $TARGET $EH \
    -Wl,--import-memory,--export-memory,--max-memory=4294967296,--export=__stack_pointer,-z,stack-size=8388608,--stack-first$WRAP \
    -Wl,--error-limit=0,--allow-undefined-file="$W/link/dl.txt",@"$W/link/names.txt" \
    "$W"/obj/bun/*.o "$W"/obj/wasm/*.o "$W"/link/epoll.o "$W"/link/absent.o "$W"/link/spawn.o "$W"/link/data.o \
    "$RUST_LIB" "$W"/obj/boringssl/*.o "$W"/obj/highway/*.o "$W"/obj/sqlite/*.o \
    "$JSC_BUILD"/lib/libJavaScriptCore.a "$JSC_BUILD"/lib/libWTF.a "$JSC_BUILD"/lib/libbmalloc.a \
    "$ICU"/lib/libicui18n.a "$ICU"/lib/libicuuc.a "$ICU"/lib/libicudata.a \
    -L"$POSIX/build" -lchronolog-posix -lwasi-emulated-process-clocks -lwasi-emulated-signal -lwasi-emulated-mman -lwasi-emulated-getpid -lsetjmp -lunwind \
    "$@"
}
# What no library has: a probe for the names and signatures, then a function for each that only fails (absent.txt)
link -Wl,--allow-undefined -o "$W/link/probe.wasm"
python3 "$HERE/link/absent.py" "$W/link/probe.wasm" "$W/link/stubs.s" "$W/link/absent.txt"
"$SDK/bin/clang" $TARGET -c "$W/link/stubs.s" -o "$W/link/stubs.o"
link "$W/link/stubs.o" -Wl,-Map="$W/link/bun.map" -o "$W/link/bun.linked.wasm"
python3 "$HERE/link/crates.py" "$W/port" "$W/link/crates.txt"
# ICU, SQLite and BoringSSL never hold a JavaScript value
python3 "$HERE/link/exempt.py" "$SDK/bin/llvm-nm" "$W/link/exempt.txt" \
  --exempt "$ICU"/lib/libicui18n.a "$ICU"/lib/libicuuc.a "$ICU"/lib/libicudata.a "$W"/obj/sqlite/*.o "$W"/obj/boringssl/*.o \
  --other "$W"/obj/bun/*.o "$W"/obj/wasm/*.o "$W"/obj/highway/*.o "$W"/link/*.o "$RUST_LIB" \
    "$JSC_BUILD"/lib/libJavaScriptCore.a "$JSC_BUILD"/lib/libWTF.a "$JSC_BUILD"/lib/libbmalloc.a
python3 "$HERE/../spill.py" "$W/link/bun.linked.wasm" "$W/bun.names.wasm" "$W/link/crates.txt" "$W/link/exempt.txt"
python3 "$HERE/link/abi.py" "$W/bun.names.wasm" "$W"/obj/bun/*.o "$W"/obj/wasm/*.o "$W"/obj/boringssl/*.o "$W"/obj/highway/*.o \
  "$W"/obj/sqlite/*.o "$W"/link/*.o "$RUST_LIB" "$JSC_BUILD"/lib/libJavaScriptCore.a "$JSC_BUILD"/lib/libWTF.a
"$SDK/bin/llvm-strip" "$W/bun.names.wasm" -o "$W/bun.wasm"
