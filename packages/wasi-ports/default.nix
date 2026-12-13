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
  # cmark, xxd and brotli come unmodified from nixpkgs through packages/nix-autoport and are
  # preinstalled in every OS image; the ports below are Chronolog's own Rust adapters.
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
