# SPDX-License-Identifier: MIT
# The list by which a device knows the image's programs and libraries when it checks a Wasm-native
# proof (Chronolog's docs/WASM_NATIVE_PROOFS.md, "By what a check knows a module"): their roots, as
# Chronolog's option `moduleRoots` takes them. A device makes the root of a small one itself, and has
# to be told that of a shell, Node.js or CPython.
#
#   line file       one module's lines: its hash, 1 if it is a library for programs with exceptions,
#                   and its root. Made again when the module or the lowering changes. A module that has
#                   no proof has no line, and the build's log says why.
#   list [ file ]   the list, one file, from these modules in any order.
#   command         what makes the lines, native.
#
# `file` is the path of a module in whatever holds it: "${bc}/bin/bc". What puts an image together
# gives the list the same files that it puts in, so none can be left out. Prepared forms
# (*.continuation.wasm) don't belong here: no proof is about those.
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
  # Only what the build reads, so nothing else in Chronolog makes the lines anew
  part = path: without: builtins.path {
    name = "chronolog-${baseNameOf path}";
    path = source + "/${path}";
    filter = file: _: !(builtins.elem (baseNameOf file) ([ "target" "node_modules" ".cargo" ] ++ without));
  };

  toolchain = (builtins.fromTOML (builtins.readFile (source + "/proofs/wasm-native/rust-toolchain.toml"))).toolchain;
  rust = pkgs.rust-bin.stable.${toolchain.channel}.minimal;
  command = (pkgs.makeRustPlatform { cargo = rust; rustc = rust; }).buildRustPackage {
    pname = "chronolog-module-roots";
    version = "0.1.0";
    src = pkgs.runCommand "chronolog-lowering" { } ''
      mkdir -p $out/system
      cp -r ${part "proofs/wasm-native" [ "prover" "seal" "tests" "fixtures" ]} $out/wasm-native
      ${lib.concatMapStrings (name: "cp -r ${part "proofs/system/${name}" [ ]} $out/system/${name}\n") [ "core" "compiler" "run-statement" ]}
    '';
    sourceRoot = "chronolog-lowering/wasm-native/checker";
    cargoLock = { lockFile = source + "/proofs/wasm-native/checker/Cargo.lock"; allowBuiltinFetchGit = true; };
    buildPhase = ''
      runHook preBuild
      cargo build --locked --offline --release --example roots
      runHook postBuild
    '';
    doCheck = false;
    installPhase = "install -Dm555 target/release/examples/roots $out/bin/module-roots";
  };

  line = file: pkgs.runCommand "module-roots-${lib.strings.sanitizeDerivationName (baseNameOf (builtins.unsafeDiscardStringContext file))}" { } ''
    ${command}/bin/module-roots folded ${lib.escapeShellArg file} > $out
  '';
in {
  inherit command line;
  # The paths of the lines come by a file, since there can be more than a command line holds
  list = files: pkgs.runCommand "module-roots.txt" { lines = map line files; passAsFile = [ "lines" ]; } ''
    cat $(cat $linesPath) | LC_ALL=C sort -u > $out
  '';
}
