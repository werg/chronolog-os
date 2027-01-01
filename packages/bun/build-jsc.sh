#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# build-jsc.sh [step…]: JavaScriptCore's shell, Bun's engine, as a program of Chronolog's process kernel, in the folder
# BUN_BUILD (Linux, x64 or arm64; about 10 GB and, the first time, 45 minutes with 4 jobs). Result: $BUN_BUILD/jsc.wasm.
#   src    what sources.json names: wasi-sdk, WebKit at Bun 1.5.0's commit, Bun's release (it runs JavaScriptCore's generators), ICU's sources
#   patch  webkit.patch
#   posix  our C library, packages/wasi-posix
#   icu    ICU with the data of root and English
#   cfg    CMake, from nothing
#   mk     the program
#   lib    instead of the last two: the engine's libraries, for Bun itself (port/link.sh), with EVENT_LOOP=ON
#   spill  spill.py: without it the collector frees what only native code holds; then the names are stripped
# Without arguments: all of them, leaving out what is already there. Needs node >= 24, cmake >= 3.28, ruby, perl, python3.
set -eu
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd); export BUN_BUILD=${BUN_BUILD:?a folder for sources and objects}
X=$BUN_BUILD; J=${J:-4}; SDK=$X/sdk
F="--target=wasm32-wasip1-threads --sysroot=$SDK/share/wasi-sysroot -pthread -O2 -D_GNU_SOURCE -D_BSD_SOURCE -isystem $X/posix/include -Wno-everything"
mkdir -p "$X"; cd "$X"
arch=$(uname -m)

# json <file> <key>…: what is there, a list one in a line
json() { python3 -Ic 'import json, sys
v = json.load(open(sys.argv[1]))
for key in sys.argv[2:]: v = v[key]
print("\n".join(v) if isinstance(v, list) else v)' "$@"; }

src() {
  local pins=$HERE/sources.json edge=$HERE/../nodejs/sources.json rev url hash only
  bash "$HERE/../nix-autoport/python/wasi-sdk.sh" "$X/sdk"
  if [ ! -d webkit ]; then
    url=$(json "$pins" webkit url) rev=$(json "$pins" webkit rev); mapfile -t only < <(json "$pins" webkit only)
    git init -q webkit; git -C webkit remote add origin "$url"
    git -C webkit sparse-checkout set --no-cone "${only[@]}"
    git -C webkit fetch -q --depth 1 --filter=blob:none origin "$rev"; git -C webkit checkout -q FETCH_HEAD
  fi
  local b=$arch; [ "$b" = x86_64 ] && b=x64
  if [ ! -x bun-linux-$b/bun ]; then
    url=$(json "$pins" release "$arch-linux" url) hash=$(json "$pins" release "$arch-linux" hash)
    curl -fsSLo bun.zip "$url"
    echo "$(printf %s "${hash#sha256-}" | base64 -d | od -An -v -tx1 | tr -d ' \n')  bun.zip" | sha256sum -c --quiet -
    unzip -oq bun.zip; rm bun.zip
  fi
  # ICU, as Node.js has it
  if [ ! -d edgejs ]; then
    url=$(json "$edge" folders edgejs url) rev=$(json "$edge" folders edgejs rev)
    git init -q edgejs; git -C edgejs sparse-checkout set --no-cone /deps/icu-small/
    git -C edgejs fetch -q --depth 1 --filter=blob:none "$url" "$rev"; git -C edgejs checkout -q FETCH_HEAD
  fi
}

patch() {
  git -C webkit apply --reverse --check "$HERE/webkit.patch" 2>/dev/null && return
  git -C webkit diff --quiet || { echo "webkit/ has other changes than webkit.patch"; return 1; }
  git -C webkit apply "$HERE/webkit.patch"
}

posix() {
  mkdir -p posix/build; rm -rf posix/src posix/include posix/build/*; cp -rp "$HERE/../wasi-posix/src" "$HERE/../wasi-posix/include" posix/   # -p: unchanged headers, no recompiling
  local f x
  for f in posix/src/*.c; do
    x=; [ "$(basename $f)" = sigjmp.c ] && x="-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false"
    $SDK/bin/clang $F $x -std=c11 -c $f -o posix/build/$(basename $f .c).o 2>posix/build/$(basename $f).err &
    [ $(jobs -r | wc -l) -ge $J ] && wait -n
  done; wait
  for f in posix/src/*.c; do [ -f posix/build/$(basename $f .c).o ] || { echo "C library: $f"; grep error: posix/build/$(basename $f).err | head -5; return 1; }; done
  $SDK/bin/llvm-ar rcs posix/build/libchronolog-posix.a posix/build/*.o
}

icu() {
  local S=$X/edgejs/deps/icu-small/source O=$X/icu d def
  rm -rf $O; mkdir -p $O/lib $O/obj/common $O/obj/i18n $O/include/unicode
  cp $S/common/unicode/*.h $S/i18n/unicode/*.h $O/include/unicode/
  local G="$F -fwasm-exceptions -mllvm -wasm-use-legacy-eh=false -ffunction-sections -fdata-sections -fno-exceptions -DU_STATIC_IMPLEMENTATION -DU_ENABLE_DYLOAD=0 -I$S/common -I$S/i18n"
  for d in common i18n; do
    def=U_COMMON_IMPLEMENTATION; [ $d = i18n ] && def=U_I18N_IMPLEMENTATION
    ls $S/$d/*.cpp | xargs -P $J -I{} sh -c "$SDK/bin/clang++ $G -std=c++17 -frtti -D$def -c {} -o $O/obj/$d/\$(basename {} .cpp).o"
  done
  $SDK/bin/llvm-ar rcs $O/lib/libicuuc.a $O/obj/common/*.o
  $SDK/bin/llvm-ar rcs $O/lib/libicui18n.a $O/obj/i18n/*.o
  local data name
  data=$(ls $S/data/in/icudt*l.dat.bz2); name=$(basename $data l.dat.bz2)   # icudt78
  python3 -I "$HERE/icu-trim.py" $data $O/obj/icudt.dat
  printf '.section .rodata.%s_dat,"",@\n.globl %s_dat\n.p2align 4\n%s_dat:\n.incbin "%s"\n.size %s_dat, %s\n' \
    $name $name $name $O/obj/icudt.dat $name $(stat -c%s $O/obj/icudt.dat) > $O/obj/icudt.S
  $SDK/bin/clang --target=wasm32-wasip1-threads -pthread -c $O/obj/icudt.S -o $O/obj/icudt.o
  $SDK/bin/llvm-ar rcs $O/lib/libicudata.a $O/obj/icudt.o
}

cfg() {
  local b=$arch; [ "$b" = x86_64 ] && b=x64
  rm -rf build; cmake -S webkit -B build -G "Unix Makefiles" -DCMAKE_TOOLCHAIN_FILE="$HERE/toolchain.cmake" -DCMAKE_BUILD_TYPE=Release \
    -DPORT=JSCOnly -DENABLE_STATIC_JSC=ON -DUSE_BUN_JSC_ADDITIONS=ON -DUSE_BUN_EVENT_LOOP=${EVENT_LOOP:-OFF} \
    -DENABLE_C_LOOP=ON -DENABLE_JIT=OFF -DENABLE_DFG_JIT=OFF -DENABLE_FTL_JIT=OFF -DENABLE_WEBASSEMBLY=OFF -DENABLE_SAMPLING_PROFILER=OFF \
    -DENABLE_REMOTE_INSPECTOR=OFF -DUSE_SYSTEM_MALLOC=ON -DENABLE_API_TESTS=OFF -DENABLE_TOOLS=OFF \
    -DBUN_EXECUTABLE="$X/bun-linux-$b/bun" -DICU_ROOT="$X/icu" > cfg.log 2>&1 || { tail -25 cfg.log; return 1; }
}

mk() {
  cmake --build build --target jsc -j$J -- -k > make.log 2>&1 || { grep -m20 "error:\|undefined symbol" make.log; return 1; }
}

lib() {
  cmake --build build --target JavaScriptCore -j$J -- -k > make.log 2>&1 || { grep -m20 "error:" make.log; return 1; }
}

# jsc.names.wasm keeps the function names (for stack traces of the engine itself); jsc.wasm, 10 MB less, goes without
spill() { python3 "$HERE/spill.py" build/bin/jsc jsc.names.wasm && $SDK/bin/llvm-strip jsc.names.wasm -o jsc.wasm; }

if [ $# = 0 ]; then
  set -- src patch
  [ -f posix/build/libchronolog-posix.a ] || set -- "$@" posix
  [ -f icu/lib/libicudata.a ] || set -- "$@" icu
  [ -f build/Makefile ] || set -- "$@" cfg
  set -- "$@" mk spill
fi
for s in "$@"; do echo "== $s $(date +%T)"; $s; done; echo "done $(date +%T)"
