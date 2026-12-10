# SPDX-License-Identifier: MIT
# The third-party Graphviz module is a pinned input, adapted by our own script.
{ pkgs }:
let
  graphviz = pkgs.fetchurl {
    url = "https://github.com/pablormier/wasi-graphviz/releases/download/v0.1.7/graphviz.wasm";
    sha256 = "8669ed553e371ca1e5c0f20864235d8998493f3a7182e8d0efd36f12e614d352";
  };
  lock = builtins.fromJSON (builtins.readFile ../../package-lock.json);
  pin = lock.packages."node_modules/binaryen";
  binaryen = pkgs.fetchurl {
    url = pin.resolved;
    hash = pin.integrity;
  };
in pkgs.runCommand "chronolog-dot" {
  nativeBuildInputs = [ pkgs.nodejs_24 pkgs.gnutar pkgs.gzip ];
} ''
  mkdir -p node_modules/binaryen scripts "$out"
  tar xzf ${binaryen} --strip-components=1 -C node_modules/binaryen
  cp ${../../scripts/build-dot.mjs} scripts/build-dot.mjs
  node scripts/build-dot.mjs ${graphviz}
  cp packages/specialty/artifacts/dot.wasm "$out/"
  (cd "$out" && sha256sum dot.wasm > SHA256SUMS)
''
