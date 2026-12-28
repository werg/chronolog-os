{
  description = "Locked WASI commands for the Chronolog sandbox";
  # What this repository's workflows built: compilers, Python, Node and the image
  nixConfig = {
    extra-substituters = [ "https://chronolog-os.cachix.org" ];
    extra-trusted-public-keys = [ "chronolog-os.cachix.org-1:WTOJ3XbMaqNxHTROlbI0FSBIDf/E4b/aGiW/JW9TjwY=" ];
  };
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    # Bun's nightly compiler is newer than the lists above, and other lists would make the image anew
    rust-nightly = {
      url = "github:oxalica/rust-overlay/5b87ee0513c29127a01ad06e9cb362ea5ce91e78";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = { self, nixpkgs, rust-overlay, rust-nightly }:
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
          # build-wasm-tools.ts shrinks the commands with the npm binaryen package: the exact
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
              ./scripts/build-wasm-tools.ts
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
            mkdir -p node_modules/binaryen
            tar xzf ${binaryen} --strip-components=1 -C node_modules/binaryen
            node scripts/build-wasm-tools.ts chronolog-shell jq wasm-tools rg fd tendril-build chronolog-tools pkg-build rustc
            (cd packages/wasm-os && cargo build --locked --offline --release --target wasm32-wasip1 -p chronolog-interactive)
            runHook postBuild
          '';
          # `npm run test:rust` tests these crates, in the checks of each change
          doCheck = false;
          installPhase = ''
            mkdir -p "$out/share/chronolog" "$out/interactive"
            cp packages/wasm-os/target/wasm32-wasip1/release/pi.wasm "$out/interactive/"
            cp packages/wasm-os/artifacts/*.wasm packages/wasm-os-tools/artifacts/*.wasm "$out/"
            cp packages/wasm-os/Cargo.lock rust-toolchain.toml "$out/share/chronolog/"
            for crate in chronolog-shell chronolog-wat; do
              cp "packages/wasm-os/crates/$crate/THIRD_PARTY_NOTICES.md" "$out/share/chronolog/$crate.md"
            done
            (cd "$out" && sha256sum *.wasm interactive/*.wasm share/chronolog/* > SHA256SUMS)
          '';
        };
    in {
      legacyPackages = forEach (system: {
        # nix build .#autoport.wasi.hello (see docs/NIX_DERIVATION_ARCHITECTURE.md)
        autoport = let
          pkgs = forSystem system;
          # The compiler version nixpkgs builds its crates with, prebuilt with the WASI target.
          rustWasi = pkgs.rust-bin.stable.${pkgs.rustc.version}.minimal.override {
            targets = [ "wasm32-wasip1" ];
          };
        in import ./packages/nix-autoport {
          inherit nixpkgs system rustWasi;
          nixpkgsRev = nixpkgs.rev;
        };
        # The roots of programs and libraries that proofs are checked by: packages/module-roots/default.nix.
        moduleRoots = lib.makeOverridable (import ./packages/module-roots) { pkgs = forSystem system; };
        # Bun and its JavaScriptCore, as far as they are built here: packages/bun/default.nix.
        bun = import ./packages/bun { pkgs = forSystem system; nightly = (rust-nightly.lib.mkRustBin { } (forSystem system)).nightly; inherit (self.packages.${system}) nodejs; };
        # The OS image and the steps it is made in: packages/image/default.nix.
        image = import ./packages/image { pkgs = forSystem system; inherit (self.legacyPackages.${system}) autoport; commands = self.packages.${system}.default; inherit (self.packages.${system}) c-tools nodejs; inherit (self.legacyPackages.${system}) bun moduleRoots; };
      });
      packages = forEach (system: {
        default = build system;
        image = self.legacyPackages.${system}.image.archive;
        specialty = import ./packages/specialty { pkgs = forSystem system; };
        c-tools = import ./packages/wasm-os/zig.nix { pkgs = forSystem system; };
        nodejs = import ./packages/nodejs { pkgs = forSystem system; inherit (self.legacyPackages.${system}.image) compiler; };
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
        # The sandbox's `nix`, a program of its own under LGPL-2.1-or-later: packages/nix-eval/README.md.
        nix-eval = import ./packages/nix-eval { pkgs = forSystem system; };
        wasm-tools = self.packages.${system}.default;
      });
      checks = forEach (system: {
        inherit (self.packages.${system}) c-tools specialty dot wcc wasi-posix wasi-posix-ncurses wasi-posix-tests;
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
