# Calls a flake whose tree is mounted, as Nix's call-flake.nix does, with two differences: the root
# is given as its `sourceInfo`, and an input that no lock file pins is this OS's nixpkgs when it asks
# for nixpkgs, with a warning. `known` names the source trees this OS has.
{ root, known, nixpkgs }:
let
  inherit (builtins) mapAttrs isList head tail substring stringLength;
  hasPrefix = prefix: text: substring 0 (stringLength prefix) text == prefix;

  call = sourceInfo: subdir: inputsOf:
    let
      outPath = sourceInfo.outPath + (if subdir == "" then "" else "/" + subdir);
      flake = import (outPath + "/flake.nix");
      inputs = inputsOf flake outPath;
      outputs = flake.outputs (inputs // { self = result; });
      result = outputs // sourceInfo // { inherit outPath inputs outputs sourceInfo; _type = "flake"; };
    in
    result;

  # Inputs by the lock file.
  resolve = lock: spec: if isList spec then byPath lock lock.root spec else spec;
  byPath = lock: node: path:
    if path == [ ] then node else byPath lock (resolve lock lock.nodes.${node}.inputs.${head path}) (tail path);
  lockedNodes = lock: rootSource:
    let
      nodes = mapAttrs (key: node:
        let
          isRoot = key == lock.root;
          relative = !isRoot && node.locked.type or null == "path" && !hasPrefix "/" node.locked.path;
          parent = nodes.${byPath lock lock.root node.parent};
          sourceInfo =
            if isRoot then rootSource
            else if relative then parent.sourceInfo
            else builtins.fetchTree (node.info or { } // removeAttrs node.locked [ "dir" ]);
          subdir =
            if isRoot then ""
            else if relative then (if parent.subdir == "" then "" else parent.subdir + "/") + node.locked.path
            else node.locked.dir or "";
        in
        {
          inherit sourceInfo subdir;
          result =
            if node.flake or true then
              call sourceInfo subdir (flake: outPath:
                mapAttrs (name: spec: nodes.${resolve lock spec}.result) (node.inputs or { })
                // (if isRoot then unlocked flake outPath (node.inputs or { }) else { }))
            else
              sourceInfo // { inherit sourceInfo; outPath = sourceInfo.outPath + (if subdir == "" then "" else "/" + subdir); };
        }) lock.nodes;
    in
    nodes.${lock.root}.result;

  # The inputs a flake declares, or its `outputs` names, that its lock file does not have.
  unlocked = flake: outPath: locked:
    let
      declared = flake.inputs or { };
      implied = removeAttrs (mapAttrs (name: _: { url = name; }) (builtins.functionArgs flake.outputs)) [ "self" ];
      wanted = removeAttrs (implied // declared) (builtins.attrNames locked);
      inputs = mapAttrs (name: spec:
        let url = spec.url or (if spec ? type then "${spec.type}:${spec.owner or ""}/${spec.repo or spec.path or ""}" else name); in
        if spec ? follows then
          (if locked ? ${spec.follows} then throw "the lock file lacks the input '${name}'" else inputs.${spec.follows})
        else if nixpkgs != null && (url == "nixpkgs" || url == "flake:nixpkgs" || hasPrefix "github:NixOS/nixpkgs" url || hasPrefix "github:nixos/nixpkgs" url || hasPrefix "nixpkgs/" url) then
          builtins.warn "input '${name}' (${url}) is not locked: using this OS's nixpkgs${if nixpkgs ? rev then ", revision ${nixpkgs.rev}" else ""}" (called nixpkgs)
        else if hasPrefix "path:./" url then
          called (root // { outPath = outPath + substring 6 (stringLength url) url; })
        else
          throw "input '${name}' (${url}) is not locked, and this nix downloads nothing: this OS has the source trees ${toString known}. Lock the flake where it can be fetched (nix flake lock), with its trees mounted here as packages"
      ) wanted;
    in
    inputs;

  called = info:
    let file = info.outPath + "/flake.lock"; in
    if builtins.pathExists file then lockedNodes (builtins.fromJSON (builtins.readFile file)) info
    else call info "" (flake: outPath: unlocked flake outPath { });
in
called root
