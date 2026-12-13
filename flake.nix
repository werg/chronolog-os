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
          # build-wasm-tools.mjs shrinks the commands with the npm binaryen package: the exact
          # tarball package-lock.json pins (as packages/specialty/dot.nix does).
          binaryenPin = (builtins.fromJSON (builtins.readFile ./package-lock.json)).packages."node_modules/binaryen";
          binaryen = pkgs.fetchurl {
            url = binaryenPin.resolved;
            hash = binaryenPin.integrity;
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
            # RustPython 0.5 emits randomized proc-macro map iteration order
            # and copies the builder environment into guest sysconfig. Fix
            # generation at source in this private copy of the locked crates.
            chmod -R u+w "$CHRONOLOG_CARGO_VENDOR"/rustpython-{derive-impl,vm}-0.5.0
            patch --batch --fuzz=0 -p1 -d "$CHRONOLOG_CARGO_VENDOR" \
              < ${./packages/wasm-os/rustpython-reproducible.patch}
            cat > "$CARGO_HOME/config.toml" <<CONFIG
            [source.crates-io]
            replace-with = "vendored-sources"
            [source.vendored-sources]
            directory = "$CHRONOLOG_CARGO_VENDOR"
            CONFIG
            mkdir -p node_modules/binaryen
            tar xzf ${binaryen} --strip-components=1 -C node_modules/binaryen
            node scripts/build-wasm-tools.mjs chronolog-shell jq wasm-tools rg fd tendril-build
            # Avoid unifying Python dependency features with unrelated tools.
            node scripts/build-wasm-tools.mjs py
            (cd packages/wasm-os && cargo build --locked --offline --release --target wasm32-wasip1 -p chronolog-interactive)
            runHook postBuild
          '';
          doCheck = true;
          checkPhase = ''
            cargo test --locked --offline --manifest-path packages/wasm-os/Cargo.toml \
              -p chronolog-proc-sdk -p chronolog-shell -p chronolog-wat -p chronolog-jq
          '';
          installPhase = ''
            mkdir -p "$out/share/chronolog" "$out/interactive"
            cp packages/wasm-os/target/wasm32-wasip1/release/{calc-grid,canvas-diagram,canvas-paint,chip8,data-explorer,kilo,life-sim,pi,tui-edit,tui-repl}.wasm "$out/interactive/"
            cp packages/wasm-os/artifacts/*.wasm packages/wasm-os-tools/artifacts/*.wasm "$out/"
            cp packages/wasm-os/Cargo.lock flake.lock rust-toolchain.toml "$out/share/chronolog/"
            for crate in chronolog-shell chronolog-wat; do
              cp "packages/wasm-os/crates/$crate/THIRD_PARTY_NOTICES.md" "$out/share/chronolog/$crate.md"
            done
            (cd "$out" && sha256sum *.wasm interactive/*.wasm share/chronolog/* > SHA256SUMS)
          '';
        };
    in {
      lib.mkWasiChronologPkg = import ./lib/mkWasiChronologPkg.nix;
      legacyPackages = forEach (system: {
        wasi = import ./packages/wasi-ports { pkgs = forSystem system; };
        # nix build .#autoport.wasi.hello / .#autoport.rv64.jq (see docs/NIX_DERIVATION_ARCHITECTURE.md)
        autoport = import ./packages/nix-autoport {
          inherit nixpkgs system;
          nixpkgsRev = nixpkgs.rev;
        };
      });
      packages = forEach (system: {
        default = build system;
        specialty = import ./packages/specialty { pkgs = forSystem system; };
        c-tools = import ./packages/wasm-os/zig.nix { pkgs = forSystem system; };
        cc = import ./packages/specialty/cc { pkgs = forSystem system; };
        duckdb = import ./packages/specialty/duckdb { pkgs = forSystem system; };
        wcc = import ./packages/specialty/wcc.nix { pkgs = forSystem system; };
        wasi-posix = import ./packages/wasi-posix { pkgs = forSystem system; };
        wasi-posix-ncurses = import ./packages/wasi-posix/ncurses.nix {
          pkgs = forSystem system;
          posix = self.packages.${system}.wasi-posix;
        };
        wasi-posix-tests = import ./packages/wasi-posix/tests.nix {
          pkgs = forSystem system;
          posix = self.packages.${system}.wasi-posix;
          ncurses = self.packages.${system}.wasi-posix-ncurses;
        };
        dot = import ./packages/specialty/dot.nix { pkgs = forSystem system; };
        wasm-tools = self.packages.${system}.default;
        wasi-ports-manifest = (forSystem system).writeText "wasi-ports.json" (builtins.toJSON
          (lib.mapAttrs (name: port: {
            inherit (port) version buildSystem;
            installable = ".#wasi.${name}";
          }) self.legacyPackages.${system}.wasi));
      });
      checks = forEach (system: {
        inherit (self.packages.${system}) c-tools specialty dot cc wcc wasi-posix wasi-posix-ncurses wasi-posix-tests;
        commands = self.packages.${system}.default;
      });
      devShells = forEach (system:
        let
          pkgs = forSystem system;
          spec = (builtins.fromTOML (builtins.readFile ./rust-toolchain.toml)).toolchain;
          rust = pkgs.rust-bin.stable.${spec.channel}.default.override {
            targets = spec.targets;
          };
          zigTarball = import ./packages/wasm-os/zig-toolchain.nix { inherit pkgs; };
          zigPinned = pkgs.runCommand "zig-0.14.1" { nativeBuildInputs = [ pkgs.xz ]; } ''
            mkdir -p "$out/lib/zig" "$out/bin"
            tar -xJf ${zigTarball} -C "$out/lib/zig" --strip-components=1
            ln -s "$out/lib/zig/zig" "$out/bin/zig"
          '';
        in {
          default = pkgs.mkShell {
            packages = [
              rust
              zigPinned
              pkgs.nodejs_24
              pkgs.python313
              pkgs.git
              pkgs.unzip
              pkgs.curl
              pkgs.pkg-config
              pkgs.cmake
              pkgs.gnumake
              pkgs.bison
              pkgs.flex
            ];
            shellHook = ''
              export ZIG="${zigPinned}/bin/zig"
            '';
          };
        });
    };
}
