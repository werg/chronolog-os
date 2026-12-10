# A small self-hosted C compiler. Only the first-stage bootstrap runs natively.
{ pkgs }:
pkgs.stdenv.mkDerivation {
  pname = "chronolog-wasi-wcc";
  version = "465449db";
  src = pkgs.fetchurl {
    url = "https://codeload.github.com/tyfkda/xcc/tar.gz/465449dbfa2be73b8d9bd867f7c8b9af76d27438";
    name = "xcc.tar.gz";
    sha256 = "2080feaf809c0203da90bc986b8a69ada86d66f6c4a65234555dd1fa890362b5";
  };
  patches = [ ./xcc.patch ];
  nativeBuildInputs = [ pkgs.llvmPackages.llvm ];
  strictDeps = true;
  dontConfigure = true;
  dontFixup = true;
  buildPhase = ''
    runHook preBuild
    make -j2 wcc-gen2
    runHook postBuild
  '';
  installPhase = ''
    mkdir -p "$out/wcc-lib/lib"
    cp cc.wasm "$out/wcc.wasm"
    cp lib/wcrt0.a lib/wlibc.a "$out/wcc-lib/lib/"
    cp -R include LICENSE "$out/wcc-lib/"
    (cd "$out" && LC_ALL=C find wcc.wasm wcc-lib -type f | LC_ALL=C sort | xargs sha256sum > SHA256SUMS)
  '';
}
