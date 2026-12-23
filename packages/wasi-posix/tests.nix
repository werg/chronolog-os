# SPDX-License-Identifier: MIT
# The C test programs of tests/wasi-posix.test.mjs, built against libchronolog-posix (and ncurses).
# Refresh the committed copies: nix build .#wasi-posix-tests, copy result/*.wasm into
# packages/wasi-posix/artifacts and regenerate its SHA256SUMS (sha256sum *.wasm).
{ pkgs, posix, ncurses }:
let
  inherit (pkgs) lib;
  cross = pkgs.pkgsCross.wasi32;
in cross.stdenv.mkDerivation {
  pname = "chronolog-posix-tests";
  version = posix.version;
  src = lib.fileset.toSource { root = ./tests; fileset = lib.fileset.fileFilter (f: f.hasExt "c") ./tests; };
  strictDeps = true;
  dontConfigure = true;
  dontFixup = true;
  buildPhase = ''
    runHook preBuild
    cc="${cross.stdenv.cc.targetPrefix}cc -O2 -Wall -Werror -isystem ${posix}/include"
    libs="-L${posix}/lib -lchronolog-posix -lwasi-emulated-process-clocks"
    $cc posix-test.c $libs -o posix-test.wasm
    $cc modes-test.c $libs -o modes-test.wasm
    $cc tty-test.c $libs -o tty-test.wasm
    $cc -I${ncurses.dev}/include curses-demo.c -L${ncurses.out}/lib -lncursesw $libs -o curses-demo.wasm
    runHook postBuild
  '';
  installPhase = ''
    mkdir -p $out
    cp *.wasm $out/
  '';
}
