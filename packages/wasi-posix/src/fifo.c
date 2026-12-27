/* SPDX-License-Identifier: MIT */
/* FIFOs: the runtime has them, `open` waits for the other side (openat.c). */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <wasi/libc-find-relpath.h>
#include "internal.h"

#define W __attribute__((weak))

int __chronolog_umask(void);
static int fail(int error) { errno = error; return -1; }

W int mkfifoat(int fd, const char *path, mode_t mode) {
  char buf[PATH_MAX], *relative = buf;
  const char *prefix;
  if (!*path) return fail(ENOENT);
  if (fd == AT_FDCWD || *path == '/') {
    if ((fd = __wasilibc_find_relpath(path, &prefix, &relative, sizeof buf)) < 0) return -1;
    path = relative;
  }
  int rc = __chronolog_ext_path_mkfifo(fd, path, strlen(path), mode & 0777 & ~(mode_t)__chronolog_umask());
  return rc ? fail(rc) : 0;
}
W int mkfifo(const char *path, mode_t mode) { return mkfifoat(AT_FDCWD, path, mode); }

/* The other kinds are devices, which take an administrator, and sockets, which bind makes. */
W int mknodat(int fd, const char *path, mode_t mode, dev_t dev) {
  (void)dev;
  if (S_ISFIFO(mode)) return mkfifoat(fd, path, mode);
  if ((mode & S_IFMT) && !S_ISREG(mode)) return fail(EPERM);
  int made = openat(fd, path, O_CREAT | O_EXCL | O_WRONLY, mode & 0777);
  return made < 0 ? -1 : close(made);
}
W int mknod(const char *path, mode_t mode, dev_t dev) { return mknodat(AT_FDCWD, path, mode, dev); }
