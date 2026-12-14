# SPDX-License-Identifier: MIT
# CPython for wasm32-wasip1 from nixpkgs' python313 source, configured the way upstream builds its
# WASI tier-2 target (Tools/wasm/config.site-wasm32-wasi, static stdlib modules, no threads), with
# wasi-sdk 34. Nothing here links extension modules: the output is what `image.mjs` relinks with a
# chosen set of them.
#
#   include/python3.13/                      headers with the wasm32 pyconfig.h
#   lib/libpython3.13.a                      the interpreter and its static stdlib modules
#   lib/python3.13/config-3.13-wasm32-wasi/  python.o (main), config.c (the inittab), the bundled
#                                            libraries the link line names (libmpdec, expat, HACL)
#   lib/python3.13/                          the standard library for /pkg/python3 (no tests, IDLE, Tk)
#   lib/cross/                               the same sysconfigdata with paths into this output,
#                                            for cross builds of extension modules
#   lib/pkgconfig/python-3.13.pc             likewise
#   bin/python3.wasm                         the interpreter with no extension modules
{ native, sdk, zlib, python ? native.python313 }:
let
  dropLib = [ "test" "idlelib" "tkinter" "turtledemo" "ensurepip" "turtle.py" "__phello__" "venv/scripts/nt" ];
in native.stdenv.mkDerivation {
  pname = "chronolog-cpython-wasi";
  inherit (python) version src;
  dontFixup = true;
  enableParallelBuilding = true;
  configurePhase = ''
    runHook preConfigure
    export CONFIG_SITE=$PWD/Tools/wasm/config.site-wasm32-wasi
    ./configure \
      --host=wasm32-wasip1 --build=${native.stdenv.buildPlatform.config} \
      --with-build-python=${python}/bin/python3.13 \
      --prefix=/pkg/python3 \
      --disable-test-modules --with-ensurepip=no --with-system-libmpdec=no \
      CC="${sdk}/bin/clang" CPP="${sdk}/bin/clang-cpp" CXX="${sdk}/bin/clang++" \
      AR="${sdk}/bin/llvm-ar" RANLIB="${sdk}/bin/llvm-ranlib" READELF=true \
      CFLAGS="-O2 -g0 -ffile-prefix-map=$PWD=/src" \
      ZLIB_CFLAGS="-I${zlib}/include" ZLIB_LIBS="-L${zlib}/lib -lz"
    runHook postConfigure
  '';
  buildPhase = ''
    runHook preBuild
    make -j''${NIX_BUILD_CORES:-1} all
    runHook postBuild
  '';
  installPhase = ''
    runHook preInstall
    make DESTDIR=$TMPDIR/inst inclinstall libainstall
    prefix=$TMPDIR/inst/pkg/python3
    config=lib/python3.13/config-3.13-wasm32-wasi
    mkdir -p $out/lib/cross $out/lib/pkgconfig $out/bin
    cp -r $prefix/include $out/include
    mkdir -p $out/$config
    cp -r $prefix/$config/. $out/$config/
    mv $out/$config/libpython3.13.a $out/lib/libpython3.13.a
    # The bundled static libraries MODLIBS names relative to the build directory.
    find Modules -name '*.a' | while read -r a; do install -Dm444 "$a" "$out/$config/$a"; done

    cp -r Lib/. $out/lib/python3.13/
    ${native.lib.concatMapStringsSep "\n" (p: "rm -rf $out/lib/python3.13/${p}") dropLib}
    find $out/lib/python3.13 -name __pycache__ -prune -exec rm -rf {} +
    pybuilddir=$(cat pybuilddir.txt)
    cp $pybuilddir/_sysconfigdata__wasi_wasm32-wasi.py $out/lib/python3.13/
    sed "s|/pkg/python3|$out|g" $pybuilddir/_sysconfigdata__wasi_wasm32-wasi.py > $out/lib/cross/_sysconfigdata__wasi_wasm32-wasi.py
    sed "s|^prefix=.*|prefix=$out|" $prefix/lib/pkgconfig/python-3.13.pc > $out/lib/pkgconfig/python-3.13.pc
    cp python.wasm $out/bin/python3.wasm
    runHook postInstall
  '';
  passthru = { pythonVersion = "3.13"; sysconfigdataName = "_sysconfigdata__wasi_wasm32-wasi";
    hostPlatform = "wasi-wasm32"; extSuffix = ".cpython-313-wasm32-wasi.so"; };
}
