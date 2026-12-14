# SPDX-License-Identifier: MIT
# The compilers a Python package build sees, and C libraries the interpreter and extension modules
# link. `pyext-cc`/`pyext-c++` compile for wasm32-wasip1 with exception handling and turn a
# `-shared` link into a relocatable extension object; `noop-strip` keeps build systems from
# stripping the relocation sections those objects need. `posix` is libchronolog-posix for this SDK.
{ native, sdk }:
let
  # The Node steps import their sibling pyext-object.mjs.
  scripts = native.runCommand "chronolog-pyext-scripts" { } ''
    mkdir -p $out
    cp ${./pyext-link.mjs} $out/pyext-link.mjs
    cp ${./pyext-object.mjs} $out/pyext-object.mjs
    cp ${./collect.mjs} $out/collect.mjs
    cp ${./image.mjs} $out/image.mjs
  '';
  # libchronolog-posix (packages/wasi-posix: processes, pipes, signals, terminals over wasi_ext)
  # built against this SDK's wasi-libc, for CPython's posix variant.
  posix = native.stdenv.mkDerivation {
    pname = "chronolog-posix-wasi-sdk";
    version = "0.1.0";
    src = native.lib.fileset.toSource {
      root = ../../wasi-posix;
      fileset = native.lib.fileset.unions [ ../../wasi-posix/Makefile ../../wasi-posix/include ../../wasi-posix/src ];
    };
    dontConfigure = true;
    dontFixup = true;
    makeFlags = [ "CC=${sdk}/bin/clang" "AR=${sdk}/bin/llvm-ar" "PREFIX=${placeholder "out"}" ];
    installTargets = [ "install" ];
  };

  wrapIn = driver: native.replaceVarsWith {
    src = ./pyext-cc.sh;
    isExecutable = true;
    replacements = { bash = "${native.bash}/bin/bash"; node = "${native.nodejs_24}/bin/node";
      link = "${scripts}/pyext-link.mjs"; inherit driver sdk posix; };
  };
in rec {
  inherit sdk scripts posix;
  toolchain = native.runCommand "chronolog-pyext-toolchain" { } ''
    mkdir -p $out/bin
    ln -s ${wrapIn "clang"} $out/bin/pyext-cc
    ln -s ${wrapIn "clang++"} $out/bin/pyext-c++
    printf '#!${native.bash}/bin/bash\nexit 0\n' > $out/bin/noop-strip
    chmod +x $out/bin/noop-strip
  '';

  # The environment a C library's own build uses (zlib, freetype, ...): plain wasi-sdk, the same
  # exception-handling flags as extension modules.
  cflags = "-O2 -g0 -fwasm-exceptions -mllvm -wasm-use-legacy-eh=false -mllvm -wasm-enable-sjlj -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_MMAN";
  env = ''
    export CC=${toolchain}/bin/pyext-cc CXX=${toolchain}/bin/pyext-c++
    export AR=${sdk}/bin/llvm-ar RANLIB=${sdk}/bin/llvm-ranlib NM=${sdk}/bin/llvm-nm STRIP=${toolchain}/bin/noop-strip
  '';

  zlib = native.stdenv.mkDerivation {
    pname = "chronolog-zlib-wasi";
    inherit (native.zlib) version src;
    dontFixup = true;
    configurePhase = ''
      ${env}
      CFLAGS="-O2 -g0" CHOST=wasm32-wasip1 ./configure --static --prefix=$out
    '';
    buildPhase = "make -j\${NIX_BUILD_CORES:-1} libz.a";
    installPhase = ''
      install -Dm444 libz.a $out/lib/libz.a
      install -Dm444 zlib.h $out/include/zlib.h
      install -Dm444 zconf.h $out/include/zconf.h
      install -Dm444 zlib.pc $out/lib/pkgconfig/zlib.pc
    '';
  };
}
