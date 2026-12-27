#!/usr/bin/env bash
# Bun's Rust for Chronolog OS (nothing is linked yet). C and C++: build-c.py.
#
#   port.sh <work dir> <step...>      steps: src deps codegen libc check staticlib      (in that order)
#
# Wants in the environment:
#   BUN_SRC        Bun v1.5.0 sources, `bun install --frozen-lockfile` done; its vendor/ is filled in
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
CODEGEN=$W/port/build/release-codegen/codegen

src() {
  rm -rf "$W/port" "$W/rs/libc"; mkdir -p "$W/port" "$W/rs/libc"   # bun.patch points at ../rs/libc
  vendor lolhtml oven-sh/lol-html 725ce499aa9b71e38b7a2d0a9fbb6d7294a4079e afd83edbe1a2d4accb72e869cd4218bb8665fda2b7cb2c5106fc4be80001a748
  vendor rust-argon2 sru-systems/rust-argon2 ed81866f163f0c7026aa6fd8388adf37242eb32a e77c797444f191faf488d49c76c4f45c10b3d9275e0364ee10b6d05cfbe57baf
  # --anchored: Bun has directories of these names further down, which belong to it. The code generators read docs/, test/ and bench/.
  tar -C "$BUN_SRC" --anchored --exclude=./node_modules --exclude=./build -cf - . | tar -C "$W/port" -xf -
  ln -s "$BUN_SRC/node_modules" "$W/port/node_modules"
  patch -d "$W/port" -p1 -s < "$HERE/bun.patch"
  fetch "https://static.crates.io/crates/libc/libc-$LIBC.crate" 65cd87c9a6d60536580b316ad985726104730a5151c99845f2490428ef91240a "$W/libc.crate"
  tar -C "$W/rs/libc" --strip-components=1 -xzf "$W/libc.crate"
  patch -d "$W/rs/libc" -p1 -s < "$HERE/libc.patch"
}
fetch() {  # url sha256 file
  curl -sSfL -o "$3" "$1"
  echo "$2  $3" | sha256sum -c --quiet - >&2 || { echo "port.sh: $1 is not the file that was pinned" >&2; rm -f "$3"; exit 1; }
}
vendor() {  # name repository commit sha256: what Bun's build fetches and patches, and its Cargo workspace names
  local d=$BUN_SRC/vendor/$1 p
  [ -e "$d/.port-$4" ] && return
  fetch "https://github.com/$2/archive/$3.tar.gz" "$4" "$W/$1.tar.gz"
  rm -rf "$d"; mkdir -p "$d"
  tar -C "$d" --strip-components=1 -xzf "$W/$1.tar.gz"
  for p in "$BUN_SRC/patches/$1"/*.patch; do [ ! -e "$p" ] || patch -d "$d" -p1 -s < "$p"; done
  touch "$d/.port-$4"
}
deps() {  # the C and C++ that Bun's build fetches: BoringSSL, highway and Node's headers, into BUN_SRC/vendor
  vendor boringssl oven-sh/boringssl 3b0ec9f1c48faf732ff266a876053a503da3cb2d f46eb2ffbe23795d11b811ec870c0d440a9bd220f478359426a2f71d378b264d
  vendor highway google/highway 2607d3b5b0113992fe84d3848859eae13b3b52c1 741d705781e0b3e406beda8f1f994fbae01321237ce8023a1ad90fbaf7940c25
  local d=$BUN_SRC/vendor/nodejs
  [ -e "$d/.port-26.12.1" ] && return
  fetch "https://nodejs.org/dist/v26.12.1/node-v26.12.1-headers.tar.gz" a983cdcea96e85d137b9b807cc776bb5564fc9e3e1c9185d59bbfaa781efd08f "$W/nodejs.tar.gz"
  rm -rf "$d"; mkdir -p "$d"
  tar -C "$d" --strip-components=1 -xzf "$W/nodejs.tar.gz"
  touch "$d/.port-26.12.1"
}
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
  (cd "$W/port" && BUN_PORT=$W/port BUN_CODEGEN_DIR=$CODEGEN CARGO_TARGET_DIR=$W/target RUSTC_WRAPPER=$HERE/wrap.sh RUSTFLAGS=--cap-lints=warn \
    CARGO_BUILD_JOBS=2 CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 CARGO_PROFILE_RELEASE_DEBUG=0 \
    CC_wasm32_wasip1_threads=$SDK/bin/clang CXX_wasm32_wasip1_threads=$SDK/bin/clang++ AR_wasm32_wasip1_threads=$SDK/bin/llvm-ar \
    CFLAGS_wasm32_wasip1_threads="--sysroot=$SDK/share/wasi-sysroot -pthread -isystem $POSIX_INCLUDE" \
    cargo rustc -p bun_executable --lib --release --keep-going --crate-type staticlib --target wasm32-wasip1-threads -Zbuild-std=std,panic_abort)
}
for step in "$@"; do case "$step" in src|deps|codegen|libc|check|staticlib) "$step" ;; *) echo "no step $step" >&2; exit 2 ;; esac; done
