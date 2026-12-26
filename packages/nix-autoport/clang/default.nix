# SPDX-License-Identifier: MIT
# The OS's C and C++ toolchain: Clang, LLD and wasi-sdk 34's sysroot, running inside Chronolog OS.
#
#   clang.llvm      Clang + LLD + binutils as one wasm32-wasip1 program, from source (llvm.nix)
#   clang.driver    cc/c++/clang/clang++/ld (driver.c), which runs the jobs as OS processes
#   clang.posix     libchronolog-posix for this SDK and programs with threads (processes, pipes, signals, terminals)
#   clang.sysroot   the lib tree every compiler command mounts at /pkg/<name>/lib:
#                     sysroot/   wasi-sdk 34's wasm32-wasip1-threads headers and libraries (libc, libc++ with
#                                and without exceptions, libunwind, setjmp, the emulation libraries)
#                                plus libchronolog-posix.a
#                     program/   what a program that calls dlopen links besides (program-names.mjs)
#                     resource/  Clang's own headers and compiler-rt builtins
#                     posix/     libchronolog-posix's headers, searched before wasi-libc's
#   clang.tree      bin/llvm.wasm, bin/cc.wasm and lib/: what scripts/build-clang-image.mjs packs
#
# Every part comes from wasi-sdk 34 or is built by it, the SDK of the image's CPython, so a program
# or extension module built in the OS matches what the image's own builds produce.
{ native }:
let
  sdk = import ../python/wasi-sdk.nix { pkgs = native; };
  llvm = import ./llvm.nix { inherit native sdk; posix = single; };
  sysroot = "${sdk}/share/wasi-sysroot";
  resource = "${sdk}/lib/clang/23";

  # `flags`: the target it is for
  library = flags: native.stdenv.mkDerivation {
    pname = "chronolog-posix-wasi-sdk";
    version = "0.1.0";
    src = native.lib.fileset.toSource {
      root = ../../wasi-posix;
      fileset = native.lib.fileset.unions [ ../../wasi-posix/Makefile ../../wasi-posix/include ../../wasi-posix/src ];
    };
    dontConfigure = true;
    dontFixup = true;
    preBuild = ''makeFlagsArray+=(CC="${sdk}/bin/clang ${flags}")'';
    makeFlags = [ "AR=${sdk}/bin/llvm-ar" "PREFIX=${placeholder "out"}" ];
    installTargets = [ "install" ];
  };
  posix = library "--target=wasm32-wasip1-threads -pthread";
  # What the driver itself, which has no threads, is linked with
  single = library "--target=wasm32-wasip1";

  driver = native.runCommand "chronolog-cc-driver" { } ''
    mkdir -p $out/bin
    cp ${./driver.c} driver.c; cp ${./library.c} library.c; cp ${./library.h} library.h
    ${sdk}/bin/clang -O2 -g0 -Wall -Wextra -Werror \
      -isystem ${single}/include -D_WASI_EMULATED_PROCESS_CLOCKS driver.c library.c \
      -L${single}/lib -lchronolog-posix -Wl,--strip-all -o $out/bin/cc.wasm
  '';

  sysrootTree = native.runCommand "chronolog-clang-sysroot" { } ''
    mkdir -p $out/sysroot/include $out/sysroot/lib $out/resource/lib/wasm32-unknown-wasip1-threads $out/posix
    cp -r ${sysroot}/include/wasm32-wasip1-threads $out/sysroot/include/
    cp -r ${sysroot}/lib/wasm32-wasip1-threads $out/sysroot/lib/
    chmod -R u+w $out/sysroot
    # LTO bitcode copies of the libraries; the OS's builds do not use LTO.
    find $out/sysroot -name llvm-lto -prune -exec rm -rf {} +
    ${sdk}/bin/clang --target=wasm32-wasip1-threads -pthread -O2 -c ${./require-main.c} -o require-main.o
    cp ${import ./library.nix { inherit native sdk; }}/lib/libchronolog-library.a $out/sysroot/lib/wasm32-wasip1-threads/
    mkdir clang python
    for f in ${../python/image.mjs} ${../python/collect.mjs} ${../python/pyext-object.mjs}; do cp $f "python/$(basename $f | cut -d- -f2-)"; done
    cp ${./program-names.mjs} clang/program-names.mjs
    (cd $out/sysroot/lib/wasm32-wasip1-threads && ${native.nodejs_24}/bin/node $OLDPWD/clang/program-names.mjs ${sdk}/bin/llvm-nm $out/program \
      libc.a libsetjmp.a libwasi-emulated-signal.a libwasi-emulated-process-clocks.a \
      ${resource}/lib/wasm32-unknown-wasip1-threads/libclang_rt.builtins.a ${posix}/lib/libchronolog-posix-base.a \
      -- eh/libc++.a eh/libc++abi.a eh/libunwind.a)
    ${sdk}/bin/llvm-ar rcs $out/sysroot/lib/wasm32-wasip1-threads/librequire-main.a require-main.o
    cp ${posix}/lib/libchronolog-posix.a $out/sysroot/lib/wasm32-wasip1-threads/
    cp -r ${resource}/include $out/resource/include
    cp ${resource}/lib/wasm32-unknown-wasip1-threads/libclang_rt.builtins.a $out/resource/lib/wasm32-unknown-wasip1-threads/
    cp -r ${posix}/include $out/posix/include
    cp ${./NOTICES.txt} $out/THIRD_PARTY_NOTICES.txt
    chmod -R u+w $out
    # Nothing here reads the libraries' debug information, which every program linked with them would carry:
    # 230 KB of the 270 KB of an empty one.
    find $out/sysroot/lib $out/resource/lib \( -name '*.a' -o -name '*.o' \) -exec ${sdk}/bin/llvm-strip -g {} \;
  '';

  tree = native.runCommand "chronolog-clang-tree" { passthru = { inherit llvm driver; }; } ''
    mkdir -p $out/bin
    cp ${llvm}/bin/llvm.wasm $out/bin/llvm.wasm
    cp ${driver}/bin/cc.wasm $out/bin/cc.wasm
    cp -r ${sysrootTree} $out/lib
    cat > $out/clang.json <<EOF
    { "llvm": "${llvm.version}", "rev": "${llvm.rev}", "wasiSdk": "${sdk.version}" }
    EOF
  '';
in {
  inherit sdk llvm posix driver tree;
  sysroot = sysrootTree;
}
