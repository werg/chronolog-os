# SPDX-License-Identifier: MIT
# CPython for wasm32-wasip1 from nixpkgs' python313 source, configured the way upstream builds its
# WASI tier-2 target (Tools/wasm/config.site-wasm32-wasi, static stdlib modules), with
# wasi-sdk 34 and threads: the compiler named here is for the target that has them (--enable-wasm-pthreads
# would name an older one, and a memory of 10 MiB). Nothing here links extension modules: the output is what `image.mjs` relinks with a
# chosen set of them.
#
#   include/python3.13/                      headers with the wasm32 pyconfig.h
#   lib/libpython3.13.a                      the interpreter and its static stdlib modules
#   lib/python3.13/config-3.13-wasm32-wasi-threads/  python.o (main), config.c (the inittab), the bundled
#                                            libraries the link line names (libmpdec, expat, HACL)
#   lib/python3.13/                          the standard library for /pkg/python3 (no tests, IDLE, Tk)
#   lib/cross/                               the same sysconfigdata with paths into this output,
#                                            for cross builds of extension modules
#   lib/pkgconfig/python-3.13.pc             likewise
#   bin/python3.wasm                         the interpreter with no extension modules
#
# Processes come from libchronolog-posix (`posix`, packages/wasi-posix built with this SDK): its
# headers go ahead of wasi-libc's and the library into LIBS, so pipe, fork, posix_spawn, waitpid, kill
# and sigaction are found (config.site-chronolog says which of its functions Python takes), and
# patches/cpython-processes.patch builds _posixsubprocess, fcntl and termios. sysconfig keeps both flags,
# so extension modules see the same headers.
#
# Python's own allocator (upstream's WASI build leaves it out, and each object goes to malloc), -O3, and optimized as one program (LTO): together a fifth
# less time. The archive so holds LLVM bitcode, and what links it compiles it.
#
# _ctypes is a static stdlib module over libffi.nix (calls only: on WASI a Python callback is
# refused with NotImplementedError, patches/cpython-ctypes.patch).
{ native, sdk, zlib, bzip2, xz, posix, libffi, python ? native.python313 }:
let
  dropLib = [ "test" "idlelib" "tkinter" "turtledemo" "ensurepip" "turtle.py" "__phello__" "venv/scripts/nt" ];
in native.stdenv.mkDerivation {
  pname = "chronolog-cpython-wasi";
  inherit (python) version src;
  patches = [ ./patches/cpython-processes.patch ./patches/cpython-ctypes.patch ./patches/cpython-wasm.patch ./patches/cpython-threads.patch ./patches/cpython-sockets.patch ./patches/cpython-limits.patch ./patches/cpython-start.patch ];
  dontFixup = true;
  enableParallelBuilding = true;
  configurePhase = ''
    runHook preConfigure
    export CONFIG_SITE="$PWD/Tools/wasm/config.site-wasm32-wasi ${./config.site-chronolog}"
    ./configure \
      --host=wasm32-wasip1 --build=${native.stdenv.buildPlatform.config} \
      --with-build-python=${python}/bin/python3.13 \
      --prefix=/pkg/python3 \
      --disable-test-modules --with-ensurepip=no --with-system-libmpdec=no \
      --with-pymalloc --with-lto=full LLVM_AR="${sdk}/bin/llvm-ar" \
      CC="${sdk}/bin/clang ${sdk.threads.flags}" CPP="${sdk}/bin/clang-cpp ${sdk.threads.flags}" CXX="${sdk}/bin/clang++ ${sdk.threads.flags}" \
      AR="${sdk}/bin/llvm-ar" RANLIB="${sdk}/bin/llvm-ranlib" READELF=true \
      CFLAGS="-O3 -g0 -ffile-prefix-map=$PWD=/src" LDFLAGS_NODIST="${sdk.threads.link}" \
      CPPFLAGS="-isystem ${posix}/include" LIBS="-L${posix}/lib -lchronolog-posix-base" \
      ZLIB_CFLAGS="-I${zlib}/include" ZLIB_LIBS="-L${zlib}/lib -lz" \
      BZIP2_CFLAGS="-I${bzip2}/include" BZIP2_LIBS="-L${bzip2}/lib -lbz2" \
      LIBLZMA_CFLAGS="-I${xz}/include" LIBLZMA_LIBS="-L${xz}/lib -llzma" \
      LIBFFI_CFLAGS="-I${libffi}/include" LIBFFI_LIBS="-L${libffi}/lib -lffi"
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
    config=lib/python3.13/config-3.13-wasm32-wasi-threads
    mkdir -p $out/lib/cross $out/lib/pkgconfig $out/bin
    cp -r $prefix/include $out/include
    mkdir -p $out/$config
    cp -r $prefix/$config/. $out/$config/
    # This and _sysconfigdata record configure's flags and paths, and so the directory this build ran in
    sed -i "s|$PWD|/src|g" $out/$config/Makefile
    mv $out/$config/libpython3.13.a $out/lib/libpython3.13.a
    # The bundled static libraries MODLIBS names relative to the build directory.
    find Modules -name '*.a' | while read -r a; do install -Dm444 "$a" "$out/$config/$a"; done

    cp -r Lib/. $out/lib/python3.13/
    ${native.lib.concatMapStringsSep "\n" (p: "rm -rf $out/lib/python3.13/${p}") dropLib}
    find $out/lib/python3.13 -name __pycache__ -prune -exec rm -rf {} +
    pybuilddir=$(cat pybuilddir.txt)
    sed "s|$PWD|/src|g" $pybuilddir/_sysconfigdata__wasi_wasm32-wasi-threads.py > $out/lib/python3.13/_sysconfigdata__wasi_wasm32-wasi-threads.py
    sed "s|/pkg/python3|$out|g" $out/lib/python3.13/_sysconfigdata__wasi_wasm32-wasi-threads.py > $out/lib/cross/_sysconfigdata__wasi_wasm32-wasi-threads.py
    sed "s|^prefix=.*|prefix=$out|" $prefix/lib/pkgconfig/python-3.13.pc > $out/lib/pkgconfig/python-3.13.pc
    ${sdk}/bin/llvm-strip python.wasm -o $out/bin/python3.wasm
    runHook postInstall
  '';
  passthru = { pythonVersion = "3.13"; sysconfigdataName = "_sysconfigdata__wasi_wasm32-wasi-threads";
    # sysconfig.get_platform() on the guest: wasi-libc's uname() is wasi / 0.0.0 / wasm32, so
    # wheels are tagged cp313-cp313-wasi_0_0_0_wasm32, which pip on the guest accepts.
    hostPlatform = "wasi-0.0.0-wasm32"; wheelTag = "cp313-cp313-wasi_0_0_0_wasm32";
    extSuffix = ".cpython-313-wasm32-wasi-threads.so"; };
}
