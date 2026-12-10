# SPDX-License-Identifier: MIT
# The upstream Linux distribution of Zig includes its own libc and sysroot.
# Fixed-output sources are fetched before entering the offline sandbox.
{ pkgs }:
let
  inherit (pkgs) lib;
  system = pkgs.stdenv.buildPlatform.system;
  zig = pkgs.fetchurl {
    url = "https://ziglang.org/download/0.14.1/zig-${system}-0.14.1.tar.xz";
    sha256 = {
      x86_64-linux = "24aeeec8af16c381934a6cd7d95c807a8cb2cf7df9fa40d359aa884195c4716c";
      aarch64-linux = "f7a654acc967864f7a050ddacfaa778c7504a0eca8d2b678839c21eea47c992b";
    }.${system};
  };
  sqlite = pkgs.fetchurl {
    url = "https://www.sqlite.org/2026/sqlite-amalgamation-3550000.zip";
    sha256 = "c3408626159420e3096ff78825648787eb92e3e1250ecbae1ea096cfeb1fd782";
  };
  quickjs = pkgs.fetchurl {
    url = "https://github.com/quickjs-ng/quickjs/archive/refs/tags/v0.18.0.tar.gz";
    sha256 = "28bcd89aa3683fd2a946537e5ce3f11cc46b5cbf3383c7561aaef3df5ff9f1dd";
  };
  pins = builtins.fromJSON (builtins.readFile ./crates/chronolog-tree-sitter/sources.json);
  fetchGrammar = name: pin:
    let
      file = "${name}-${pin.version}.tgz";
      archive = pkgs.fetchurl {
        url = "https://registry.npmjs.org/${name}/-/${file}";
        hash = pin.integrity;
      };
    in "cp ${archive} packages/wasm-os/target/tree-sitter/${file}";
in pkgs.stdenvNoCC.mkDerivation {
  pname = "chronolog-wasi-c";
  version = "0.1.0";
  src = lib.fileset.toSource {
    root = ../..;
    fileset = lib.fileset.unions [
      ../../scripts/build-quickjs-wasi.mjs
      ../../scripts/build-sqlite-wasi.mjs
      ../../scripts/build-tree-sitter.mjs
      ./crates/chronolog-js
      ./crates/chronolog-sqlite
      ./crates/chronolog-tree-sitter
    ];
  };
  nativeBuildInputs = [ pkgs.nodejs_24 pkgs.unzip pkgs.xz ];
  strictDeps = true;
  dontConfigure = true;
  dontFixup = true;
  buildPhase = ''
    runHook preBuild
    mkdir -p "$TMPDIR/zig" packages/wasm-os/target/{tree-sitter,sqlite,quickjs-ng-src}
    tar -xJf ${zig} -C "$TMPDIR/zig" --strip-components=1
    export ZIG="$TMPDIR/zig/zig"
    export ZIG_GLOBAL_CACHE_DIR="$TMPDIR/zig-global"
    export ZIG_LOCAL_CACHE_DIR="$TMPDIR/zig-local"
    export SOURCE_DATE_EPOCH=1
    cp ${quickjs} packages/wasm-os/target/quickjs-ng-src/v0.18.0.tar.gz
    cp ${sqlite} packages/wasm-os/target/sqlite/sqlite-amalgamation-3550000.zip
    ${lib.concatStringsSep "\n" (lib.mapAttrsToList fetchGrammar pins)}
    node scripts/build-quickjs-wasi.mjs
    node scripts/build-sqlite-wasi.mjs
    node scripts/build-tree-sitter.mjs
    runHook postBuild
  '';
  installPhase = ''
    mkdir -p "$out"
    cp packages/wasm-os/artifacts/*.wasm "$out/"
    (cd "$out" && sha256sum *.wasm > SHA256SUMS)
  '';
}
