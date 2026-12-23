/* SPDX-License-Identifier: MIT */
/* wasi-libc exports a two-argument opendirat(); gnulib declares its own four-argument helper of
 * the same name. Hide the libc one, which nothing outside wasi-libc calls. */
#define opendirat __chronolog_wasilibc_opendirat
#include_next <dirent.h>
#undef opendirat
