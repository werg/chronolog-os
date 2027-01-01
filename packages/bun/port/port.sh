#!/usr/bin/env bash
# Bun's Rust for Chronolog OS (nothing is linked yet). C and C++: build-c.py.
#
#   port.sh <work dir> <step...>      steps: src deps codegen libc check staticlib      (in that order)
#
# Wants in the environment:
#   BUN_SRC        Bun v1.5.0 sources, `bun install --frozen-lockfile` done; its vendor/ is filled in
#   WEBKIT         oven-sh/WebKit at the revision that ../sources.json names
#   SDK            wasi-sdk 34
#   POSIX_INCLUDE  include/ of the built C library (packages/wasi-posix, as build-jsc.sh's `posix` step makes it)
# and on PATH: bun (1.5.0), rustup's cargo with nightly-2026-11-14 and rust-src, bindgen 0.73, python3, patch, curl.
# Every step should run under a memory limit.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
W=$(mkdir -p "$1" && cd "$1" && pwd); shift
: "${BUN_SRC:?}" "${WEBKIT:?}" "${SDK:?}" "${POSIX_INCLUDE:?}"
export RUSTUP_TOOLCHAIN=${RUSTUP_TOOLCHAIN:-nightly-2026-11-14}
CODEGEN=$W/port/build/release-codegen/codegen

src() {
  rm -rf "$W/port" "$W/rs/libc"; mkdir -p "$W/port" "$W/rs/libc"   # bun.patch points at ../rs/libc
  vendor lolhtml; vendor rust-argon2
  # --anchored: Bun has directories of these names further down, which belong to it. The code generators read docs/, test/ and bench/.
  tar -C "$BUN_SRC" --anchored --exclude=./node_modules --exclude=./build -cf - . | tar -C "$W/port" -xf -
  ln -s "$BUN_SRC/node_modules" "$W/port/node_modules"
  patch -d "$W/port" -p1 -s < "$HERE/bun.patch"
  fetch libc; tar -C "$W/rs/libc" --strip-components=1 -xzf "$W/libc.tar.gz"
  patch -d "$W/rs/libc" -p1 -s < "$HERE/libc.patch"
}
fetch() {  # name in ../sources.json: <work dir>/<name>.tar.gz, unless it is there
  local url hash
  { read -r url; read -r hash; } < <(python3 -Ic 'import base64, json, sys; s = json.load(open(sys.argv[1]))["archives"][sys.argv[2]]; print(s["url"], base64.b64decode(s["hash"][7:]).hex(), sep="\n")' "$HERE/../sources.json" "$1")
  [ -f "$W/$1.tar.gz" ] || curl -sSfL -o "$W/$1.tar.gz" "$url"
  echo "$hash  $W/$1.tar.gz" | sha256sum -c --quiet - >&2 || { echo "port.sh: $url is not the file that was pinned" >&2; rm -f "$W/$1.tar.gz"; exit 1; }
  HASH=$hash
}
vendor() {  # name in ../sources.json: what Bun's build fetches and patches
  local d=$BUN_SRC/vendor/$1 p
  fetch "$1"
  HASH=$({ cat "$HERE/patches/$1"/*.patch 2>/dev/null || true; } | sha256sum | cut -c1-16)-$HASH   # our own patches count too
  [ -e "$d/.port-$HASH" ] && return
  rm -rf "$d"; mkdir -p "$d"
  tar -C "$d" --strip-components=1 -xzf "$W/$1.tar.gz"
  for p in "$BUN_SRC/patches/$1"/*.patch "$HERE/patches/$1"/*.patch; do [ ! -e "$p" ] || patch -d "$d" -p1 -s < "$p"; done
  touch "$d/.port-$HASH"
}
deps() { vendor boringssl; vendor highway; vendor nodejs; }  # the C and C++ that Bun's build fetches, and Node's headers
codegen() {  # in the patched copy: the bindings generator has to lay out for 32-bit pointers
  (cd "$W/port" && BUN_CODEGEN_POINTER_SIZE=4 BUN_WEBKIT_PATH=$WEBKIT bun scripts/build.ts --profile=release --mode=codegen)
  # The AOT compiler's tables: otherwise only a configured native build (clang 23) makes them
  BUN_CODEGEN_POINTER_SIZE=4 bun "$HERE/gen-aot.ts" "$W/port" "$WEBKIT" "$CODEGEN"
}
libc() {  # what `libc` does not declare, from the headers the program will be linked against
  local w=$W/rs/libc/src/wasi
  # gen-libc.py reads the declarations that are there: the generated modules must not be among them
  : > "$w/chronolog.rs"; : > "$w/chronolog_verify.rs"; cp "$HERE/hand.rs" "$w/chronolog_hand.rs"
  cp "$HERE/wrapper.h" "$HERE/used.txt" "$W/"
  (cd "$W" && BINDGEN=$(command -v bindgen) python3 -I "$HERE/gen-libc.py" "$W/rs/libc" used.txt "$SDK" "$POSIX_INCLUDE" "$W/additions.rs")
  { echo '#![allow(clippy::all, non_camel_case_types, non_snake_case, non_upper_case_globals, unsafe_op_in_unsafe_fn, unused_imports, missing_debug_implementations, unreachable_pub)]'
    echo 'use crate::prelude::*;'; echo 'use crate::*;'; cat "$W/additions.rs"; } > "$w/chronolog.rs"
  # Every struct size and integer constant `libc` states for wasi, against C: a difference is a compile error
  (cd "$W" && python3 -I "$HERE/gen-verify.py" "$W/rs/libc" "$SDK" "$POSIX_INCLUDE" "$w/chronolog_verify.rs")
}
check() {
  (cd "$W/port" && BUN_PORT=$W/port BUN_CODEGEN_DIR=$CODEGEN CARGO_TARGET_DIR=$W/target RUSTC_WRAPPER=$HERE/wrap.sh RUSTFLAGS=--cap-lints=warn \
    cargo check --release --workspace --lib --keep-going --target wasm32-wasip1-threads -Zbuild-std=std,panic_abort \
    --message-format=json > "$W/check.json" 2> "$W/check.err") || true
  (cd "$W/port" && cargo metadata --format-version=1 > "$W/meta.json")
  python3 -I "$HERE/err.py" "$W/meta.json" "$W/check.json" "$W/check.err"
}
staticlib() {  # all of Bun's Rust as one archive: <work dir>/target/wasm32-wasip1-threads/release/libbun_executable.a
  # `check` does not see what only fails when code is generated (assertions in generic code): this does.
  # Two jobs: with four, the compiler did not stay within 8 GB.
  (cd "$W/port" && BUN_PORT=$W/port BUN_CODEGEN_DIR=$CODEGEN CARGO_TARGET_DIR=$W/target RUSTC_WRAPPER=$HERE/wrap.sh RUSTFLAGS="--cap-lints=warn -Zlocation-detail=file,line --cfg=bun_codegen_embed" \
    CARGO_BUILD_JOBS=2 CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 CARGO_PROFILE_RELEASE_DEBUG=0 \
    CC_wasm32_wasip1_threads=$SDK/bin/clang CXX_wasm32_wasip1_threads=$SDK/bin/clang++ AR_wasm32_wasip1_threads=$SDK/bin/llvm-ar \
    CFLAGS_wasm32_wasip1_threads="--sysroot=$SDK/share/wasi-sysroot -pthread -isystem $POSIX_INCLUDE" \
    cargo rustc -p bun_executable --lib --release --keep-going --crate-type staticlib --target wasm32-wasip1-threads -Zbuild-std=std,panic_abort)
}
for step in "$@"; do case "$step" in src|deps|codegen|libc|check|staticlib) "$step" ;; *) echo "no step $step" >&2; exit 2 ;; esac; done
