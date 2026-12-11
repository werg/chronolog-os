{
  description = "Locked WASI commands for the Chronolog sandbox";
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = { self, nixpkgs, rust-overlay }:
    let
      lib = nixpkgs.lib;
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forEach = lib.genAttrs systems;
      forSystem = system: import nixpkgs { inherit system; overlays = [ rust-overlay.overlays.default ]; };
      build = system:
        let
          pkgs = forSystem system;
          spec = (builtins.fromTOML (builtins.readFile ./rust-toolchain.toml)).toolchain;
          rust = pkgs.rust-bin.stable.${spec.channel}.minimal.override {
            targets = spec.targets;
          };
          vendor = pkgs.rustPlatform.importCargoLock {
            lockFile = ./packages/wasm-os/Cargo.lock;
          };
          src = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.unions [
              ./rust-toolchain.toml
              ./flake.lock
              ./scripts/build-wasm-tools.mjs
              ./packages/wasm-os/Cargo.toml
              ./packages/wasm-os/Cargo.lock
              ./packages/wasm-os/crates
            ];
          };
        in pkgs.stdenv.mkDerivation {
          pname = "chronolog-wasi-commands";
          version = "0.1.0";
          inherit src;
          nativeBuildInputs = [ rust pkgs.nodejs_24 ];
          strictDeps = true;
          dontConfigure = true;
          dontFixup = true;
          buildPhase = ''
            runHook preBuild
            export CARGO_HOME="$TMPDIR/cargo"
            export CARGO_NET_OFFLINE=true
            export CARGO_BUILD_JOBS="$NIX_BUILD_CORES"
            export CHRONOLOG_CARGO_VENDOR="$TMPDIR/vendor"
            mkdir -p "$CARGO_HOME"
            # Dereference store symlinks so rustc sees predictable crate paths.
            cp -RL ${vendor} "$CHRONOLOG_CARGO_VENDOR"
            cat > "$CARGO_HOME/config.toml" <<CONFIG
            [source.crates-io]
            replace-with = "vendored-sources"
            [source.vendored-sources]
            directory = "$CHRONOLOG_CARGO_VENDOR"
            CONFIG
            node scripts/build-wasm-tools.mjs chronolog-shell jq wasm-tools rg fd tendril-build
            # rustpython-vm's build.rs embeds std::env::vars_os() (including Cargo's jobserver FD
            # numbers in CARGO_MAKEFLAGS when jobs > 1). Build `py` with a clean environment and
            # jobs=1 so py.wasm is bit-for-bit reproducible across independent builders.
            mkdir -p "$TMPDIR/home"
            env -i \
              PATH="$PATH" \
              HOME="$TMPDIR/home" \
              TMPDIR="$TMPDIR" \
              CARGO_HOME="$CARGO_HOME" \
              CARGO_NET_OFFLINE=true \
              CARGO_BUILD_JOBS=1 \
              CHRONOLOG_CARGO_VENDOR="$CHRONOLOG_CARGO_VENDOR" \
              SOURCE_DATE_EPOCH=1 \
              node scripts/build-wasm-tools.mjs py
            (cd packages/wasm-os && cargo build --locked --offline --release --target wasm32-wasip1 -p chronolog-interactive)
            runHook postBuild
          '';
          doCheck = true;
          checkPhase = ''
            cargo test --locked --offline --manifest-path packages/wasm-os/Cargo.toml \
              -p chronolog-shell -p chronolog-wat -p chronolog-jq
          '';
          installPhase = ''
            mkdir -p "$out/share/chronolog" "$out/interactive"
            cp packages/wasm-os/target/wasm32-wasip1/release/{canvas-paint,data-explorer,life-sim,tui-edit,tui-repl}.wasm "$out/interactive/"
            cp packages/wasm-os/artifacts/*.wasm "$out/"
            cp packages/wasm-os/Cargo.lock flake.lock rust-toolchain.toml "$out/share/chronolog/"
            for crate in chronolog-shell chronolog-wat; do
              cp "packages/wasm-os/crates/$crate/THIRD_PARTY_NOTICES.md" "$out/share/chronolog/$crate.md"
            done
            (cd "$out" && sha256sum *.wasm interactive/*.wasm share/chronolog/* > SHA256SUMS)
          '';
        };
    in {
      packages = forEach (system: {
        default = build system;
        specialty = import ./packages/specialty { pkgs = forSystem system; };
        c-tools = import ./packages/wasm-os/zig.nix { pkgs = forSystem system; };
        cc = import ./packages/specialty/cc { pkgs = forSystem system; };
        wcc = import ./packages/specialty/wcc.nix { pkgs = forSystem system; };
        dot = import ./packages/specialty/dot.nix { pkgs = forSystem system; };
        wasm-tools = self.packages.${system}.default;
      });
      checks = forEach (system: {
        inherit (self.packages.${system}) c-tools specialty dot cc wcc;
        commands = self.packages.${system}.default;
      });
    };
}
