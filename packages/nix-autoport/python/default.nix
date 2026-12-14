# SPDX-License-Identifier: MIT
# The scientific Python stack for Chronolog OS: one CPython for wasm32-wasip1, with C, C++ and
# Cython extension modules linked in statically (the runtime has no dlopen).
#
#   python.cpython          CPython 3.13 from nixpkgs' source, no extension modules (cpython.nix)
#   python.ext.<attr>       `python-extension`: python313Packages.<attr> built by its own backend into
#                           extension objects and a pure-Python tree (ext.nix, collect.mjs)
#   python.image.<name>     `python-image`: the interpreter linked with a set of extensions, and its
#                           lib tree (image.mjs)
#   python.mkImage          { name, exts, entry ? null, ldflags ? [], optimize ? false } -> image;
#                           `entry` replaces python.o (main), e.g. with a reactor entry object
#   python.recipe           what an output's identity covers
{ native }:
let
  lib = native.lib;
  sdk = import ./wasi-sdk.nix { pkgs = native; };
  tools = import ./toolchain.nix { inherit native sdk; };
  cpython = import ./cpython.nix { inherit native sdk; inherit (tools) zlib posix; };
  # The build-platform interpreter that runs PEP 517 backends; the same 3.13 as the target, so
  # Cython and bytecode match it.
  buildPython = native.python313.withPackages (ps: with ps; [
    build meson-python cython setuptools setuptools-scm wheel packaging pyproject-metadata
  ]);
  mkExt = import ./ext.nix { inherit native cpython tools buildPython; };
  choices = import ./python-overrides.nix { inherit native; ext = exts; };
  extFor = attr: deps: mkExt { inherit attr deps; choices = choices.${attr} or { }; };
  exts = {
    numpy = extFor "numpy" [ ];
  };

  recipeFiles = lib.filesystem.listFilesRecursive ./.;
  recipeSha256 = builtins.hashString "sha256" (lib.concatMapStrings (f:
    "${lib.removePrefix (toString ./.) (toString f)}:${builtins.hashFile "sha256" f}\n") recipeFiles);

  mkImage = { name, exts, entry ? null, ldflags ? [ ], optimize ? false }:
    native.runCommand "chronolog-python-image-${name}" {
      nativeBuildInputs = [ buildPython native.nodejs_24 ] ++ lib.optional optimize native.binaryen;
      passthru = { inherit exts cpython; };
    } ''
      node ${tools.scripts}/image.mjs --cpython ${cpython} --sdk ${sdk} --out $out --work $TMPDIR/image \
        --name ${lib.escapeShellArg name} ${lib.concatMapStringsSep " " (e: "--ext ${e}") exts} \
        ${lib.optionalString (entry != null) "--entry ${entry}"} \
        ${lib.concatMapStringsSep " " (f: "--ldflag ${lib.escapeShellArg f}") ldflags} \
        ${lib.optionalString optimize "--optimize"}
    '';
in {
  inherit sdk cpython buildPython mkImage;
  inherit (tools) toolchain zlib posix;
  ext = exts;
  image = {
    base = mkImage { name = "base"; exts = [ ]; };
    numpy = mkImage { name = "numpy"; exts = [ exts.numpy ]; };
  };
  recipe = { format = "chronolog-python-recipe/v1"; inherit recipeSha256; sdk = sdk.version; python = cpython.version; };
}
