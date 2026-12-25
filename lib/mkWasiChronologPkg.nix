# SPDX-License-Identifier: MIT
# Compile for the guest first; validate and package on the build machine.
{ pkgs }:
{ pname, version, src, buildSystem ? "autotools", binary ? pname,
  cargoLock ? null, cargoPackage ? pname, zigSource ? "src/main.zig",
  libRoot ? null, allow ? [], buildAttrs ? {} }:
let
  inherit (pkgs) lib;
  cross = pkgs.pkgsCross.wasi32;
  spec = (builtins.fromTOML (builtins.readFile ../rust-toolchain.toml)).toolchain;
  rust = pkgs.rust-bin.stable.${spec.channel}.minimal.override { targets = [ "wasm32-wasip1" ]; };
  vendor = pkgs.rustPlatform.importCargoLock { lockFile = cargoLock; };
  systems = {
    autotools = {};
    make = { dontConfigure = true; };
    cmake = {
      nativeBuildInputs = [ pkgs.cmake ];
      cmakeFlags = [ "-DBUILD_SHARED_LIBS=OFF" "-DBUILD_TESTING=OFF" ];
    };
    meson = { nativeBuildInputs = [ pkgs.meson pkgs.ninja ]; };
    cargo = {
      nativeBuildInputs = [ rust ];
      dontConfigure = true;
      buildPhase = ''
        export CARGO_HOME="$TMPDIR/cargo" SOURCE_DATE_EPOCH=1
        export RUSTFLAGS="--remap-path-prefix=$PWD=/workspace --remap-path-prefix=${vendor}=/vendor"
        cargo build --locked --offline --release --target wasm32-wasip1 \
          --config 'source.crates-io.replace-with="vendored-sources"' \
          --config 'source.vendored-sources.directory="${vendor}"' \
          -p ${lib.escapeShellArg cargoPackage} --bin ${lib.escapeShellArg pname}
      '';
    };
    zig = {
      nativeBuildInputs = [ pkgs.zig ];
      dontConfigure = true;
      buildPhase = ''
        export ZIG_GLOBAL_CACHE_DIR="$TMPDIR/zig" ZIG_LOCAL_CACHE_DIR="$TMPDIR/local"
        zig build-exe ${lib.escapeShellArg zigSource} -target wasm32-wasi -O ReleaseSmall -femit-bin=guest.wasm
      '';
    };
  };
  defaults = systems.${buildSystem};
  stdenv = if builtins.elem buildSystem [ "cargo" "zig" ] then pkgs.stdenv else cross.stdenv;
  command = if buildSystem == "cargo" then "target/wasm32-wasip1/release/${pname}.wasm"
            else if buildSystem == "zig" then "guest.wasm" else binary;
  raw = stdenv.mkDerivation (defaults // buildAttrs // {
    inherit src version;
    pname = "${pname}-wasi-raw";
    strictDeps = true;
    dontFixup = true;
    nativeBuildInputs = (defaults.nativeBuildInputs or []) ++ (buildAttrs.nativeBuildInputs or []);
    cmakeFlags = (defaults.cmakeFlags or []) ++ (buildAttrs.cmakeFlags or []);
    installPhase = ''
      runHook preInstall
      file=${lib.escapeShellArg command}
      if [ ! -f "$file" ]; then file="$file.wasm"; fi
      install -Dm444 "$file" "$out/guest.wasm"
      runHook postInstall
    '';
  });
  locked = (builtins.fromJSON (builtins.readFile ../package-lock.json)).packages;
  pin = locked."node_modules/@chronolog/records";
  records = if lib.hasPrefix "file:" pin.resolved
    then .. + "/${lib.removePrefix "file:" pin.resolved}"
    else pkgs.fetchurl { url = pin.resolved; hash = pin.integrity; };
  validator = ../scripts/validate-wasi-abi.mjs;
  abiRules = ../packages/wasm-os/src/wasi-abi.mjs; # the validator imports it
  optimize = "-Oz --strip-debug --enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int";
  recipe = builtins.hashString "sha256" (builtins.toJSON {
    inherit raw libRoot optimize;
    binaryen = pkgs.binaryen;
    records = pin.integrity;
    validator = map (builtins.hashFile "sha256") [ validator abiRules ];
  });
  flags = lib.concatMapStringsSep " " (name: "--allow ${lib.escapeShellArg name}") allow;
in pkgs.runCommand "chronolog-wasi-${pname}-${version}" {
  nativeBuildInputs = [ pkgs.nodejs_24 pkgs.binaryen ];
  passthru = { inherit pname version buildSystem; };
} ''
  mkdir -p node_modules/@chronolog/records
  tar xzf ${records} -C node_modules/@chronolog/records --strip-components=1
  mkdir -p scripts packages/wasm-os/src
  cp ${validator} scripts/validate-wasi-abi.mjs
  cp ${abiRules} packages/wasm-os/src/wasi-abi.mjs
  wasm-opt ${optimize} ${raw}/guest.wasm -o optimized.wasm
  node scripts/validate-wasi-abi.mjs optimized.wasm --emit "$out" --name ${lib.escapeShellArg pname} \
    --version ${lib.escapeShellArg version} --recipe ${recipe} ${flags} \
    ${lib.optionalString (libRoot != null) "--lib-root ${libRoot}"}
  node scripts/validate-wasi-abi.mjs --verify "$out" ${flags}
''
