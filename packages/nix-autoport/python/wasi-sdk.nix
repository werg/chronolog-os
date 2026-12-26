# SPDX-License-Identifier: MIT
# wasi-sdk 34 (LLVM 23), the toolchain of the Python stack: its sysroot ships libc++, libc++abi and
# libunwind built for WebAssembly exception handling (lib/wasm32-wasip1/eh), which C++ extension
# modules (numpy, pybind11, matplotlib) need. The same tarball and digest as packages/specialty/duckdb.
#
# `threads.flags` compile for its target with threads, which everything here is for; `threads.link` go to a
# program's link besides: its memory is shared, and the system makes it.
{ pkgs }:
let
  spec = {
    x86_64-linux = { name = "wasi-sdk-34.0-x86_64-linux.tar.gz";
      sha256 = "b761e3a0721dbae9c09a0059e5fdb2bf917d1b4a8a7b430fb3b5aafb0984b2c4"; };
    aarch64-linux = { name = "wasi-sdk-34.0-arm64-linux.tar.gz";
      sha256 = "f7e243dff54d60bcc576e94d6166b69f410f2500ae4a9ceef34315be10e77971"; };
  }.${pkgs.stdenv.buildPlatform.system};
in pkgs.stdenv.mkDerivation {
  pname = "wasi-sdk";
  version = "34.0";
  src = pkgs.fetchurl {
    url = "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-34/${spec.name}";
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
