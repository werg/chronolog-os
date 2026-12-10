# Invoke with pkgs configured with the same rust-overlay as flake.nix.
{ pkgs }:
let
  inherit (pkgs) lib;
  spec = (builtins.fromTOML (builtins.readFile ../../rust-toolchain.toml)).toolchain;
  rust = pkgs.rust-bin.stable.${spec.channel}.minimal.override {
    targets = spec.targets;
  };
  vendor = pkgs.rustPlatform.importCargoLock { lockFile = ./Cargo.lock; };
in pkgs.stdenv.mkDerivation {
  pname = "chronolog-wasi-specialty";
  version = "0.1.0";
  src = lib.fileset.toSource {
    root = ../..;
    fileset = lib.fileset.unions [
      ../../rust-toolchain.toml
      ../../flake.lock
      ../../scripts/build-specialty.mjs
      ./Cargo.toml
      ./Cargo.lock
      ./biome
      ./resvg
      ./ruff
      ./typst
      ./font-pack.mjs
      ./test.mjs
    ];
  };
  nativeBuildInputs = [ rust pkgs.nodejs_24 pkgs.python3 ];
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
    cp -RL ${vendor} "$CHRONOLOG_CARGO_VENDOR"
    cat > "$CARGO_HOME/config.toml" <<CONFIG
    [source.crates-io]
    replace-with = "vendored-sources"
    [source.vendored-sources]
    directory = "$CHRONOLOG_CARGO_VENDOR"
    CONFIG
    node scripts/build-specialty.mjs
    runHook postBuild
  '';
  doCheck = true;
  checkPhase = ''
    runHook preCheck
    node --test packages/specialty/test.mjs
    runHook postCheck
  '';
  installPhase = ''
    mkdir -p "$out/share/chronolog"
    cp packages/specialty/artifacts/*.wasm "$out/"
    cp -R packages/specialty/artifacts/typst-lib "$out/"
    cp packages/specialty/Cargo.lock flake.lock rust-toolchain.toml "$out/share/chronolog/"
    cd "$out"
    python3 - <<'PYTHON'
    import pathlib, zipfile
    root = pathlib.Path("typst-lib")
    with zipfile.ZipFile("typst.lib.zip", "w") as dest:
        for path in sorted(root.rglob("*")):
            if path.is_file():
                dest.writestr(zipfile.ZipInfo(str(path.relative_to(root))), path.read_bytes())
    PYTHON
    sha256sum *.wasm typst.lib.zip typst-lib/{LICENSE,NOTICE,fonts/*} share/chronolog/* > SHA256SUMS
  '';
}
