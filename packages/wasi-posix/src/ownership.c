/* SPDX-License-Identifier: MIT */
/* Ownership and special files. Everything belongs to the one account (users.c), so giving a file to that
 * account succeeds and giving it to another fails with EPERM, as for an unprivileged user. */
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#include "internal.h"

#define W __attribute__((weak))

static int fail(int error) { errno = error; return -1; }
static int own(unsigned id, unsigned mine) { return id == mine || id == (unsigned)-1; }

W int fchownat(int fd, const char *path, uid_t u, gid_t g, int flags) {
  struct stat st;
  if (fstatat(fd, path, &st, flags & AT_SYMLINK_NOFOLLOW)) return -1;
  return own(u, __chronolog_uid()) && own(g, CHRONOLOG_GID) ? 0 : fail(EPERM);
}
W int chown(const char *path, uid_t u, gid_t g) { return fchownat(AT_FDCWD, path, u, g, 0); }
W int lchown(const char *path, uid_t u, gid_t g) { return fchownat(AT_FDCWD, path, u, g, AT_SYMLINK_NOFOLLOW); }
W int fchown(int fd, uid_t u, gid_t g) {
  struct stat st;
  if (fstat(fd, &st)) return -1;
  return own(u, __chronolog_uid()) && own(g, CHRONOLOG_GID) ? 0 : fail(EPERM);
}

W int mkfifoat(int fd, const char *path, mode_t mode) { (void)fd; (void)path; (void)mode; return fail(ENOSYS); }
W int mkfifo(const char *path, mode_t mode) { return mkfifoat(AT_FDCWD, path, mode); }
W int mknodat(int fd, const char *path, mode_t mode, dev_t dev) {
  (void)dev;
  if ((mode & S_IFMT) && !S_ISREG(mode)) return fail(ENOSYS);
  int made = openat(fd, path, O_CREAT | O_EXCL | O_WRONLY, mode & 0777);
  return made < 0 ? -1 : close(made);
}
W int mknod(const char *path, mode_t mode, dev_t dev) { return mknodat(AT_FDCWD, path, mode, dev); }
