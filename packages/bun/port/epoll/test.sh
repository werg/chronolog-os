#!/usr/bin/env bash
# epoll.c against Linux: test.sh <work dir>, on Linux, with a memory limit. The same test.c is built natively and for the
# kernel, and the two outputs may differ only in lines that start with "differs:".
# Wants SDK (wasi-sdk 34), POSIX (the built C library: build/ and include/), RUN (a command that runs a .wasm there).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
: "${SDK:?}" "${POSIX:?}" "${RUN:?}"
mkdir -p "$1"; cd "$1"
W=--wrap=close,--wrap=dup2,--wrap=read,--wrap=write,--wrap=readv,--wrap=writev,--wrap=recv,--wrap=recvfrom,--wrap=recvmsg,--wrap=send,--wrap=sendto,--wrap=sendmsg,--wrap=accept,--wrap=accept4
"$SDK/bin/clang" --target=wasm32-wasip1-threads --sysroot="$SDK/share/wasi-sysroot" -pthread -O1 -D_GNU_SOURCE \
  -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_MMAN -D_WASI_EMULATED_PROCESS_CLOCKS -I"$HERE/include" -isystem "$POSIX/include" \
  "$HERE/epoll.c" "$HERE/test.c" -o test.wasm -Wl,--import-memory,--export-memory,--max-memory=268435456,$W \
  -L"$POSIX/build" -lchronolog-posix -lwasi-emulated-signal -lwasi-emulated-mman -lwasi-emulated-process-clocks
cc -O1 -pthread "$HERE/test.c" -o test.native
rm -f epoll-test-file
timeout 20 ./test.native > linux.txt
$RUN "$PWD/test.wasm" > wasm.txt
if diff <(grep -v '^differs:' linux.txt) <(grep -v '^differs:' wasm.txt); then echo "same as Linux: $(wc -l < wasm.txt) lines"; else exit 1; fi
