# SPDX-License-Identifier: MIT
# The upstream Linux distribution of Zig includes its own libc and sysroot.
# Fixed-output sources are fetched before entering the offline sandbox.
{ pkgs }:
let
  inherit (pkgs) lib;
  zig = import ./zig-toolchain.nix { inherit pkgs; };
  sqlite = pkgs.fetchurl {
    url = "https://www.sqlite.org/2026/sqlite-amalgamation-3550000.zip";
    sha256 = "c3408626159420e3096ff78825648787eb92e3e1250ecbae1ea096cfeb1fd782";
  };
  quickjs = pkgs.fetchurl {
    url = "https://github.com/quickjs-ng/quickjs/archive/refs/tags/v0.18.0.tar.gz";
    sha256 = "28bcd89aa3683fd2a946537e5ce3f11cc46b5cbf3383c7561aaef3df5ff9f1dd";
  };
  zlib = pkgs.fetchurl {
    url = "https://github.com/madler/zlib/archive/refs/tags/v1.3.1.tar.gz";
    sha256 = "17e88863f3600672ab49182f217281b6fc4d3c762bde361935e436a95214d05c";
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
  # node's build ends in Chronolog's compileDeepCalls: its package and what that needs, as package-lock.json pins them
  locked = (builtins.fromJSON (builtins.readFile ../../package-lock.json)).packages;
  chronologPins = (builtins.fromJSON (builtins.readFile ../../vendor/chronolog/PIN.json)).packages;
  modules = map (entry: entry.key) (builtins.genericClosure {
    startSet = [ { key = "@chronolog/materializer"; } ];
    operator = entry: map (key: { inherit key; }) (lib.attrNames (locked."node_modules/${entry.key}".dependencies or { }));
  });
  unpackModule = name:
    let
      pin = locked."node_modules/${name}";
      chronologPin = chronologPins.${name} or null;
      archive =
        if chronologPin != null && (chronologPin.url or null) != null then
          pkgs.fetchurl { url = chronologPin.url; sha256 = chronologPin.sha256; }
        else if lib.hasPrefix "file:" pin.resolved then
          ../.. + "/${lib.removePrefix "file:" pin.resolved}"
        else
          pkgs.fetchurl { url = pin.resolved; hash = pin.integrity; };
    in ''
      mkdir -p "node_modules/${name}"
      tar xzf ${archive} --strip-components=1 -C "node_modules/${name}"
    '';
in pkgs.stdenvNoCC.mkDerivation {
  pname = "chronolog-wasi-c";
  version = "0.1.0";
  src = lib.fileset.toSource {
    root = ../..;
    fileset = lib.fileset.unions [
      ../../scripts/build-quickjs-wasi.mjs
      ../../scripts/stack-by-depth.mjs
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
    mkdir -p "$TMPDIR/zig" packages/wasm-os/target/{tree-sitter,sqlite,quickjs-ng-src,zlib-src}
    tar -xJf ${zig} -C "$TMPDIR/zig" --strip-components=1
    export ZIG="$TMPDIR/zig/zig"
    export ZIG_GLOBAL_CACHE_DIR="$TMPDIR/zig-global"
    export ZIG_LOCAL_CACHE_DIR="$TMPDIR/zig-local"
    export SOURCE_DATE_EPOCH=1
    cp ${quickjs} packages/wasm-os/target/quickjs-ng-src/source.tar.gz
    cp ${zlib} packages/wasm-os/target/zlib-src/source.tar.gz
    cp ${sqlite} packages/wasm-os/target/sqlite/sqlite-amalgamation-3550000.zip
    ${lib.concatStringsSep "\n" (lib.mapAttrsToList fetchGrammar pins)}
    ${lib.concatMapStrings unpackModule modules}
    node scripts/build-quickjs-wasi.mjs
    node scripts/build-sqlite-wasi.mjs
    node scripts/build-tree-sitter.mjs
    runHook postBuild
  '';
  installPhase = ''
    mkdir -p "$out"
    cp packages/wasm-os-tools/artifacts/*.wasm packages/wasm-os/target/js-job.wasm "$out/"
    (cd "$out" && sha256sum *.wasm > SHA256SUMS)
  '';
}
