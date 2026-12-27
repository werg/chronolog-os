# SPDX-License-Identifier: MIT
# `roots` and what they depend on as package-lock.json pins them, as a node_modules folder: Chronolog's compiler, unless others are named.
# Another package's new version leaves it as it is, and with it every program it prepared.
{ pkgs, lockFile ? ../../package-lock.json, name ? "chronolog-compiler", roots ? [ "@chronolog/materializer" "@chronolog/peer-session" ] }:
let
  inherit (pkgs) lib;
  locked = (builtins.fromJSON (builtins.readFile lockFile)).packages;
  # npm looks for a dependency beside its dependent first, then further up
  find = from: package:
    let here = "${from}node_modules/${package}"; up = builtins.match "(.*)node_modules/(@[^/]+/)?[^/]+/" from;
    in if locked ? ${here} then here else if up == null then throw "package-lock.json lacks ${package}" else find (builtins.head up) package;
  needs = path: map (find "${path}/") (builtins.attrNames (locked.${path}.dependencies or { }));
  paths = map (entry: entry.key) (builtins.genericClosure {
    startSet = map (package: { key = find "" package; }) roots;
    operator = entry: map (key: { inherit key; }) (needs entry.key);
  });
in pkgs.runCommand "${name}-${locked."node_modules/@chronolog/materializer".version}" { } (lib.concatMapStrings (path: ''
  mkdir -p "$out/${path}"
  tar -xzf ${pkgs.fetchurl { url = locked.${path}.resolved; hash = locked.${path}.integrity; }} --strip-components=1 -C "$out/${path}"
'') (lib.sort (a: b: a < b) paths))
