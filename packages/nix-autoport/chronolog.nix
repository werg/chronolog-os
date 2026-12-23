# SPDX-License-Identifier: MIT
# The vendored Chronolog packages and what they load, as a node_modules directory for the scripts
# that run inside a build. Files and digests are package-lock.json's.
{ native }:
let
  inherit (native) lib;
  root = ../..;
  lock = (builtins.fromJSON (builtins.readFile (root + "/package-lock.json"))).packages;
  wanted = lib.filterAttrs (path: _: builtins.match "node_modules/(@chronolog/[^/]+|@jitl/[^/]+|quickjs-emscripten-core|binaryen)" path != null) lock;
  tarball = entry: if lib.hasPrefix "file:" entry.resolved
    then root + "/${lib.removePrefix "file:" entry.resolved}"
    else native.fetchurl { url = entry.resolved; hash = entry.integrity; };
in native.runCommand "chronolog-node-modules" { } (lib.concatStrings (lib.mapAttrsToList (path: entry: ''
  mkdir -p "$out/${path}"
  tar -xzf ${tarball entry} -C "$out/${path}" --strip-components=1
'') wanted))
