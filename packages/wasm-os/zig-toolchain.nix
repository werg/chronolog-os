# SPDX-License-Identifier: MIT
{ pkgs }:
let
  system = pkgs.stdenv.buildPlatform.system;
in pkgs.fetchurl {
    url = "https://ziglang.org/download/0.14.1/zig-${system}-0.14.1.tar.xz";
    sha256 = {
      x86_64-linux = "24aeeec8af16c381934a6cd7d95c807a8cb2cf7df9fa40d359aa884195c4716c";
      aarch64-linux = "f7a654acc967864f7a050ddacfaa778c7504a0eca8d2b678839c21eea47c992b";
    }.${system};
  }
