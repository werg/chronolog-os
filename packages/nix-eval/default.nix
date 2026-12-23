# SPDX-License-Identifier: MIT
# The `nix` command: brix (LGPL-2.1-or-later, github.com/j-baker/brix) at a pinned revision with
# brix.patch, and this directory's program over it, for wasm32-wasip1. The output is a program of its
# own under that licence, with its corresponding source: see README.md.
{ pkgs }:
let
  inherit (pkgs) lib;
  toolchain = (builtins.fromTOML (builtins.readFile ../../rust-toolchain.toml)).toolchain;
  rust = pkgs.rust-bin.stable.${toolchain.channel}.minimal.override { targets = [ "wasm32-wasip1" ]; };
  brix = pkgs.applyPatches {
    name = "brix-source";
    src = pkgs.fetchFromGitHub {
      owner = "j-baker";
      repo = "brix";
      rev = "9d36409d713b3ffdbe6ff957e8b74f0ec5c5e487";
      hash = "sha256-5wqhuAL2X1GYaot6cq0mSLqId/zNur3GkO4U44/0mCw=";
    };
    patches = [ ./brix.patch ];
  };
  vendor = pkgs.rustPlatform.importCargoLock { lockFile = ./Cargo.lock; };
  files = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [ ./Cargo.toml ./Cargo.lock ./COPYING ./brix.patch ./default.nix ./README.md ./src ./fibers ];
  };
  # What the licence asks to come with the program: everything the build compiles that is not a
  # published crate, which Cargo.lock names by checksum.
  source = pkgs.runCommand "chronolog-nix-source" {} ''
    cp -r ${files} $out
    chmod -R u+w $out
    cp -r ${brix} $out/brix
  '';
in pkgs.stdenv.mkDerivation {
  pname = "chronolog-nix";
  version = "0.1.0";
  src = source;
  nativeBuildInputs = [ rust pkgs.binaryen pkgs.nodejs_24 ];
  strictDeps = true;
  dontConfigure = true;
  dontFixup = true;
  buildPhase = ''
    export CARGO_HOME="$TMPDIR/cargo" SOURCE_DATE_EPOCH=1
    # 32 MiB of linear-memory stack, below the data, so that running over it traps.
    export RUSTFLAGS="--remap-path-prefix=$PWD=/workspace --remap-path-prefix=${vendor}=/vendor -C link-arg=-zstack-size=33554432"
    cargo build --locked --offline --release --target wasm32-wasip1 \
      --config 'source.crates-io.replace-with="vendored-sources"' \
      --config 'source.vendored-sources.directory="${vendor}"'
    # Asyncify makes the functions fibers/ imports, so it runs whatever else does.
    wasm-opt --asyncify -O2 --strip-debug --strip-producers \
      --enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals \
      target/wasm32-wasip1/release/nix.wasm -o nix.wasm
  '';
  installPhase = ''
    install -Dm444 nix.wasm $out/nix.wasm
    install -Dm444 COPYING $out/COPYING
    ln -s ${source} $out/source
  '';
  meta.license = lib.licenses.lgpl21Plus;
}
