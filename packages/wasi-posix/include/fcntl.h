/* SPDX-License-Identifier: MIT */
/* chronolog-posix: F_DUPFD and close-on-exec bits honored by posix_spawn. */
#include_next <fcntl.h>
#ifndef CHRONOLOG_POSIX_FCNTL_H
#define CHRONOLOG_POSIX_FCNTL_H
#ifndef F_DUPFD
#define F_DUPFD 0
#endif
#ifndef F_DUPFD_CLOEXEC
#define F_DUPFD_CLOEXEC 1030
#endif
/* wasi-libc defines O_CLOEXEC as 0 (WASI has no exec). Here it is a bit of its own, which open,
 * pipe2 and dup3 honor. */
#undef O_CLOEXEC
#define O_CLOEXEC 0x40000000
/* Record locks (wasi-libc defines struct flock): see locks.c. */
#ifndef F_GETLK
#define F_GETLK 5
#define F_SETLK 6
#define F_SETLKW 7
#define F_RDLCK 0
#define F_WRLCK 1
#define F_UNLCK 2
#endif
/* A bit that wasi-libc has no use for. Without it, opening a pseudo-terminal makes it that of a session without one. */
#undef O_NOCTTY
#define O_NOCTTY 0x20000000
/* A descriptor of what is at a path, which isn't opened. */
#undef O_PATH
#define O_PATH 0x00400000
/* wasi-libc's drop the mode of a file they create (open.c). */
#ifdef __cplusplus
extern "C" {
#endif
int open(const char *, int, ...) __asm__("__cposix_open");
int openat(int, const char *, int, ...) __asm__("__cposix_openat");
int creat(const char *, mode_t) __asm__("__cposix_creat");
#ifdef __cplusplus
}
#endif
#endif
