#!/usr/bin/env bash
# build.sh <step>…: Node.js for Chronolog OS (docs/NODEJS.md), in the folder NODE_BUILD (Linux; x64 or arm64; 3 GB).
#   src      Edge.js (Node 24's own library, libuv and OpenSSL over QuickJS), quickjs-ng 0.19.0, a few files of Node's that it lacks, and wasi-sdk at the versions below
#   posix    our C library, packages/wasi-posix
#   ssl      OpenSSL
#   patch    our changes to Edge.js; a file that stays as it is keeps its time, so only what changed is compiled again
#   cfg      CMake, from nothing
#   mk       the program, build/edge
#   data     its library and ICU's data, data/{node-lib,icu}
#   headers  what addons are compiled with, data/include/node
#   npm      npm, data/npm
#   library  the library's compiled form, data/node-lib.qjsb, made by the program itself (RUN: a command that runs it on the kernel)
#   compiled npm's modules compiled, data/npm/.compiled, likewise
set -u
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd); X=${NODE_BUILD:?a folder for sources and objects}; J=${J:-4}; SDK=$X/sdk
EDGE=5957e7b37fc8a84e3df4eca8d7f6f91a0c53fe5d QUICKJS=1be9d97be830a174ac53ff64fa3d819d264c62df; NODE=refs/tags/v24.13.0 WASI_SDK=34 NPM=11.21.3 NPM_SHA=ee5fc68e724c4bdba38db9d96d9c661d4e736e4be7001ae44d2fbbaa52159514
mkdir -p "$X"; cd "$X"; export PATH=$SDK/bin:$PATH NODE_PORT=$HERE
# Nothing in the program says where or when it was built
# File names are sorted alike everywhere: their order is that of the program's parts
export LC_ALL=C SOURCE_DATE_EPOCH=0; MAP="-ffile-prefix-map=$X=/node"
F="$MAP --target=wasm32-wasip1-threads --sysroot=$SDK/share/wasi-sysroot -pthread -O2 -D_GNU_SOURCE -D_BSD_SOURCE -isystem $X/posix/include -Wno-everything"
src() {
  local arch; arch=$(uname -m); [ "$arch" = aarch64 ] && arch=arm64
  [ -d sdk ] || { mkdir sdk; curl -fsSL "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-$WASI_SDK/wasi-sdk-$WASI_SDK.0-$arch-linux.tar.gz" | tar xz -C sdk --strip-components 1; }
  [ -d edgejs ] || { git init -q edgejs; git -C edgejs fetch -q --depth 1 https://github.com/wasmerio/edgejs "$EDGE"; git -C edgejs checkout -q FETCH_HEAD; git -C edgejs submodule update -q --init --depth 1 deps/libuv-wasix napi ssl-certs test; git -C edgejs/napi submodule update -q --init --depth 1; }
  # Upstream's QuickJS in place of Edge's older copy, with what that one adds to it
  local q=edgejs/napi/quickjs/deps/quickjs
  [ "$(git -C $q log -1 --format=%s)" = "$QUICKJS" ] || { git -C $q fetch -q --depth 1 https://github.com/quickjs-ng/quickjs "$QUICKJS" && git -C $q checkout -q -f FETCH_HEAD && git -C $q apply "$HERE/quickjs-napi.patch" && git -C $q -c user.name=build -c user.email=build commit -qam "$QUICKJS"; } || exit 1
  [ -d node ] || { git init -q node; git -C node sparse-checkout set --no-cone /deps/uvwasi /src/node_wasi.cc /src/node_options.cc /src/node_options.h /deps/histogram /deps/amaro/dist/index.js /deps/amaro/package.json; git -C node fetch -q --depth 1 --filter=blob:none https://github.com/nodejs/node "$NODE"; git -C node checkout -q FETCH_HEAD; }
}
posix() {
  mkdir -p posix/build; rsync -a --delete "$HERE/../wasi-posix/src" "$HERE/../wasi-posix/include" posix/; rm -f posix/build/*
  for f in posix/src/*.c; do x=; [ "$(basename $f)" = sigjmp.c ] && x="-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false"
    clang $F $x -std=c11 -c $f -o posix/build/$(basename $f .c).o 2>posix/build/$(basename $f).err || { echo "C library: $f"; grep error: posix/build/$(basename $f).err | head -5; } & [ $(jobs -r | wc -l) -ge $J ] && wait -n; done; wait
  llvm-ar rcs posix/build/libchronolog-posix.a posix/build/*.o
  llvm-ar rcs posix/build/libdl.a # for -ldl: the kernel has these calls, and wasi-libc's own can only say no
}
ssl() {
  rm -rf ssl; cp -r edgejs/deps/openssl/openssl ssl; cd ssl
  CC="$SDK/bin/clang $F -fwasm-exceptions -mllvm -wasm-use-legacy-eh=false -D_WASI_EMULATED_MMAN -D_WASI_EMULATED_PROCESS_CLOCKS" AR=llvm-ar RANLIB=llvm-ranlib \
    ./Configure linux-generic32 -static no-shared no-pic no-asm no-dso no-tests no-apps no-afalgeng no-async no-secure-memory no-docs threads -DUSE_TIMEGM > conf.log 2>&1 || tail -5 conf.log
  make -j$J build_generated > gen.log 2>&1; perl util/mkbuildinf.pl clang wasm32-wasi > crypto/buildinf.h; make -j$J libcrypto.a libssl.a > make.log 2>&1; grep -m12 "error:" make.log; ls -la libcrypto.a libssl.a; cd ..
}
patch() { python3 "$HERE/patch.py" edgejs; }
cfg() {
  rm -rf build; cmake -S edgejs -B build -DCMAKE_TOOLCHAIN_FILE="$HERE/toolchain.cmake" -DCMAKE_BUILD_TYPE=Release -DEDGE_NAPI_PROVIDER=quickjs -DEDGE_BUILD_CLI=ON \
    -DEDGE_QUICKJS_WEBASSEMBLY=ON -DEDGE_EMBED_BUILTIN_SOURCES=OFF -DEDGE_EMBED_ICU_DATA=OFF -DEDGE_OPENSSL_WASIX_ROOT=$X/ssl -DBUILD_TESTING=OFF -DNAPI_QUICKJS_BUILD_TESTS=OFF -DEDGE_WEBCONTAINER_VERSION=chronolog > cfg.log 2>&1 || tail -${T:-25} cfg.log
}
mk() {
  [ -f build/build.ninja ] || [ -f build/Makefile ] || cfg
  printf 'dlopen\ndlsym\ndlclose\ndlerror\n' > dl.txt; [ -f names.txt ] || : > names.txt
  # Names from before that this link cannot have must not stop it
  [ "$HERE/names.ts" -nt names.txt ] && : > names.txt
  cmake --build build -j$J -- -k > make.log 2>&1; local e=$?
  # The names that it gives to addons, once its archives are there: the program is linked again if they are others
  if [ $e = 0 ]; then
    node "$HERE/names.ts" "$SDK/bin/llvm-nm" "$SDK/share/wasi-sysroot" "$(ls "$SDK"/lib/clang/*/lib/wasm32-unknown-wasip1-threads/libclang_rt.builtins.a)" posix/build/libchronolog-posix.a build names.new || return 1
    cmp -s names.new names.txt || { mv names.new names.txt; rm -f build/edge; cmake --build build -j$J >> make.log 2>&1; e=$?; }
  fi; echo "make $e"
  grep "error:" make.log | sed 's/^.*edgejs\///' | sort | uniq -c | sort -rn | head -${T:-60}; grep "undefined symbol" make.log | sed 's/.*undefined symbol/undefined/' | sort | uniq -c | sort -rn | head -60; return $e
}
data() { python3 edgejs/scripts/stage_wasix_static_data.py --project-root edgejs --build-dir build 2>&1 | tail -3; mkdir -p data; rm -rf data/node-lib data/icu; cp -r build/node-lib build/icu data/; mkdir -p data/programs; cp "$HERE/programs/esbuild" data/programs/; }
headers() {
  local to=data/include/node; rm -rf data/include; mkdir -p $to
  cp edgejs/napi/include/{node_api,node_api_types,js_native_api,js_native_api_types}.h edgejs/src/node_version.h $to/ 2>/dev/null || cp "$(find edgejs/src edgejs/deps -name node_version.h | head -1)" $to/
  # An addon takes these from the program as it takes libc: not from a module of their own
  sed -i 's/__attribute__((__import_module__("napi\(_extension_wasmer_v0\)\?")))//' $to/*.h
  cp -r edgejs/deps/libuv-wasix/include/. $to/; cp edgejs/deps/zlib/zlib.h $to/; cp edgejs/deps/zlib/zconf.h.included $to/zconf.h; cp -rL ssl/include/openssl $to/; rm -f $to/openssl/*.in
  cp "$HERE/addons/common.gypi" $to/; echo '{"variables":{"napi_build_version":"10","node_prefix":"/pkg/node/lib"},"target_defaults":{}}' > $to/config.gypi
}
npm() {
  [ -f npm-$NPM.tgz ] || curl -fsSL "https://registry.npmjs.org/npm/-/npm-$NPM.tgz" -o npm-$NPM.tgz; echo "$NPM_SHA  npm-$NPM.tgz" | sha256sum -c --quiet || return 1
  rm -rf data/npm; mkdir -p data/npm; tar xzf npm-$NPM.tgz -C data/npm --strip-components 1; rm -rf data/npm/{docs,man}; cp "$HERE/programs/npmrc" data/npm/npmrc; cp "$HERE"/programs/{twins,prebuilds}.cjs data/npm/lib/
  python3 - data/npm/node_modules/@npmcli/arborist/lib/arborist/reify.js <<'E'
import sys
p = sys.argv[1]; s = open(p).read(); a = "      await pacote.extract(res, node.path, {\n"; b = "{ allowRemote: 'all' } : {}),\n      })\n"
assert s.count(a) == s.count(b) == 1
s = s.replace(a, "      const options = {\n").replace(b, "{ allowRemote: 'all' } : {}),\n      }\n      await require('../../../../../lib/twins.cjs')(node.path, () => pacote.extract(res, node.path, options), { extract: pacote.extract, options: this.options, warn: m => log.warn('twins', m) })\n")
open(p, 'w').write(s)
# `"gypfile": false` is for machines that a package has a ready build for
for name, up, was in ('rebuild.js', '../../../../../', 'gypfile !== false &&\n      !install'), ('../install-scripts.js', '../../../../', 'pkg.gypfile !== false &&\n    await'):
    p = sys.argv[1].replace('reify.js', name); s = open(p).read(); assert s.count(was) == 1, name
    s = s.replace(was, was.replace(was.split(' &&')[0], f"({was.split(' &&')[0]} || await require('{up}lib/prebuilds.cjs')(node.path))"))
    open(p, 'w').write(s)
# As many descriptions and archives at a time as npm has connections: a queue without a limit of its own takes the number of processors less one
for name, calls in ('build-ideal-tree.js', ('promiseCallLimit(queue)', 'promiseCallLimit(promises)')), ('reify.js', ('}), { rejectLate: true })\n    // then load their unpacked',)):
    p = sys.argv[1].replace('reify.js', name); s = open(p).read()
    for call in calls:
        assert s.count(call) == 1, call
        limit = 'limit: this.options.maxSockets || 15 }'
        s = s.replace(call, call.replace('rejectLate: true }', 'rejectLate: true, ' + limit) if 'rejectLate' in call else call[:-1] + ', { ' + limit + ')')
    open(p, 'w').write(s)
E
}
library() {
  rm -f data/node-lib.qjsb*; cp "$HERE/library.js" data/library.js
  $RUN /pkg/node/lib/library.js > library.out 2> library.err || { tail -5 library.err; return 1; }
  node -e 'const z=require("zlib"),fs=require("fs");fs.writeFileSync("data/node-lib.qjsb",z.brotliDecompressSync(fs.readFileSync("library.out")))' && node "$HERE/index.ts" data/node-lib.qjsb; rm -f data/library.js; ls -la data/node-lib.qjsb
}
compiled() {
  rm -f data/npm/.compiled; cp "$HERE/programs/compiled.cjs" data/compiled.cjs
  $RUN /pkg/node/lib/compiled.cjs > compiled.out 2> compiled.err; local e=$?; rm -f data/compiled.cjs; tail -5 compiled.err; [ $e = 0 ] || return 1
  node -e 'const z=require("zlib"),fs=require("fs");fs.writeFileSync("data/npm/.compiled",z.brotliDecompressSync(fs.readFileSync("compiled.out")))'; ls -la data/npm/.compiled
}
for s in "$@"; do echo "== $s $(date +%T)"; $s || { echo "$s failed"; exit 1; }; done; echo "done $(date +%T)"
