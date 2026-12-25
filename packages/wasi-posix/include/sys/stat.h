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
/* wasi-libc's fail for every mode; ours set it (modes.c). */
int chmod(const char *, mode_t) __asm__("chronolog_chmod");
int fchmod(int, mode_t) __asm__("chronolog_fchmod");
int fchmodat(int, const char *, mode_t, int) __asm__("chronolog_fchmodat");
int mkdir(const char *, mode_t) __asm__("chronolog_mkdir");
int mkdirat(int, const char *, mode_t) __asm__("chronolog_mkdirat");
int lchmod(const char *, mode_t);
mode_t umask(mode_t);
int mkfifo(const char *, mode_t);
int mkfifoat(int, const char *, mode_t);
int mknod(const char *, mode_t, dev_t);
int mknodat(int, const char *, mode_t, dev_t);
#ifdef __cplusplus
}
#endif
#endif
