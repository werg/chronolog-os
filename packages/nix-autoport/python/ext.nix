# SPDX-License-Identifier: MIT
# The `python-extension` conversion class: a nixpkgs `python313Packages.<attr>` built by its own
# PEP 517 backend for wasm32-wasip1 against our CPython, with no recipe of its own. The package's
# source, patches and postPatch come from nixpkgs; the build sees the WASI sysconfigdata (extension
# suffix, headers) and pyext-cc as its compiler. A meson-python build also gets a cross file.
# `choices` (python-overrides.nix) holds the remaining per-package build options, each with a reason.
#
# `wheel = true` builds the shipped form: a wheel tagged for our CPython whose extension modules are
# side modules (pyext-cc in side mode), audited by wheel.mjs ($out/<file>.whl, $out/wheel.json).
# `wheel = false` builds extension objects for a static interpreter image (collect.mjs).
# A wheel's `deps` are wheels too: they are unpacked into $DEPS_SITE for their headers and
# pkg-config files, which the cross file's properties and `pkgConfigDirs` may name (@DEPS_SITE@,
# $DEPS_SITE). They are not on PYTHONPATH: build-time imports and cimports get the build Python's
# own copy (numpy), since the wheel's extension modules do not load on the build machine.
{ native, cpython, tools, buildPython }:
{ attr, pkg ? native.python313Packages.${attr}, deps ? [ ], choices ? { }, wheel ? false }:
let
  lib = native.lib;
  sdk = tools.sdk;
  tc = if wheel then tools.sideToolchain else tools.toolchain;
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
  # The cross file goes in at build time ($PWD/cross.ini, with @DEPS_SITE@ filled in).
  # werror off: a project's warnings-as-errors is tuned for its own CI compilers (contourpy's -Werror
  # fails on pybind11 headers under clang 23).
  mesonArgs = [ "-Db_asneeded=false" "-Db_lundef=false" "-Db_pie=false" "-Dwerror=false" ] ++ (choices.mesonArgs or [ ]);
  setting = k: v: "-C${k}=${v}";
  # Build backends that read the cross file; others (setuptools) take the compiler from the environment.
  mesonSettings = map (setting "setup-args") mesonArgs ++ [ (setting "build-dir" "build") ];
  pkgConfigPath = lib.concatStringsSep ":" (map (d: "${d}/lib/pkgconfig") ([ cpython ] ++ (choices.cLibs or [ ]))
    ++ (choices.pkgConfigDirs or [ ]));
in native.stdenv.mkDerivation {
  pname = "chronolog-${if wheel then "wheel" else "pyext"}-${pkg.pname}";
  inherit (pkg) version src;
  patches = (pkg.patches or [ ]) ++ (choices.patches or [ ]);
  postPatch = (if choices ? postPatch then choices.postPatch else pkg.postPatch or "") + (choices.extraPostPatch or "");
  nativeBuildInputs = [ buildPython native.nodejs_24 native.ninja native.pkg-config ];
  dontConfigure = true;
  dontFixup = true;
  passthru = { inherit pkg attr deps wheel; pyext = !wheel; };
  buildPhase = ''
    runHook preBuild
    export HOME=$TMPDIR
    ${tools.envFor tc}
    export LDSHARED="$CC -shared" LDCXXSHARED="$CXX -shared"
    export _PYTHON_HOST_PLATFORM=${cpython.hostPlatform}
    export _PYTHON_SYSCONFIGDATA_NAME=${cpython.sysconfigdataName}
    export DEPS_SITE=$TMPDIR/deps-site
    mkdir -p $DEPS_SITE
    ${lib.concatMapStrings (d: lib.optionalString (d.passthru.wheel or false) ''
      for w in ${d}/*.whl; do python3 -I -m zipfile -e "$w" $DEPS_SITE; done
    '') deps}
    export PYTHONPATH=${cpython}/lib/cross${lib.concatMapStrings (d: lib.optionalString (!(d.passthru.wheel or false)) ":${d}/site") deps}
    sed "s|@DEPS_SITE@|$DEPS_SITE|g" ${crossFile} > $PWD/cross.ini
    export PKG_CONFIG_LIBDIR=${pkgConfigPath} PKG_CONFIG_PATH=
    ${lib.concatStrings (lib.mapAttrsToList (k: v: "export ${k}=${lib.escapeShellArg v}\n") (choices.env or { }))}
    settings=()
    if grep -q 'mesonpy' pyproject.toml 2>/dev/null; then
      settings=(${lib.escapeShellArgs mesonSettings} "-Csetup-args=--cross-file=$PWD/cross.ini"
        "-Ccompile-args=-j''${NIX_BUILD_CORES:-1}")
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
  '' + (if wheel then ''
    node ${tools.scripts}/wheel.mjs audit --wheel dist/*.whl --out $out --work $TMPDIR --tag ${cpython.wheelTag}
  '' else ''
    node ${tools.scripts}/collect.mjs --wheel dist/*.whl --out $out --work $TMPDIR \
      --attr ${lib.escapeShellArg attr} --pname ${lib.escapeShellArg pkg.pname} --version ${lib.escapeShellArg pkg.version}
  '') + ''
    runHook postInstall
  '';
}
