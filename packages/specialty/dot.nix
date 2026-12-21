# SPDX-License-Identifier: MIT
# Cross-compile Graphviz itself. The wasi-graphviz wheel binary is unused.
{ pkgs }:
let
  graphviz = pkgs.fetchurl {
    url = "https://gitlab.com/graphviz/graphviz/-/archive/16.1.3/graphviz-16.1.3.tar.gz";
    sha256 = "4e80e21cd5e7a5169b83bfcd27fe1ee6c3967e13faa24735ccbf8131bdd4a07b";
  };
  wrapper = pkgs.fetchurl {
    url = "https://codeload.github.com/pablormier/wasi-graphviz/tar.gz/refs/tags/v0.1.7";
    sha256 = "2e70e3856683d08e868c13f132eeb37d5f3c4def4da6f54daa98da1ca9e16f53";
  };
  zig = import ../wasm-os/zig-toolchain.nix { inherit pkgs; };
  lock = builtins.fromJSON (builtins.readFile ../../package-lock.json);
  pin = lock.packages."node_modules/binaryen";
  binaryen = pkgs.fetchurl {
    url = pin.resolved;
    hash = pin.integrity;
  };
in pkgs.runCommand "chronolog-dot" {
  nativeBuildInputs = with pkgs; [
    nodejs_24 gnutar gzip xz python3 bash cmake gnumake bison flex pkg-config
  ];
} ''
  mkdir -p node_modules/binaryen scripts packages/specialty/notices "$TMPDIR/zig" "$out"
  tar xzf ${binaryen} --strip-components=1 -C node_modules/binaryen
  tar -xJf ${zig} -C "$TMPDIR/zig" --strip-components=1
  export PATH="$TMPDIR/zig:$PATH"
  export ZIG_GLOBAL_CACHE_DIR="$TMPDIR/zig-global"
  export ZIG_LOCAL_CACHE_DIR="$TMPDIR/zig-local"
  cp ${../../scripts/build-dot.mjs} scripts/build-dot.mjs
  cp ${../../scripts/owned-temp-dir.mjs} scripts/owned-temp-dir.mjs
  cp ${../../scripts/package_notices.py} scripts/package_notices.py
  cp ${./graphviz.py} packages/specialty/graphviz.py
  cp ${./notices/dot.txt} packages/specialty/notices/dot.txt
  node scripts/build-dot.mjs --from-source ${graphviz} ${wrapper}
  cp packages/specialty/artifacts/{dot.wasm,dot.lib.zip} "$out/"
  (cd "$out" && sha256sum dot.wasm dot.lib.zip > SHA256SUMS)
''
