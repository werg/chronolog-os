#!/usr/bin/env bash
# Type-check Bun's Rust for Chronolog OS (nothing is linked yet).
#
#   port.sh <work dir> <step...>      steps: src codegen libc check      (in that order)
#
# Wants in the environment:
#   BUN_SRC        Bun v1.5.0 sources, `bun install --frozen-lockfile` done; codegen writes into its build/
#   WEBKIT         oven-sh/WebKit at the revision build-jsc.sh names
#   SDK            wasi-sdk 34
#   POSIX_INCLUDE  include/ of the built C library (packages/wasi-posix, as build-jsc.sh's `posix` step makes it)
# and on PATH: bun (1.5.0), rustup's cargo with nightly-2026-11-14 and rust-src, bindgen 0.73, python3, patch, curl.
# Every step should run under a memory limit.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
W=$(mkdir -p "$1" && cd "$1" && pwd); shift
: "${BUN_SRC:?}" "${WEBKIT:?}" "${SDK:?}" "${POSIX_INCLUDE:?}"
export RUSTUP_TOOLCHAIN=${RUSTUP_TOOLCHAIN:-nightly-2026-11-14}
LIBC=0.2.191
CODEGEN=$BUN_SRC/build/debug-codegen/codegen

src() {
  rm -rf "$W/port" "$W/rs/libc"; mkdir -p "$W/port" "$W/rs/libc"   # bun.patch points at ../rs/libc
  vendor lolhtml cloudflare/lol-html 725ce499aa9b71e38b7a2d0a9fbb6d7294a4079e
  vendor rust-argon2 sru-systems/rust-argon2 ed81866f163f0c7026aa6fd8388adf37242eb32a
  tar -C "$BUN_SRC" --exclude=./node_modules --exclude=./build --exclude=./test --exclude=./bench --exclude=./docs -cf - . | tar -C "$W/port" -xf -
  patch -d "$W/port" -p1 -s < "$HERE/bun.patch"
  curl -sSfL "https://static.crates.io/crates/libc/libc-$LIBC.crate" | tar -C "$W/rs/libc" --strip-components=1 -xzf -
  patch -d "$W/rs/libc" -p1 -s < "$HERE/libc.patch"
}
vendor() {  # name repository commit: what Bun's build fetches and its Cargo workspace names
  [ -e "$BUN_SRC/vendor/$1/Cargo.toml" ] && return
  mkdir -p "$BUN_SRC/vendor/$1"
  curl -sSfL "https://github.com/$2/archive/$3.tar.gz" | tar -C "$BUN_SRC/vendor/$1" --strip-components=1 -xzf -
}
codegen() {
  (cd "$BUN_SRC" && BUN_WEBKIT_PATH=$WEBKIT bun scripts/build.ts --mode=codegen)
  # The AOT compiler's tables: otherwise only a configured native build (clang 23) makes them
  bun "$HERE/gen-aot.ts" "$BUN_SRC" "$WEBKIT" "$CODEGEN"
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
    cargo check --workspace --lib --keep-going --target wasm32-wasip1-threads -Zbuild-std=std,panic_abort \
    --message-format=json > "$W/check.json" 2> "$W/check.err") || true
  (cd "$W/port" && cargo metadata --format-version=1 > "$W/meta.json")
  python3 -I "$HERE/err.py" "$W/meta.json" "$W/check.json" "$W/check.err"
}
for step in "$@"; do case "$step" in src|codegen|libc|check) "$step" ;; *) echo "no step $step" >&2; exit 2 ;; esac; done
