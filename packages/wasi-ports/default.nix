# SPDX-License-Identifier: MIT
{ pkgs }:
let
  inherit (pkgs) lib;
  port = import ../../lib/mkWasiChronologPkg.nix { inherit pkgs; };
  workspace = root: files: lib.fileset.toSource {
    inherit root;
    fileset = lib.fileset.unions ([ (root + "/Cargo.toml") (root + "/Cargo.lock") ] ++ files);
  };
  core = workspace ../wasm-os [ ../wasm-os/crates ];
  specialty = workspace ../specialty [ ../specialty/resvg ../specialty/typst ../specialty/ruff ../specialty/biome ];
  cargo = pname: crate: attrs: port ({
    inherit pname;
    version = "0.1.0";
    buildSystem = "cargo";
    cargoPackage = "chronolog-${crate}";
    src = core;
    cargoLock = ../wasm-os/Cargo.lock;
  } // attrs);
  tool = name: attrs: cargo name name ({ src = specialty; cargoLock = ../specialty/Cargo.lock; } // attrs);
  fonts = pkgs.runCommand "typst-library" {
    nativeBuildInputs = [ pkgs.nodejs_24 ];
    vendor = pkgs.rustPlatform.importCargoLock { lockFile = ../specialty/Cargo.lock; };
  } ''
    mkdir -p "$out/fonts"
    node --input-type=module -e 'import { typstLibraryFiles } from "${../specialty/font-pack.mjs}"; console.log(typstLibraryFiles.join("\n"))' > files
    while read -r file; do
      source="$vendor/typst-assets-0.13.1"
      if [[ $file == fonts/* ]]; then source="$source/files"; fi
      cp "$source/$file" "$out/$file"
    done < files
  '';
in {
  cmark = port {
    inherit (pkgs.cmark) src version;
    pname = "cmark";
    buildSystem = "cmake";
    binary = "src/cmark";
  };
  xxd = port {
    inherit (pkgs.vim) src version;
    pname = "xxd";
    buildSystem = "make";
    buildAttrs.buildPhase = ''$CC -Os -DUNIX src/xxd/xxd.c -o xxd.wasm'';
  };
  brotli = port {
    inherit (pkgs.brotli) src version;
    pname = "brotli";
    buildSystem = "cmake";
    buildAttrs = {
      cmakeFlags = [ "-DBROTLI_DISABLE_TESTS=ON" "-DCMAKE_C_FLAGS=-D_WASI_EMULATED_PROCESS_CLOCKS"
        "-DCMAKE_EXE_LINKER_FLAGS=-lwasi-emulated-process-clocks" ];
      # Preview 1 has file times, but no Unix ownership or permission changes.
      postPatch = ''sed -i '/^  res = chmod(/,/^}/c\}' c/tools/brotli.c'';
    };
  };
  jq = cargo "jq" "jq" {};
  rg = cargo "rg" "search" {};
  fd = cargo "fd" "search" {};
  wasm-tools = cargo "wasm-tools" "wat" {};
  tendril-build = cargo "tendril-build" "build" { allow = [ "chronolog_proc.sha256" ]; };
  resvg = tool "resvg" {};
  ruff = tool "ruff" {};
  biome = tool "biome" {};
  typst = tool "typst" { libRoot = fonts; };
}
