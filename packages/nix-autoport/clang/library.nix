# SPDX-License-Identifier: MIT
# What the link of a library needs besides the linker, for `cc` in the OS and for the builds of Python's extension modules:
#   bin/library                    library.c, the last step, as a program of the building machine
#   lib/libchronolog-library.a     what a library may have of its own for its threads: library-tls.c, library-unwind.c
{ native, sdk }:
native.runCommand "chronolog-library" { nativeBuildInputs = [ native.stdenv.cc ]; } ''
  mkdir -p $out/bin $out/lib
  cp ${./library.c} library.c; cp ${./library.h} library.h
  cc -std=c11 -O2 -Wall -Wextra -Werror -DLIBRARY_MAIN library.c -o $out/bin/library
  flags="${sdk.threads.flags} -fPIC -Os -g0 -Wall -Wextra -Werror"
  ${sdk}/bin/clang $flags -c ${./library-tls.c} -o library-tls.o
  ${sdk}/bin/clang $flags -mexception-handling -isystem ${sdk}/share/wasi-sysroot/include/wasm32-wasip1-threads/eh -c ${./library-unwind.c} -o library-unwind.o
  ${sdk}/bin/llvm-ar rcs $out/lib/libchronolog-library.a library-tls.o library-unwind.o
''
