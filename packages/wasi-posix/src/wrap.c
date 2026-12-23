/* SPDX-License-Identifier: MIT */
#include <fcntl.h>
#include <wasi/api.h>

/* The linker sends every exit and every open here (--wrap in packages/nix-autoport/default.nix). */

/* An exit status has 8 bits: exit(-1) is 255. */
_Noreturn void __real___wasi_proc_exit(__wasi_exitcode_t status);
_Noreturn void __wrap___wasi_proc_exit(__wasi_exitcode_t status) { __real___wasi_proc_exit(status & 0xff); }

/* open(path, 0) reads: O_RDONLY is 0 elsewhere, and a bit of its own in wasi-libc, which refuses 0. */
int __real___wasilibc_nocwd_openat_nomode(int fd, const char *path, int flags);
int __wrap___wasilibc_nocwd_openat_nomode(int fd, const char *path, int flags) {
  return __real___wasilibc_nocwd_openat_nomode(fd, path, flags & O_ACCMODE ? flags : flags | O_RDONLY);
}
