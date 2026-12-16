/* SPDX-License-Identifier: MIT */
#include_next <sys/stat.h>
#ifndef CHRONOLOG_POSIX_STAT_H
#define CHRONOLOG_POSIX_STAT_H
/* wasi-libc groups stat with unrelated POSIX symbols in one archive member.
 * Bind the declarations to our implementations without replacing that member. */
#ifdef __cplusplus
extern "C" {
#endif
int stat(const char *, struct stat *) __asm__("chronolog_stat");
int lstat(const char *, struct stat *) __asm__("chronolog_lstat");
int fstatat(int, const char *, struct stat *, int) __asm__("chronolog_fstatat");
int fstat(int, struct stat *) __asm__("chronolog_fstat");
#ifdef __cplusplus
}
#endif
#endif
