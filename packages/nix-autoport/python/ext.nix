# SPDX-License-Identifier: MIT
# The `python-extension` conversion class: a nixpkgs `python313Packages.<attr>` built by its own
# PEP 517 backend for wasm32-wasip1 against our CPython, with no recipe of its own. The package's
# source, patches and postPatch come from nixpkgs; the build sees the WASI sysconfigdata (extension
# suffix, headers) and pyext-cc as its compiler. A meson-python build also gets a cross file.
# `choices` (python-overrides.nix) holds the remaining per-package build options, each with a reason.
{ native, cpython, tools, buildPython }:
{ attr, pkg ? native.python313Packages.${attr}, deps ? [ ], choices ? { } }:
let
  lib = native.lib;
  sdk = tools.sdk;
  tc = tools.toolchain;
  crossFile = native.writeText "wasm32-wasi-cross.ini" ''
    [binaries]
    c = '${tc}/bin/pyext-cc'
    cpp = '${tc}/bin/pyext-c++'
    ar = '${sdk}/bin/llvm-ar'
    ranlib = '${sdk}/bin/llvm-ranlib'
    nm = '${sdk}/bin/llvm-nm'
    strip = '${tc}/bin/noop-strip'
    python = '${buildPython}/bin/python3'
    cython = '${buildPython}/bin/cython'
    pkg-config = '${native.pkg-config}/bin/pkg-config'

    [host_machine]
    system = 'wasi'
    cpu_family = 'wasm32'
    cpu = 'wasm32'
    endian = 'little'

    [properties]
    needs_exe_wrapper = true
    longdouble_format = 'IEEE_QUAD_LE'
    ${lib.concatStringsSep "\n" (lib.mapAttrsToList (k: v: "${k} = '${v}'") (choices.mesonProperties or { }))}
  '';
  mesonArgs = [ "--cross-file=${crossFile}" "-Db_asneeded=false" "-Db_lundef=false" "-Db_pie=false" ]
    ++ (choices.mesonArgs or [ ]);
  setting = k: v: "-C${k}=${v}";
  # Build backends that read the cross file; others (setuptools) take the compiler from the environment.
  mesonSettings = map (setting "setup-args") mesonArgs ++ [ (setting "build-dir" "build") ];
  pkgConfigPath = lib.concatMapStringsSep ":" (d: "${d}/lib/pkgconfig") ([ cpython ] ++ (choices.cLibs or [ ]));
in native.stdenv.mkDerivation {
  pname = "chronolog-pyext-${pkg.pname}";
  inherit (pkg) version src;
  patches = (pkg.patches or [ ]) ++ (choices.patches or [ ]);
  postPatch = (if choices ? postPatch then choices.postPatch else pkg.postPatch or "") + (choices.extraPostPatch or "");
  nativeBuildInputs = [ buildPython native.nodejs_24 native.ninja native.pkg-config ];
  dontConfigure = true;
  dontFixup = true;
  passthru = { inherit pkg attr deps; pyext = true; };
  buildPhase = ''
    runHook preBuild
    export HOME=$TMPDIR
    ${tools.env}
    export LDSHARED="$CC -shared" LDCXXSHARED="$CXX -shared"
    export _PYTHON_HOST_PLATFORM=${cpython.hostPlatform}
    export _PYTHON_SYSCONFIGDATA_NAME=${cpython.sysconfigdataName}
    export PYTHONPATH=${cpython}/lib/cross${lib.concatMapStrings (d: ":${d}/site") deps}
    export PKG_CONFIG_LIBDIR=${pkgConfigPath} PKG_CONFIG_PATH=
    ${lib.concatStrings (lib.mapAttrsToList (k: v: "export ${k}=${lib.escapeShellArg v}\n") (choices.env or { }))}
    settings=()
    if grep -q 'mesonpy' pyproject.toml 2>/dev/null; then
      settings=(${lib.escapeShellArgs mesonSettings} "-Ccompile-args=-j''${NIX_BUILD_CORES:-1}")
    fi
    python3 -m build --wheel --no-isolation --skip-dependency-check --outdir dist "''${settings[@]}" \
      ${lib.escapeShellArgs (choices.configSettings or [ ])} || {
        [ -f build/meson-logs/meson-log.txt ] && tail -n 120 build/meson-logs/meson-log.txt
        exit 1
      }
    runHook postBuild
  '';
  installPhase = ''
    runHook preInstall
    node ${tools.scripts}/collect.mjs --wheel dist/*.whl --out $out --work $TMPDIR \
      --attr ${lib.escapeShellArg attr} --pname ${lib.escapeShellArg pkg.pname} --version ${lib.escapeShellArg pkg.version}
    runHook postInstall
  '';
}
