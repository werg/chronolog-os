/* SPDX-License-Identifier: MIT */
/* wasi-libc exports a two-argument opendirat(); gnulib declares its own four-argument helper of
 * the same name. Hide the libc one, which nothing outside wasi-libc calls. */
#define opendirat __chronolog_wasilibc_opendirat
#include_next <dirent.h>
#undef opendirat
#ifndef CHRONOLOG_POSIX_DIRENT_H
#define CHRONOLOG_POSIX_DIRENT_H
#ifdef __cplusplus
extern "C" {
#endif
/* An empty name is no directory (ENOENT); wasi-libc's opens the working directory. */
DIR *opendir(const char *) __asm__("__chronolog_opendir");
#ifdef __cplusplus
}
#endif
#endif
