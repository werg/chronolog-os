# SPDX-License-Identifier: MIT
# The scientific Python stack for Chronolog OS: one CPython for wasm32-wasip1. Packages ship as
# wheels whose extension modules are side modules for the dynamic interpreter's dlopen; the static
# image, with extension modules linked in as built-in modules, stays as a test vehicle.
#
#   python.cpython          CPython 3.13 from nixpkgs' source, no extension modules (cpython.nix)
#   python.libffi           libffi's call API for wasm32-wasip1, for _ctypes (libffi.nix);
#   python.libffiTests      its checks, tests/fixtures/ffi-test
#   python.sqlite3          `_sqlite3` as a side module of the dynamic interpreter (sqlite3.nix),
#                           which image.dynamic holds in lib-dynload
#   python.ext.<attr>       `python-extension`: python313Packages.<attr> built by its own backend into
#                           extension objects and a pure-Python tree (ext.nix, collect.mjs)
#   python.image.<name>     `python-image`: the interpreter linked with a set of extensions, and its
#                           lib tree (image.mjs)
#   python.wheel.<attr>     the same package as a wheel tagged cp313-cp313-wasi_0_0_0_wasm32 with
#                           side-module extensions and wheel.json (ext.nix wheel = true, wheel.mjs)
#   python.wheelhouse       every wheel pip installs offline on the guest: the platform wheels and
#                           the pure wheels they need (nixpkgs' dist outputs), a flat --find-links
#                           directory with a PEP 503 simple/ index and wheelhouse.json
#                           (wheelhouse.py, which adds each wheel's bytecode); each platform wheel's imports are checked against
#                           what image.dynamic exports (wheel.mjs check)
#   python.image.dynamic    the interpreter side modules load into: exports libpython, libc, the
#                           C++ runtime and libchronolog-posix whole; python3.exports lists them
#   python.openblas         OpenBLAS with LAPACK in C, generic kernels, as a PIC static library;
#   python.wheel.scipy-openblas32  the same as one side module loaded with RTLD_GLOBAL (openblas.nix),
#                           which scipy imports BLAS and LAPACK from
#   python.mkImage          { name, exts, entry ? null, ldflags ? [], optimize ? false, dynamic ? false }
#                           -> image; `entry` replaces python.o (main), e.g. with a reactor entry object
#   python.recipe           what an output's identity covers
{ native }:
let
  lib = native.lib;
  sdk = import ./wasi-sdk.nix { pkgs = native; };
  tools = import ./toolchain.nix { inherit native sdk; };
  libffi = import ./libffi.nix { inherit native sdk; };
  cpython = import ./cpython.nix { inherit native sdk; inherit (tools) zlib bzip2 xz posix; libffi = libffi.library; };
  # The build-platform interpreter that runs PEP 517 backends; the same 3.13 as the target, so
  # Cython and bytecode match it. numpy is the same release as wheel.numpy, for what builds import
  # or cimport at build time (f2py, code generators, .pxd files); headers come from the wheel.
  buildPython = native.python313.withPackages (ps: with ps; [
    build meson-python cython setuptools setuptools-scm wheel packaging pyproject-metadata
    pybind11 cppy versioneer numpy
  ]);
  sqlite3 = import ./sqlite3.nix { inherit native tools cpython; };
  mkExt = import ./ext.nix { inherit native cpython tools buildPython; };
  choices = import ./python-overrides.nix { inherit native tools buildPython; ext = exts; };
  extFor = attr: deps: mkExt { inherit attr deps; choices = choices.${attr} or { }; };
  exts = {
    numpy = extFor "numpy" [ ];
  };
  wheelFor = attr: deps: mkExt { inherit attr deps; choices = choices.${attr} or { }; wheel = true; };
  openblas = import ./openblas.nix { inherit native sdk tools cpython buildPython; };
  wheels = {
    numpy = mkExt { attr = "numpy"; deps = [ wheels.scipy-openblas32 ]; choices = choices.numpy-wheel; wheel = true; };
    pandas = wheelFor "pandas" [ wheels.numpy ];
    contourpy = wheelFor "contourpy" [ wheels.numpy ];
    kiwisolver = wheelFor "kiwisolver" [ ];
    pillow = wheelFor "pillow" [ ];
    matplotlib = wheelFor "matplotlib" [ wheels.numpy ];
    scipy-openblas32 = openblas.wheel;
    scipy = wheelFor "scipy" [ wheels.numpy wheels.scipy-openblas32 ];
  };
  # Pure-Python wheels the platform wheels require, as nixpkgs built them (tag py3-none-any;
  # wheelhouse.py refuses any other). tzdata: WASI has no system time zone database, and zoneinfo
  # (pandas' time zones) falls back to it.
  pureWheels = map (a: native.python313Packages.${a}.dist) [ "python-dateutil" "six" "tzdata"
    # matplotlib's
    "cycler" "fonttools" "packaging" "pyparsing"
    # What pip's build isolation installs to build a setuptools sdist in the OS (chronolog_pip's
    # source builds). It installs them offline, from here: a build's child process cannot wait for
    # the owner's approval of a fetch.
    "setuptools" "wheel" ];

  wheelhouse = native.runCommand "chronolog-python-wheelhouse" {
    nativeBuildInputs = [ buildPython native.nodejs_24 ];
    passthru = { inherit wheels pureWheels; interpreter = images.dynamic; };
  } ''
    node ${tools.scripts}/wheel.mjs check --exports ${images.dynamic}/python3.exports \
      ${lib.concatMapStringsSep " " (w: "${w}/wheel.json") (lib.attrValues wheels)}
    python3 -I ${./wheelhouse.py} --out $out ${lib.concatStringsSep " " (lib.attrValues wheels ++ pureWheels)}
  '';

  recipeFiles = lib.filesystem.listFilesRecursive ./.;
  recipeSha256 = builtins.hashString "sha256" (lib.concatMapStrings (f:
    "${lib.removePrefix (toString ./.) (toString f)}:${builtins.hashFile "sha256" f}\n") recipeFiles);

  images = {
    base = mkImage { name = "base"; exts = [ ]; };
    numpy = mkImage { name = "numpy"; exts = [ exts.numpy ]; };
    dynamic = mkImage { name = "dynamic"; exts = [ ]; dynamic = true; };
  };
  # Where an image comes from, recorded in its python-image.json and the OS's python.json: CPython
  # built from its pinned source with our patches, and the builds it links, by store path.
  provenance = native.writeText "chronolog-python-provenance.json" (builtins.toJSON {
    kind = "cpython-source-build";
    cpython = {
      version = cpython.version;
      source = { urls = cpython.src.urls; hash = cpython.src.outputHash; };
      patches = map baseNameOf cpython.patches;
      build = "${cpython}";
    };
    sdk = { version = sdk.version; build = "${sdk}"; };
    libffi = "${libffi.library}";
    posix = "${tools.posix}";
    zlib = "${tools.zlib}";
    bzip2 = "${tools.bzip2}";
    xz = "${tools.xz}";
  });
  mkImage = { name, exts, entry ? null, ldflags ? [ ], optimize ? false, dynamic ? false }:
    native.runCommand "chronolog-python-image-${name}" {
      nativeBuildInputs = [ buildPython native.nodejs_24 ] ++ lib.optional optimize native.binaryen;
      passthru = { inherit exts cpython; };
    } ''
      node ${tools.scripts}/image.mjs --cpython ${cpython} --sdk ${sdk} --out $out --work $TMPDIR/image \
        --name ${lib.escapeShellArg name} ${lib.concatMapStringsSep " " (e: "--ext ${e}") exts} \
        ${lib.optionalString (entry != null) "--entry ${entry}"} \
        ${lib.concatMapStringsSep " " (f: "--ldflag ${lib.escapeShellArg f}") ldflags} \
        ${lib.optionalString optimize "--optimize"} ${lib.optionalString dynamic "--dynamic"} --provenance ${provenance}
      ${lib.optionalString dynamic "install -Dm444 -t $out/lib/python3.13/lib-dynload ${sqlite3}/lib/python3.13/lib-dynload/*.so"}
    '';
in {
  inherit sdk cpython buildPython mkImage wheelhouse sqlite3;
  inherit (tools) toolchain sideToolchain zlib posix;
  openblas = openblas.library;
  libffi = libffi.library;
  libffiTests = libffi.tests;
  ext = exts;
  wheel = wheels;
  image = images;
  recipe = { format = "chronolog-python-recipe/v1"; inherit recipeSha256; sdk = sdk.version; python = cpython.version; };
}
