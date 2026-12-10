# SPDX-License-Identifier: MIT
# Compile the guest driver and package the pinned YoWASP WASI binary + SDK.
{ pkgs }:
let
  compiler = pkgs.fetchurl {
    url = "https://registry.npmjs.org/@yowasp/clang/-/clang-22.0.0-git20695-13.tgz";
    sha256 = "1fb5582be2ef27b0d2452ea5972b59bbc64b6cbbf99c33c4ac3510c60f3f56d6";
  };
  zig = import ../../wasm-os/zig-toolchain.nix { inherit pkgs; };
in pkgs.runCommand "chronolog-cc" {
  nativeBuildInputs = [ pkgs.python3 pkgs.gnutar pkgs.xz ];
} ''
  mkdir -p scripts packages/specialty/cc packages/specialty/notices "$TMPDIR/zig"
  cp ${../../../scripts/build-cc.py} scripts/build-cc.py
  cp ${../../../scripts/package_notices.py} scripts/package_notices.py
  cp ${../notices/llvm.txt} packages/specialty/notices/llvm.txt
  cp ${./main.zig} packages/specialty/cc/main.zig
  tar -xJf ${zig} -C "$TMPDIR/zig" --strip-components=1
  export ZIG="$TMPDIR/zig/zig"
  export ZIG_GLOBAL_CACHE_DIR="$TMPDIR/zig-global"
  export ZIG_LOCAL_CACHE_DIR="$TMPDIR/zig-local"
  python3 scripts/build-cc.py --archive ${compiler} --output "$out"
  (cd "$out" && sha256sum cc.wasm llvm.wasm cc.lib.zip llvm.lib.zip > SHA256SUMS)
''
