# SPDX-License-Identifier: MIT
# The OS's C and C++ toolchain: Clang, LLD and wasi-sdk 34's sysroot, running inside Chronolog OS.
#
#   clang.llvm      Clang + LLD + binutils as one wasm32-wasip1 program, from source (llvm.nix)
#   clang.driver    cc/c++/clang/clang++/ld (driver.c), which runs the jobs as OS processes
#   clang.posix     libchronolog-posix for this SDK (processes, pipes, signals, terminals)
#   clang.sysroot   the lib tree every compiler command mounts at /pkg/<name>/lib:
#                     sysroot/   wasi-sdk 34's wasm32-wasip1 headers and libraries (libc, libc++ with
#                                and without exceptions, libunwind, setjmp, the emulation libraries)
#                                plus libchronolog-posix.a
#                     resource/  Clang's own headers and compiler-rt builtins
#                     posix/     libchronolog-posix's headers, searched before wasi-libc's
#   clang.tree      bin/llvm.wasm, bin/cc.wasm and lib/: what scripts/build-clang-image.mjs packs
#
# Every part comes from wasi-sdk 34 or is built by it, the SDK of the image's CPython, so a program
# or extension module built in the OS matches what the image's own builds produce.
{ native }:
let
  sdk = import ../python/wasi-sdk.nix { pkgs = native; };
  llvm = import ./llvm.nix { inherit native sdk; };
  sysroot = "${sdk}/share/wasi-sysroot";
  resource = "${sdk}/lib/clang/23";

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

  driver = native.runCommand "chronolog-cc-driver" { } ''
    mkdir -p $out/bin
    ${sdk}/bin/clang -O2 -g0 -Wall -Wextra -Werror \
      -isystem ${posix}/include -D_WASI_EMULATED_PROCESS_CLOCKS ${./driver.c} \
      -L${posix}/lib -lchronolog-posix -Wl,--strip-all -o $out/bin/cc.wasm
  '';

  sysrootTree = native.runCommand "chronolog-clang-sysroot" { } ''
    mkdir -p $out/sysroot/include $out/sysroot/lib $out/resource/lib/wasm32-unknown-wasip1 $out/posix
    cp -r ${sysroot}/include/wasm32-wasip1 $out/sysroot/include/
    cp -r ${sysroot}/lib/wasm32-wasip1 $out/sysroot/lib/
    chmod -R u+w $out/sysroot
    # LTO bitcode copies of the libraries; the OS's builds do not use LTO.
    find $out/sysroot -name llvm-lto -prune -exec rm -rf {} +
    ${sdk}/bin/clang -O2 -c ${./require-main.c} -o require-main.o
    ${sdk}/bin/llvm-ar rcs $out/sysroot/lib/wasm32-wasip1/librequire-main.a require-main.o
    cp ${posix}/lib/libchronolog-posix.a $out/sysroot/lib/wasm32-wasip1/
    cp -r ${resource}/include $out/resource/include
    cp ${resource}/lib/wasm32-unknown-wasip1/libclang_rt.builtins.a $out/resource/lib/wasm32-unknown-wasip1/
    cp -r ${posix}/include $out/posix/include
    cp ${./NOTICES.txt} $out/THIRD_PARTY_NOTICES.txt
    chmod -R u+w $out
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
