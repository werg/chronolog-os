/* SPDX-License-Identifier: MIT */
/* chmod over wasi_ext.path_chmod and fd_chmod. A file of its own, so that only a program which
 * changes modes imports them (open.c). */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <wasi/libc-find-relpath.h>
#include "internal.h"

#ifdef BASIC
#define __chronolog_ext_path_chmod(fd, path, len, mode) ((void)(len), ENOSYS)
#define __chronolog_ext_fd_chmod(fd, mode) ENOSYS
#endif

#define W __attribute__((weak))

static int fail(int error) { errno = error; return -1; }

/* A runtime without modes (CONTRACT.md) answers ENOSYS; asking it for the mode a file already has
 * still succeeds. Set-user-ID and sticky bits mean nothing with one account and are refused. */
static int settled(int rc, const struct stat *st, mode_t mode) {
  if (!rc || (rc == ENOSYS && (st->st_mode & 07777) == (mode & 07777))) return 0;
  return fail(rc);
}
W int fchmodat(int fd, const char *path, mode_t mode, int flags) {
  struct stat st;
  mode &= 07777; /* callers pass st_mode whole */
  char buf[PATH_MAX], *relative = buf;
  const char *prefix;
  if (fstatat(fd, path, &st, flags & AT_SYMLINK_NOFOLLOW)) return -1;
  if (S_ISLNK(st.st_mode)) return fail(ENOTSUP);
  if (mode & 07000) return settled(ENOSYS, &st, mode);
  if (fd == AT_FDCWD || *path == '/') {
    if ((fd = __wasilibc_find_relpath(path, &prefix, &relative, sizeof buf)) < 0) return -1;
    path = relative;
  }
  return settled(__chronolog_ext_path_chmod(fd, path, strlen(path), mode), &st, mode);
}
W int chmod(const char *path, mode_t mode) { return fchmodat(AT_FDCWD, path, mode, 0); }
W int lchmod(const char *path, mode_t mode) { return fchmodat(AT_FDCWD, path, mode, AT_SYMLINK_NOFOLLOW); }
W int fchmod(int fd, mode_t mode) {
  struct stat st;
  mode &= 07777;
  if (fstat(fd, &st)) return -1;
  return settled(mode & 07000 ? ENOSYS : __chronolog_ext_fd_chmod(fd, mode), &st, mode);
}

/* What open and mkdir call for what they made (open.c), present in a program that changes modes. */
#ifndef BASIC
void __chronolog_created_mode(int fd, mode_t mode) { __chronolog_ext_fd_chmod(fd, mode); }
void __chronolog_made_directory(int fd, const char *path, mode_t mode) { fchmodat(fd, path, mode, 0); }
#endif
