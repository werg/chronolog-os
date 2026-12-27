/* SPDX-License-Identifier: MIT */
/* FIFOs: the runtime has them, `open` waits for the other side (openat.c). */
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "internal.h"

#define W __attribute__((weak))

static int fail(int error) { errno = error; return -1; }

W int mkfifoat(int fd, const char *path, mode_t mode) {
  if (!*path) return fail(ENOENT);
  int rc = __chronolog_ext_path_mkfifo(__chronolog_from(fd, path), path, strlen(path), mode & 0777);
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
