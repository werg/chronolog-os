# SPDX-License-Identifier: MIT
# libchronolog-posix for wasm32-wasip1: headers and a static library (see CONTRACT.md).
{ pkgs }:
let
  inherit (pkgs) lib;
  cross = pkgs.pkgsCross.wasi32;
in cross.stdenv.mkDerivation {
  pname = "libchronolog-posix";
  version = "0.1.0";
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [ ./Makefile ./include ./src ];
  };
  strictDeps = true;
  dontConfigure = true;
  dontFixup = true;
  makeFlags = [ "CC=${cross.stdenv.cc.targetPrefix}cc" "AR=${cross.stdenv.cc.targetPrefix}ar" "PREFIX=${placeholder "out"}" ];
  installTargets = [ "install" ];
  passthru = {
    # Compiler and linker flags for a program built against the library (CONTRACT.md#linking).
    cflags = drv: [ "-isystem" "${drv}/include" ];
    ldflags = drv: [ "-L${drv}/lib" "-lchronolog-posix" ];
  };
  meta = {
    description = "POSIX processes, pipes, signals and terminal control for Chronolog wasi-proc-v3";
    license = lib.licenses.mit;
    platforms = lib.platforms.wasi;
  };
}
