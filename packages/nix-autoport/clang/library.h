/* SPDX-License-Identifier: MIT */
/* What a linked library (-shared) needs besides wasm-ld: library.c */
#ifndef CHRONOLOG_LIBRARY_H
#define CHRONOLOG_LIBRARY_H

enum { LIBRARY_DONE = 0, LIBRARY_FAILED = 1, LIBRARY_NEEDS_TLS = 3 };

/* To wasm-ld for every library that library_finish finishes, with libchronolog-library.a (library.nix) */
#define LIBRARY_LINK "--extra-features=extended-const", "--export-if-defined=__tls_base"
/* And, when it answered LIBRARY_NEEDS_TLS, for the second link */
#define LIBRARY_LINK_TLS "--export=__chronolog_tls_base", "--export=__chronolog_tls_image"

/* Finishes the library in the file `path`. Says on stderr why it failed. */
int library_finish(const char *path);

/* A library also keeps the one object that all it was linked from makes, for programs that are linked with it: no
 * program takes its libraries when it starts. `library_keep` puts the file `object` into the library, and
 * `library_objects` writes what a library has to `object`: 1, or 0 when it has none. */
int library_keep(const char *path, const char *object);
int library_objects(const char *path, const char *object);

/* Whether the program in the file `path` takes dlopen or dlsym from the system */
int library_loads(const char *path);

#endif
