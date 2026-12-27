/* SPDX-License-Identifier: MIT */
/* What all of wasi-libc's readlink and readlinkat come down to, so that /proc/self/fd/<n> and /dev/fd/<n> answer where the
 * kernel has no such link: from the paths noted at open (fdpath.c), in a program that has them linked in. */
#include <errno.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <wasi/api.h>

__attribute__((weak)) int __chronolog_fd_path(int fd, char *buf, size_t size);

/* The number that ends /proc/self/fd/<n> or /dev/fd/<n>, or -1 */
static int descriptor(const char *path) {
  if (!strncmp(path, "/proc/self/fd/", 14)) path += 14;
  else if (!strncmp(path, "/dev/fd/", 8)) path += 8;
  else return -1;
  int n = 0;
  if (!*path || (path[0] == '0' && path[1])) return -1;
  for (; *path; path++) {
    if (*path < '0' || *path > '9' || n > (INT_MAX - 9) / 10) return -1;
    n = 10 * n + (*path - '0');
  }
  return n;
}

ssize_t __wasilibc_nocwd_readlinkat(int fd, const char *restrict path, char *restrict buf, size_t size) {
  size_t used;
  __wasi_errno_t error = __wasi_path_readlink(fd, path, (uint8_t *)buf, size, &used);
  if (!error) return used;
  int asked = __chronolog_fd_path ? descriptor(path) : -1;
  if (asked < 0) { errno = error; return -1; }
  char full[PATH_MAX];
  if (__chronolog_fd_path(asked, full, sizeof full)) return -1;
  size_t length = strlen(full);
  if (length > size) length = size;
  memcpy(buf, full, length);
  return length;
}
