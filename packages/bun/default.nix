# SPDX-License-Identifier: MIT
# Bun for the OS (README.md): the steps of build-jsc.sh and of port/, each group a derivation, on the sources of sources.json.
#
#   nix build .#bun.engine       JavaScriptCore's libraries and headers as Bun links them, ICU, and the C library built for them
#   nix build .#bun.generated    Bun's sources as they are compiled: patched, with what its generators write and what `libc` lacks
#   nix build .#bun.objects      Bun's C and C++, and BoringSSL, highway and SQLite
#   nix build .#bun.library      Bun's Rust as one archive
#   nix build .#bun.program      bun.wasm
# `nodejs`: packages/nodejs, whose sources have the ICU that both engines get. `nightly`: Rust's nightly compilers by date.
{ pkgs, nodejs, nightly }:
let
  inherit (pkgs) lib;
  sources = builtins.fromJSON (builtins.readFile ./sources.json);
  sdk = import ../nix-autoport/python/wasi-sdk.nix { inherit pkgs; };
  webkit = pkgs.fetchgit { name = "bun-webkit-source"; inherit (sources.webkit) url rev hash; sparseCheckout = sources.webkit.only; nonConeMode = true; fetchSubmodules = false; };
  # Bun for the machine that builds: it runs the engine's generators
  release = pkgs.stdenv.mkDerivation {
    name = "bun-release";
    src = pkgs.fetchurl sources.release.${pkgs.stdenv.buildPlatform.system};
    nativeBuildInputs = [ pkgs.unzip pkgs.autoPatchelfHook ];
    buildInputs = [ pkgs.stdenv.cc.cc.lib ];
    dontStrip = true;   # its scripts are at the end of the file
    installPhase = ''install -D bun "$out/bin/bun"'';
  };
  port = lib.fileset.toSource {
    root = ../..;
    fileset = lib.fileset.unions [ ./build-jsc.sh ./toolchain.cmake ./webkit.patch ./icu-trim.py ../wasi-posix/src ../wasi-posix/include ];
  };
  engine = pkgs.stdenv.mkDerivation {
    name = "bun-engine";
    nativeBuildInputs = [ pkgs.cmake pkgs.nodejs_24 pkgs.perl pkgs.python3 pkgs.ruby ];
    dontUnpack = true; dontConfigure = true; dontFixup = true; dontInstall = true;
    buildPhase = ''
      export BUN_BUILD=$PWD/bun J=$NIX_BUILD_CORES HOME=$TMPDIR EVENT_LOOP=ON
      mkdir -p bun/edgejs/deps bun/bun-linux-{x64,aarch64}
      ln -s ${sdk} bun/sdk
      ln -s ${release}/bin/bun bun/bun-linux-x64/bun; ln -s ${release}/bin/bun bun/bun-linux-aarch64/bun
      cp -r --no-preserve=mode ${nodejs.folders.edgejs}/deps/icu-small bun/edgejs/deps/icu-small
      cp -r ${webkit} bun/webkit; chmod -R u+w bun/webkit
      patch -d bun/webkit -p1 -s < ${port}/packages/bun/webkit.patch
      patchShebangs bun/webkit/Source bun/webkit/Tools
      bash ${port}/packages/bun/build-jsc.sh posix icu cfg lib || { tail -n 40 bun/*.log; exit 1; }
      cd bun
      mkdir -p "$out/jsc/lib" "$out/icu" "$out/posix/build"
      cp build/cmakeconfig.h "$out/jsc/"
      for part in JavaScriptCore WTF bmalloc; do
        mkdir "$out/jsc/$part"; cp -rL build/$part/*Headers "$out/jsc/$part/"
        # CMake's archives only name their objects
        sdk/bin/llvm-ar qLcs "$out/jsc/lib/lib$part.a" build/lib/lib$part.a
      done
      cp -r icu/lib icu/include "$out/icu/"
      cp -r posix/include "$out/posix/"; cp posix/build/libchronolog-posix.a "$out/posix/build/"
    '';
  };
  bun = pkgs.fetchgit { name = "bun-source"; inherit (sources.bun) url rev hash; fetchSubmodules = false; };
  # What the locks of Bun's generators pin, as Bun's cache: its build installs them itself, in three folders
  packages = pkgs.stdenv.mkDerivation {
    name = "bun-packages";
    nativeBuildInputs = [ release pkgs.cacert ];
    dontUnpack = true; dontConfigure = true; dontFixup = true; dontInstall = true;
    buildPhase = ''
      export HOME=$TMPDIR BUN_INSTALL_CACHE_DIR=$out
      for folder in . src/node-fallbacks packages/bun-error; do
        mkdir -p locks/$folder; cp ${bun}/$folder/{package.json,bun.lock} locks/$folder/
      done
      mkdir -p locks/packages/bun-types; cp ${bun}/packages/bun-types/package.json locks/packages/bun-types/
      for folder in . src/node-fallbacks packages/bun-error; do (cd locks/$folder && bun install --frozen-lockfile --ignore-scripts); done
      find "$out" -type l -delete   # an index by absolute paths, which Bun does without
    '';
    outputHashMode = "recursive";
    outputHash = sources.packages.${pkgs.stdenv.buildPlatform.system};
  };
  # port/ in the order of its README, in folders that have one name in all steps
  step = name: needs: files: script: pkgs.stdenv.mkDerivation {
    inherit name;
    nativeBuildInputs = [ pkgs.nodejs_24 pkgs.python3 release ] ++ needs;
    dontUnpack = true; dontConfigure = true; dontFixup = true; dontInstall = true;
    buildPhase = ''
      export HOME=$TMPDIR J=$NIX_BUILD_CORES W=$PWD/work BUN_SRC=$PWD/bun WEBKIT=$PWD/webkit SDK=${sdk}
      export POSIX=${engine}/posix POSIX_INCLUDE=${engine}/posix/include JSC_BUILD=${engine}/jsc ICU=${engine}/icu
      cp -r --no-preserve=mode ${lib.fileset.toSource { root = ../..; fileset = lib.fileset.unions files; }} repo
      PORT=$PWD/repo/packages/bun/port
      ${script}
    '';
  };
  generated = step "bun-generated" [ pkgs.rust-bindgen-unwrapped pkgs.rustfmt pkgs.perl ]
    [ ./sources.json ./port/port.sh ./port/bun.patch ./port/patches ./port/libc.patch ./port/hand.rs ./port/wrapper.h ./port/used.txt ./port/gen-aot.ts ./port/gen-libc.py ./port/gen-verify.py ./port/epoll/include ] ''
      cp -r --no-preserve=mode ${bun} bun
      cp -r ${packages} cache; chmod -R u+w cache; export BUN_INSTALL_CACHE_DIR=$PWD/cache
      (cd bun && bun install --frozen-lockfile)
      cp -r --no-preserve=mode ${webkit} webkit; patch -d webkit -p1 -s < ${./webkit.patch}
      mkdir work
      ${lib.concatStrings (lib.mapAttrsToList (name: archive: "cp ${pkgs.fetchurl archive} work/${name}.tar.gz\n") sources.archives)}
      export GIT_SHA=${sources.bun.rev}   # a source tree without its history
      bash $PORT/port.sh work src deps codegen libc
      rm work/port/node_modules; mkdir "$out"
      rm -r work/port/{test,docs} bun/vendor/boringssl/{fuzz,third_party/wycheproof_testvectors}   # nothing compiled reads them
      mv bun/vendor "$out/vendor"; mv work/port work/rs "$out/"
    '';
  objects = step "bun-objects" [ ] [ ./port/build-c.py ./port/epoll/include ./port/wasm ../nodejs/webassembly ] ''
      mkdir bun work; cp -r --no-preserve=mode ${generated}/vendor bun/vendor; cp -r --no-preserve=mode ${generated}/port work/port
      python3 -I $PORT/build-c.py work bun wasm boringssl highway sqlite
      [ -s work/cc-errors.txt ] && { head -c 6000 work/cc-errors.txt; exit 1; }
      find work/obj -type f ! -name '*.o' -delete; cp -r work/obj "$out"
    '';
  # Rust as Bun pins it: nightly, with the standard library's sources, which are compiled for threads
  rust = nightly."2026-11-14".minimal.override { extensions = [ "rust-src" ]; };
  crates = pkgs.symlinkJoin {
    name = "bun-crates";
    paths = map (vendor: "${vendor}/source-registry-0") [
      (pkgs.rustPlatform.fetchCargoVendor { name = "bun-own"; src = bun; hash = sources.crates.own; })
      (pkgs.rustPlatform.fetchCargoVendor { name = "bun-std"; src = "${rust}/lib/rustlib/src/rust/library"; hash = sources.crates.std; })
    ];
  };
  library = step "bun-library" [ rust pkgs.cmake ] [ ./port/port.sh ./port/wrap.sh ./sources.json ] ''
      mkdir bun work; cp -r --no-preserve=mode ${generated}/vendor bun/vendor; cp -r --no-preserve=mode ${generated}/port ${generated}/rs work/
      export CARGO_HOME=$PWD/cargo CARGO_NET_OFFLINE=true RUSTUP_TOOLCHAIN=; mkdir cargo
      printf '[source.crates-io]\nreplace-with = "vendor"\n[source.vendor]\ndirectory = "${crates}"\n' > cargo/config.toml
      chmod +x $PORT/wrap.sh; patchShebangs $PORT/wrap.sh
      bash $PORT/port.sh work staticlib
      mkdir "$out"; cp work/target/wasm32-wasip1-threads/release/libbun_executable.a "$out/"
    '';
  # bun.names.wasm keeps the functions' names; bun.map says what each part takes
  program = step "bun" [ ] [ ./spill.py ./port/link.sh ./port/link ./port/epoll ../nodejs/names.ts ../nix-autoport/python/image.mjs ../nix-autoport/python/collect.mjs ../nix-autoport/python/pyext-object.mjs ] ''
      mkdir work; ln -s ${objects} work/obj; ln -s ${generated}/port work/port
      export RUST_LIB=${library}/libbun_executable.a
      bash $PORT/link.sh work
      mkdir "$out"; cp work/bun.wasm work/bun.names.wasm work/link/bun.map work/link/absent.txt "$out/"
    '';
in { inherit engine release webkit packages generated objects crates library program; source = bun; }
