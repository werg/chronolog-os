# SPDX-License-Identifier: MIT
# The list by which a device knows the image's programs when it checks a Wasm-native proof (Chronolog's
# docs/WASM_NATIVE_PROOFS.md, "Runs with files"): a line for each program, with the hash of what
# Chronolog's lowering makes of it.
#
#   line file       one program's line. Made again when the program or the lowering changes.
#   list [ file ]   the list, one file, from the lines of these programs in any order.
#   command         the lowering, native.
#
# `file` is the path of a program in whatever holds it: "${bc}/bin/bc". What puts an image together
# gives the list the same programs that it puts in, so none can be left out. Prepared forms
# (*.continuation.wasm) and libraries don't belong here: no proof is about those.
#
# `chronolog`: a checkout, for a Chronolog that isn't released. Else it is the commit that the npm
# packages of package-lock.json were built from.
{ pkgs, chronolog ? null }:
let
  inherit (pkgs) lib;
  peerSession = (builtins.fromJSON (builtins.readFile ../../package-lock.json)).packages."node_modules/@chronolog/peer-session";
  provenance = pkgs.runCommand "chronolog-provenance.json" { } ''
    tar xzf ${pkgs.fetchurl { url = peerSession.resolved; hash = peerSession.integrity; }} -O package/provenance.json > $out
  '';
  source = if chronolog != null then chronolog else
    let from = builtins.fromJSON (builtins.unsafeDiscardStringContext (builtins.readFile provenance));
    in builtins.fetchGit { url = "https://github.com/${from.repository}"; rev = from.source; allRefs = true; };
  # Only what a build reads, so nothing else in Chronolog makes the lines anew
  part = path: without: builtins.path {
    name = "chronolog-${baseNameOf path}";
    path = source + "/${path}";
    filter = file: _: !(builtins.elem (baseNameOf file) ([ "target" "node_modules" ".cargo" ] ++ without));
  };

  toolchain = (builtins.fromTOML (builtins.readFile (source + "/proofs/wasm-native/rust-toolchain.toml"))).toolchain;
  rust = pkgs.rust-bin.stable.${toolchain.channel}.minimal;
  command = (pkgs.makeRustPlatform { cargo = rust; rustc = rust; }).buildRustPackage {
    pname = "chronolog-file-hash";
    version = "0.1.0";
    src = pkgs.runCommand "chronolog-lowering" { } ''
      mkdir -p $out/system
      cp -r ${part "proofs/wasm-native" [ "checker" "prover" "seal" "tests" "fixtures" ]} $out/wasm-native
      cp -r ${part "proofs/system/core" [ ]} $out/system/core
      cp -r ${part "proofs/system/compiler" [ ]} $out/system/compiler
      cp -r ${part "proofs/system/run-statement" [ ]} $out/system/run-statement
    '';
    sourceRoot = "chronolog-lowering/wasm-native";
    cargoLock = { lockFile = source + "/proofs/wasm-native/Cargo.lock"; allowBuiltinFetchGit = true; };
    buildPhase = ''
      runHook preBuild
      cargo build --locked --offline --release --example file_hash --config profile.release.debug=0
      runHook postBuild
    '';
    doCheck = false;
    installPhase = "install -Dm555 target/release/examples/file_hash $out/bin/file_hash";
  };

  # A proof is about a program without its exceptions and threads: the runtime's own step makes that, in TypeScript
  hashes = (builtins.fromJSON (builtins.readFile (source + "/packages/canonical/package.json"))).dependencies."@noble/hashes";
  integrity = lib.head (lib.splitString "}" (lib.last (lib.splitString "'@noble/hashes@${hashes}':\n    resolution: {integrity: " (builtins.readFile (source + "/pnpm-lock.yaml")))));
  tool = pkgs.runCommand "chronolog-program-files.mjs" { nativeBuildInputs = [ pkgs.esbuild ]; } ''
    mkdir -p tools/lib node_modules/@chronolog node_modules/@noble/hashes
    cp ${part "tools/wasm-program-files.ts" [ ]} tools/wasm-program-files.ts
    cp ${part "tools/lib/owned-temp.ts" [ ]} tools/lib/owned-temp.ts
    ${lib.concatMapStrings (name: "cp -r ${part "packages/${name}" [ ]} node_modules/@chronolog/${name}\n") [ "canonical" "protocol" "materializer" ]}
    ln -s node_modules/@chronolog packages
    tar xzf ${pkgs.fetchurl { url = "https://registry.npmjs.org/@noble/hashes/-/hashes-${hashes}.tgz"; hash = integrity; }} --strip-components=1 -C node_modules/@noble/hashes
    esbuild tools/wasm-program-files.ts --bundle --platform=node --format=esm --outfile=$out
  '';
  run = "${pkgs.nodejs_24}/bin/node ${tool}";

  line = file: pkgs.runCommand "program-file-${lib.strings.sanitizeDerivationName (baseNameOf (builtins.unsafeDiscardStringContext file))}" { } ''
    ${run} --command ${command}/bin/file_hash --line ${lib.escapeShellArg file} > $out
  '';
in {
  inherit command line;
  # The paths of the lines come by a file, since there can be more than a command line holds
  list = files: pkgs.runCommand "program-files.json" { lines = map line files; passAsFile = [ "lines" ]; } ''
    ${run} --join $(cat $linesPath) > $out
  '';
}
