# A small self-hosted C compiler. Only the first-stage bootstrap runs natively.
# xcc-import-names.patch keeps an import's field name apart from its C symbol, so a libc function
# can wrap a same-named host import (pipe, dup2, posix_spawn, waitpid). xcc-posix.patch adds
# libchronolog-posix's process, signal and terminal support to wlibc (see packages/wasi-posix).
{ pkgs }:
pkgs.stdenv.mkDerivation {
  pname = "chronolog-wasi-wcc";
  version = "465449db";
  src = pkgs.fetchurl {
    url = "https://codeload.github.com/tyfkda/xcc/tar.gz/465449dbfa2be73b8d9bd867f7c8b9af76d27438";
    name = "xcc.tar.gz";
    sha256 = "2080feaf809c0203da90bc986b8a69ada86d66f6c4a65234555dd1fa890362b5";
  };
  patches = [ ./xcc.patch ./xcc-import-names.patch ./xcc-posix.patch ];
  postPatch = ''
    cp ${../wasi-posix/include/termios.h} include/termios.h
  '';
  nativeBuildInputs = [ pkgs.llvmPackages.llvm pkgs.python3 ];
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
    cd "$out"
    python3 - <<'PYTHON'
    import pathlib, zipfile
    root = pathlib.Path("wcc-lib")
    with zipfile.ZipFile("wcc.lib.zip", "w") as dest:
        for path in sorted(root.rglob("*")):
            if path.is_file():
                dest.writestr(zipfile.ZipInfo(str(path.relative_to(root))), path.read_bytes())
    PYTHON
    sha256sum wcc.wasm wcc.lib.zip > SHA256SUMS
  '';
}
