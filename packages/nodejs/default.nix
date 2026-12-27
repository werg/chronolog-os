# SPDX-License-Identifier: MIT
# Node.js for the OS (docs/NODEJS.md): build.sh's steps, each group a derivation, on the sources of sources.json.
#
#   nix build .#nodejs           build/edge and data, as build.sh leaves them for scripts/build-node-image.ts
#   nodejs.openssl .program      what is made on the way; the second has the engine's sources too, which test/check.sh tests by themselves
# `compiler`: Chronolog's packages (packages/image/compiler.nix), whose kernel runs the program to compile its library.
{ pkgs, compiler }:
let
  inherit (pkgs) lib;
  sources = builtins.fromJSON (builtins.readFile ./sources.json);
  sdk = import ../nix-autoport/python/wasi-sdk.nix { inherit pkgs; };
  fetch = name: source: pkgs.fetchgit ({ name = "nodejs-${baseNameOf name}"; inherit (source) url rev hash; fetchSubmodules = false; }
    // lib.optionalAttrs (source ? only) { sparseCheckout = source.only; nonConeMode = true; });
  folders = lib.mapAttrs fetch sources.folders;
  # What the program is made of; the tests and the notes make nothing anew
  port = lib.fileset.toSource {
    root = ../..;
    fileset = lib.fileset.unions [
      (lib.fileset.difference ./. (lib.fileset.unions [ ./test ./README.md ./default.nix ./run.mts ./suite.mts ./os.mts ]))
      ../wasi-posix/src ../wasi-posix/include ../nix-autoport/python/image.mjs ../nix-autoport/python/collect.mjs ../nix-autoport/python/pyext-object.mjs
    ];
  };
  # The folder has one name in all of them: the program says /node where it names a source
  step = name: needs: script: pkgs.stdenv.mkDerivation {
    inherit name;
    nativeBuildInputs = [ pkgs.cmake pkgs.perl pkgs.python3 pkgs.rsync pkgs.nodejs_24 ] ++ needs;
    dontUnpack = true; dontConfigure = true; dontFixup = true; dontInstall = true;
    buildPhase = ''
      export NODE_BUILD=$PWD/node J=$NIX_BUILD_CORES HOME=$TMPDIR
      mkdir node; cp -r ${sdk} node/sdk; chmod -R u+w node/sdk
      build() { bash ${port}/packages/nodejs/build.sh "$@"; }
      ${script}
    '';
  };
  openssl = step "nodejs-openssl" [ ] ''
    mkdir -p node/edgejs/deps/openssl; cp -r ${folders.edgejs}/deps/openssl/openssl node/edgejs/deps/openssl/; chmod -R u+w node/edgejs
    build posix ssl
    mkdir "$out"; cp -r node/ssl "$out/ssl"
  '';
  program = step "nodejs-program" [ ] ''
    ${lib.concatStrings (lib.mapAttrsToList (name: source: ''
      mkdir -p node/${name}; cp -r ${source}/. node/${name}/; chmod -R u+w node/${name}
      ${lib.optionalString (sources.folders.${name} ? patch) "(cd node/${name} && patch -p1 < ${port}/packages/nodejs/${sources.folders.${name}.patch})"}
    '') folders)}
    cp -r --no-preserve=mode ${openssl}/ssl node/ssl
    ${lib.concatStrings (lib.mapAttrsToList (name: source: ''
      cp ${pkgs.fetchurl { inherit (source) url hash; }} node/${name}-${source.version}.${lib.last (lib.splitString "." source.url)}
    '') sources.archives)}
    build posix patch cfg mk data npm headers || { tail -n 40 node/cfg.log node/make.log; exit 1; }
    mkdir -p "$out/build"; cp node/build/edge "$out/build/"; cp -r node/data "$out/data"
    cp -r node/edgejs/napi/quickjs/deps/quickjs "$out/engine"
  '';
  # packages/nodejs/run.mts with the kernel that it runs programs on
  runner = pkgs.runCommand "nodejs-runner" { } ''
    mkdir -p "$out/packages/nodejs"; cp ${./run.mts} "$out/packages/nodejs/run.mts"; ln -s ${compiler}/node_modules "$out/node_modules"
  '';
in (step "nodejs" [ ] ''
  cp -r --no-preserve=mode ${program}/build ${program}/data node/
  export RUN="node --preserve-symlinks --preserve-symlinks-main ${runner}/packages/nodejs/run.mts $NODE_BUILD/build/edge -m 2048 -f 300000000000 -p node=$NODE_BUILD/data --"
  build library compiled || { tail -n 20 node/library.err node/compiled.err; exit 1; }
  mkdir -p "$out/build"; cp node/build/edge "$out/build/"; cp -r node/data "$out/data"
'').overrideAttrs { passthru = { inherit openssl program folders; }; }
