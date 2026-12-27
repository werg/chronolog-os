# SPDX-License-Identifier: MIT
# `_sqlite3` as a side module for the dynamic interpreter: CPython's Modules/_sqlite with the SQLite
# amalgamation linked in, loaded by `import sqlite3` and by nothing before it. The interpreter itself
# is not rebuilt for it. `mkImage` puts it in lib/python3.13/lib-dynload.
#
# `headers` are the interpreter's include/python3.13: cpython.nix's by default. The same headers from
# an image already built give the same module bytes (their path is mapped out).
{ native, tools, cpython, python ? native.python313, headers ? "${cpython}/include/python3.13" }:
let
  # The release scripts/build-sqlite-wasi.ts builds the `sqlite3` command from.
  amalgamation = native.fetchurl {
    url = "https://www.sqlite.org/2026/sqlite-amalgamation-3550000.zip";
    hash = "sha256-w0CGJhWUIOMJb/eIJWSHh+uS4+ElDsuuHqCWz+sf14I=";
  };
in native.stdenv.mkDerivation {
  pname = "chronolog-sqlite3-wasi";
  version = "${python.version}-3.55.0";
  srcs = [ python.src amalgamation ];
  sourceRoot = ".";
  nativeBuildInputs = [ native.unzip ];
  dontConfigure = true;
  dontFixup = true;
  buildPhase = ''
    runHook preBuild
    py=$(echo Python-*)
    sqlite=$(dirname $(find . -maxdepth 2 -name sqlite3.c | head -n 1))
    patch -d $sqlite -p1 < ${../patches/sqlite-fts5-locale.patch}
    # SQLite itself is compiled without libchronolog-posix's headers, which rename open and openat
    # to names a side module may not import; it needs of them only that errno is the interpreter's, and the numbers of
    # fcntl's locks. By default it locks nothing but by a directory beside the database on WASI, and then a file has
    # one connection at a time. CPython's part needs the headers.
    install -Dm444 ${tools.posix}/include/errno.h errno/errno.h
    ${tools.sdk}/bin/clang ${tools.sdk.threads.flags} -isystem errno -c -fPIC -Os -g0 -fwasm-exceptions -mllvm -wasm-use-legacy-eh=false \
      -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_GETPID -D_WASI_EMULATED_MMAN \
      -ffile-prefix-map=$PWD=/src -DSQLITE_THREADSAFE=1 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_OMIT_WAL \
      -DSQLITE_DEFAULT_UNIX_VFS='"unix"' -DF_GETLK=5 -DF_SETLK=6 -DF_SETLKW=7 -DF_RDLCK=0 -DF_WRLCK=1 -DF_UNLCK=2 \
      -DSQLITE_ENABLE_FTS4 -DSQLITE_ENABLE_FTS5 -DSQLITE_ENABLE_RTREE -DSQLITE_ENABLE_MATH_FUNCTIONS \
      $sqlite/sqlite3.c -o sqlite3.o
    for source in $py/Modules/_sqlite/*.c; do
      ${tools.sideToolchain}/bin/pyext-cc -c -Os -g0 -ffile-prefix-map=${headers}=/python -ffile-prefix-map=$PWD=/src \
        -I${headers} -I${headers}/internal -I$sqlite -DPy_BUILD_CORE_MODULE $source -o $(basename $source .c).o
    done
    ${tools.sideToolchain}/bin/pyext-cc -shared *.o -o _sqlite3${cpython.extSuffix}
    runHook postBuild
  '';
  installPhase = ''
    install -Dm444 _sqlite3${cpython.extSuffix} $out/lib/python3.13/lib-dynload/_sqlite3${cpython.extSuffix}
  '';
}
