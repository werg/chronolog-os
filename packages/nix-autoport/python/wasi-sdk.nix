# SPDX-License-Identifier: MIT
# wasi-sdk 34 (LLVM 23), the toolchain of the Python stack: its sysroot ships libc++, libc++abi and
# libunwind built for WebAssembly exception handling (lib/wasm32-wasip1/eh), which C++ extension
# modules (numpy, pybind11, matplotlib) need. wasi-sdk.json pins it, for wasi-sdk.sh too.
#
# `threads.flags` compile for its target with threads, which everything here is for; `threads.link` go to a
# program's link besides: its memory is shared, and the system makes it.
{ pkgs }:
let
  pin = builtins.fromJSON (builtins.readFile ./wasi-sdk.json);
  spec = pin.${pkgs.stdenv.buildPlatform.system};
in pkgs.stdenv.mkDerivation {
  pname = "wasi-sdk";
  inherit (pin) version;
  src = pkgs.fetchurl {
    url = pin.url + spec.name;
    inherit (spec) sha256;
  };
  nativeBuildInputs = [ pkgs.autoPatchelfHook ];
  buildInputs = [ pkgs.stdenv.cc.cc.lib pkgs.zlib pkgs.libxml2 pkgs.ncurses ];
  dontConfigure = true;
  dontBuild = true;
  installPhase = ''
    mkdir -p "$out"
    cp -a . "$out/"
  '';
  passthru.threads = {
    flags = "--target=wasm32-wasip1-threads -pthread";
    link = "-Wl,--import-memory -Wl,--export-memory -Wl,--max-memory=4294967296";
  };
}
