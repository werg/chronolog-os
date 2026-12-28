/* SPDX-License-Identifier: MIT */
/* What every open of wasi-libc comes down to (open, fopen, opendir, scandir), in place of its own.
 *
 * Paths go through descriptor 3, the root. A program may have closed it or have a file there, as
 * after `exec 3>log` or in a child that Python starts, and the runtime still finds every path.
 * wasi-libc asks the descriptor for its rights first, so nothing opened any more. Rights come from
 * a directory; without one the runtime decides alone.
 *
 * It has two names: a link with wasi-libc ahead of this library names it with --wrap
 * (packages/nix-autoport/default.nix), other links find the plain one here first. A program for WASI alone
 * has it without the rest of this library (WASI_ALONE). */
#include <errno.h>
#include <string.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <wasi/api.h>
#ifndef WASI_ALONE
#include <sys/resource.h>
#include "internal.h"
__attribute__((weak)) rlim_t __chronolog_rlimit_cur(int resource);

/* wasi-libc's declaration has 16 bits for the flags, and close-on-exec is above them. */
int32_t __chronolog_path_open(int32_t, int32_t, const char *, size_t, int32_t, int64_t, int64_t, int32_t, __wasi_fd_t *)
  __attribute__((import_module("wasi_snapshot_preview1"), import_name("path_open")));
#endif

/* Linked in with what reads /proc/self/fd (fdpath.c). */
__attribute__((weak)) void __chronolog_opened(int fd, int at, const char *path);

#define WRITES (__WASI_RIGHTS_FD_DATASYNC | __WASI_RIGHTS_FD_WRITE | __WASI_RIGHTS_FD_ALLOCATE | __WASI_RIGHTS_FD_FILESTAT_SET_SIZE)
#define READS (__WASI_RIGHTS_FD_READ | __WASI_RIGHTS_FD_READDIR)

int __wasilibc_nocwd_openat_nomode(int fd, const char *path, int flags) {
#ifndef WASI_ALONE
  if (flags & O_PATH) {
    int32_t held;
    int refused = __chronolog_ext_path_hold(fd, (flags & O_NOFOLLOW ? 0 : 1) | (flags & O_DIRECTORY ? 2 : 0) | (flags & O_CLOEXEC ? CHRONOLOG_CLOEXEC : 0), path, strlen(path), &held);
    if (refused) { errno = refused; return -1; }
    if (__chronolog_opened) __chronolog_opened(held, fd, path);
    return held;
  }
#endif
  /* open(path, 0) reads: O_RDONLY is 0 elsewhere, and a bit of its own in wasi-libc */
  if (!(flags & O_ACCMODE)) flags |= O_RDONLY;
  __wasi_rights_t rights = ~(__wasi_rights_t)(WRITES | READS), given = ~(__wasi_rights_t)0;
  int mode = flags & O_ACCMODE;
  if (mode == O_RDONLY || mode == O_RDWR) rights |= READS;
  if (mode == O_WRONLY || mode == O_RDWR) rights |= WRITES;
  __wasi_fdstat_t st;
  if (!__wasi_fd_fdstat_get(fd, &st) && st.fs_filetype == __WASI_FILETYPE_DIRECTORY) given = st.fs_rights_inheriting;
  __wasi_fd_t made;
  int follow = flags & O_NOFOLLOW ? 0 : __WASI_LOOKUPFLAGS_SYMLINK_FOLLOW;
#ifdef WASI_ALONE
  __wasi_errno_t error = __wasi_path_open(fd, follow, path, (flags >> 12) & 0xfff, rights & given, given, flags & 0xfff, &made);
#else
  int error = __chronolog_path_open(fd, follow, path, strlen(path), (flags >> 12) & 0xfff, rights & given, given,
    (flags & 0xfff) | (flags & O_CLOEXEC ? CHRONOLOG_CLOEXEC : 0), &made);
#endif
  if (error) { errno = error; return -1; }
#ifndef WASI_ALONE
  if (__chronolog_rlimit_cur) {
    rlim_t lim = __chronolog_rlimit_cur(RLIMIT_NOFILE);
    if ((rlim_t)made >= lim) {
      close((int)made);
      errno = EMFILE;
      return -1;
    }
  }
  /* A FIFO is open once somebody has its other side. Anything else says at once that it is none. */
  if (!(flags & (O_NONBLOCK | O_DIRECTORY | O_EXCL))) {
    CHRONOLOG_CANCELLATION_POINT();
    int saved = errno, rc;
    while ((rc = __chronolog_ext_fifo_opened((int)made)) == EAGAIN) {
      CHRONOLOG_CANCELLATION_POINT();
      if (__chronolog_signals_dispatch()) { close((int)made); errno = EINTR; return -1; }
    }
    errno = saved;
  }
  /* The leader of a session without a terminal gets this one; for anyone else it is only open */
  if (!(flags & O_NOCTTY) && !strncmp(path + (*path == '/'), "dev/pts/", 8)) __chronolog_ext_tty_control((int)made, 1);
#endif
  if (__chronolog_opened) __chronolog_opened((int)made, fd, path);
  return (int)made;
}
int __wrap___wasilibc_nocwd_openat_nomode(int fd, const char *path, int flags) __attribute__((alias("__wasilibc_nocwd_openat_nomode")));
