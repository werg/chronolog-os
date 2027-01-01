# SPDX-License-Identifier: MIT
# The OS image, each step a derivation of its own, so a change makes anew what depends on it and nothing else:
#
#   nix build .#image                   image.archive: the archive, and image.json, which Git has of it
#   image.packages.<attr>               a converted package of preinstall.json: its index entry, and its terminal programs as jobs
#   image.tested.<attr>                 that package's real uses, run in an OS; `nix build .#image.tested` runs them all
#   image.jobs.<name>                   the shell, Python, Node.js and Bun as jobs
#   image.tools.<name>                  the programs that ship ready to run once
#   image.python.modules.<name>         the extension modules of the interpreter and of each wheel, in both forms
#   image.files                         all of it in the layout of packages/nix-autoport, and module-roots.txt, by
#                                       which a device checks proofs of its larger programs
#   image.compiler                      Chronolog's compiler, as package-lock.json pins it
{ pkgs, autoport, commands, c-tools, nodejs, bun, moduleRoots }:
let
  inherit (pkgs) lib;
  compiler = import ./compiler.nix { inherit pkgs; };
  # A folder of this repository with the npm packages its programs import
  checkout = name: fileset: modules: pkgs.runCommand name { } ''
    cp -r ${lib.fileset.toSource { root = ../..; inherit fileset; }} "$out" && chmod u+w "$out"
    ln -s ${modules}/node_modules "$out/node_modules"
  '';
  # What prepare.ts is made of. Another file of packages/wasm-os prepares nothing anew
  steps = checkout "chronolog-image-steps" (lib.fileset.unions ([ ./prepare.ts ./program.ts ]
    ++ map (name: ../wasm-os/src + "/${name}.ts") [ "program-forms" "program-limits" "continuation-file" "python-wasm" ])) compiler;
  node = "node --preserve-symlinks --preserve-symlinks-main --disable-warning=ExperimentalWarning";
  prepare = name: args: pkgs.runCommand name { nativeBuildInputs = [ pkgs.nodejs_24 ]; } ''
    ${node} ${steps}/packages/image/prepare.ts ${lib.escapeShellArgs args} "$out"
  '';
  job = name: limits: program: prepare "${name}-job" [ "job" "${program}" limits ];
  tool = name: limits: program: prepare "${name}-tool" [ "tool" "${program}" limits ];

  curated = builtins.fromJSON (builtins.readFile ../nix-autoport/preinstall.json);
  # In the image's order: the first package with a command's name provides it
  converted = lib.concatMap (target: map (attr: { inherit attr; output = autoport.${target}.${attr}; }) curated.${target}) [ "wasi" "wasi-posix" ];

  outputOf = attr: (lib.findFirst (entry: entry.attr == attr) (throw "preinstall.json lacks ${attr}") converted).output;

  # The programs that join the parts, and those that run an OS
  library = import ./compiler.nix { inherit pkgs; name = "chronolog-packages"; roots = lib.attrNames (builtins.fromJSON (builtins.readFile ../../package.json)).dependencies; };
  typescript = lib.fileset.fileFilter (file: file.hasExt "ts");
  os = lib.fileset.unions [ (lib.fileset.fileFilter (file: lib.any file.hasExt [ "ts" "json" "py" "wasm" ]) ../wasm-os) ../nix-autoport/real-uses.ts ../../package.json ];
  joining = checkout "chronolog-image-join" (lib.fileset.unions [ os (typescript ./.) ../../scripts/image.ts ../../scripts/tar.ts ]) library;
  testing = checkout "chronolog-image-test" (lib.fileset.unions ([ os ./test.ts ./program.ts ../nix-autoport/run-real-uses.ts ../../scripts/owned-temp-dir.ts ]
    ++ map (name: ../../tests + "/${name}.ts") [ "job-helpers" "helpers" "present" ])) library;
  libraries = pkgs.linkFarm "chronolog-python-libraries" (map (pin: { name = baseNameOf pin.url; path = pkgs.fetchurl { inherit (pin) url sha256; }; })
    (builtins.fromJSON (builtins.readFile ../wasm-os/src/python-libs.json)));
in rec {
  inherit compiler;
  packages = lib.listToAttrs (map ({ attr, output }: lib.nameValuePair attr (prepare "prepared-${attr}" [ "package" "${output}" ])) converted);

  python = rec {
    interpreter = prepare "python-interpreter" [ "interpreter" "${autoport.python.image.dynamic}" ];
    modulesOf = name: folder: prepare "python-modules-${name}" [ "modules" "${folder}" "${jobs.python3}/json" ];
    unpacked = name: wheel: pkgs.runCommand "python-modules-of-${name}" { nativeBuildInputs = [ pkgs.unzip ]; } ''
      mkdir "$out"; for file in ${wheel}/*.whl; do unzip -q "$file" '*.so' -d "$out" || [ $? = 11 ]; done
    '';
    modules = { interpreter = modulesOf "interpreter" "${autoport.python.image.dynamic}/lib"; }
      // lib.mapAttrs (name: wheel: modulesOf name (unpacked name wheel)) autoport.python.wheel;
  };
  jobs = {
    sh = job "sh" "shell" "${commands}/chronolog-shell.wasm";
    python3 = job "python3" "python" "${python.interpreter}/python3.wasm";
    node = job "node" "node" "${nodejs}/build/edge";
    # As a job only: the form for single commands would add 82 MB
    bun = job "bun" "bun" "${bun.program}/bun.wasm";
  };
  tools = {
    sh = tool "sh" "shell" "${commands}/chronolog-shell.wasm";
    js = tool "js" "python" "${c-tools}/js.wasm";
    tree-sitter = tool "tree-sitter" "command" "${c-tools}/tree-sitter.wasm";
    oxc = tool "oxc" "command" "${commands}/tendril-build.wasm";
    rustc = tool "rustc" "node" "${commands}/rustc.wasm";
    node = tool "node" "node" "${nodejs}/build/edge";
    # Chronolog's own build, which comes with its proofs
    zk = tool "zk" "command" "${../wasm-os-tools/artifacts/zk.wasm}";
  } // lib.genAttrs [ "wasm-tools" "rg" "fd" ] (name: tool name "command" "${commands}/${name}.wasm")
    // lib.mapAttrs (name: attr: tool name "command" "${outputOf attr}/bin/${name}") { nano = "nano"; sqlite3 = "sqlite"; jq = "jq"; };

  files = pkgs.runCommand "chronolog-os-image-files" {
    nativeBuildInputs = [ pkgs.nodejs_24 pkgs.nix ];
    parts = builtins.toJSON ({
      packages = map ({ attr, output }: { output = "${output}"; prepared = "${packages.${attr}}"; }) converted;
      python = {
        image = "${autoport.python.image.dynamic}";
        wheelhouse = "${autoport.python.wheelhouse}";
        build = "${tool "python3" "python" "${python.interpreter}/python3.wasm"}";
        modules = lib.mapAttrsToList (name: made: { prepared = "${made}"; } // lib.optionalAttrs (name != "interpreter") { wheel = "${autoport.python.wheel.${name}}"; }) python.modules;
      };
      clang = "${autoport.clang.tree}";
      rust = "${autoport.rust.tree}";
      node = "${nodejs}";
      jobs = lib.mapAttrs (_: made: "${made}") jobs;
      tools = lib.mapAttrs (_: made: "${made}") tools;
      bun = "${bun.program}";
    });
    passAsFile = [ "parts" ];
    CHRONOLOG_WHEEL_CACHE = libraries;
  } ''
    ${lib.concatMapStrings ({ output, ... }: "nix-hash --type sha256 --sri ${output} >> hashes\n") converted}
    HOME=$TMPDIR ${node} ${joining}/packages/image/join.ts "$partsPath" hashes "$out"
    # The roots of the programs and libraries that a device can't make itself, those over 1,000,000 bytes
    # (Chronolog's WASM_NATIVE_MAX_MODULE_BYTES), from the very files of the image, and from the OS's own commands,
    # which its packages carry: its shell is one, and every plain command runs it. No proof is about a prepared form
    find -L "$out/artifacts" "$out/jobs" ${commands} \
      \( -path "$out/artifacts/tool-builds" -o -path "$out/artifacts/python-builds" -o -path "$out/artifacts/python-job-builds" \) -prune -o \
      -type f -size +1000000c ! -name '*.continuation.wasm' -print | LC_ALL=C sort | while IFS= read -r file; do
      [ "$(head -c 4 "$file" | od -An -tx1 | tr -d ' \n')" = 0061736d ] || continue
      ${moduleRoots.command}/bin/module-roots folded "$file" || echo "no root: $file" >&2
    done | LC_ALL=C sort -u > "$out/module-roots.txt"
  '';
  archive = pkgs.runCommand "chronolog-os-image" {
    nativeBuildInputs = [ pkgs.nodejs_24 pkgs.gnutar pkgs.zstd ];
    passthru.tested = pkgs.linkFarm "chronolog-os-image-tested" tested;
  } ''
    ${node} ${joining}/packages/image/archive.ts ${files} "$out"
  '';
  tested = lib.listToAttrs (map ({ attr, ... }: lib.nameValuePair attr (pkgs.runCommand "tested-${attr}" { nativeBuildInputs = [ pkgs.nodejs_24 ]; } ''
    HOME=$TMPDIR ${node} ${testing}/packages/image/test.ts ${attr} ${lib.concatMapStringsSep " " (entry: "${entry.output}") converted} > "$out"
  '')) converted);
}
