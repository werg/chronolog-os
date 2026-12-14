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
/* wasi-libc defines O_CLOEXEC as 0 (WASI has no exec). Here it is a bit of its own, which pipe2 and
 * dup3 honor. open and openat ignore it (wasi-libc keeps only the bits it knows); a caller that
 * needs the mark sets it with fcntl(F_SETFD, FD_CLOEXEC), as CPython does when O_CLOEXEC on open
 * does not take. */
#undef O_CLOEXEC
#define O_CLOEXEC 0x40000000
#endif
