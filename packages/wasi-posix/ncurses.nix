# SPDX-License-Identifier: MIT
# ncurses 6.6 for wasm32-wasip1 over libchronolog-posix. Proc-tree processes cannot read a terminfo
# database, so the common descriptions are compiled in (--with-fallbacks, --disable-database).
{ pkgs, posix }:
let
  inherit (pkgs) lib;
  cross = pkgs.pkgsCross.wasi32;
in (cross.ncurses.override { withCxx = false; }).overrideAttrs (old: {
  pname = "chronolog-posix-ncurses";
  # wasm-ld has no --undefined-version (added for LLVM >= 17 linkers).
  configureFlags = lib.filter (flag: flag != "LDFLAGS=-Wl,--undefined-version") old.configureFlags ++ [
    "--with-fallbacks=xterm-256color,xterm,vt100,linux,dumb"
    "--disable-database"
    "--without-progs"
    "--without-tests"
    "--without-ada"
  ];
  env = (old.env or { }) // {
    NIX_CFLAGS_COMPILE = "-isystem ${posix}/include -D_WASI_EMULATED_PROCESS_CLOCKS";
    NIX_LDFLAGS = "-L${posix}/lib -lchronolog-posix -lwasi-emulated-process-clocks";
  };
  passthru = (old.passthru or { }) // { inherit posix; };
})
