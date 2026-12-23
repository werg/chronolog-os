/* SPDX-License-Identifier: MIT */
/* Temporary names: six random characters before the suffix, created with O_EXCL. */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define W __attribute__((weak))
enum { TRIES = 100 };

static char *slot(char *name, int suffix) {
  size_t n = strlen(name);
  if (suffix < 0 || n < 6 + (size_t)suffix || memcmp(name + n - suffix - 6, "XXXXXX", 6)) { errno = EINVAL; return NULL; }
  return name + n - suffix - 6;
}

static int randomize(char *at) {
  static const char chars[] = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  unsigned char r[6];
  if (getentropy(r, sizeof r)) return -1;
  for (int i = 0; i < 6; i++) at[i] = chars[r[i] % 62];
  return 0;
}

W int mkostemps(char *name, int suffix, int flags) {
  char *at = slot(name, suffix);
  if (!at) return -1;
  for (int i = 0; i < TRIES; i++) {
    if (randomize(at)) break;
    int fd = open(name, (flags & ~O_ACCMODE) | O_RDWR | O_CREAT | O_EXCL, 0600);
    if (fd >= 0) {
      if (flags & O_CLOEXEC) fcntl(fd, F_SETFD, FD_CLOEXEC);
      return fd;
    }
    if (errno != EEXIST) break;
  }
  memcpy(at, "XXXXXX", 6);
  return -1;
}
W int mkstemps(char *name, int suffix) { return mkostemps(name, suffix, 0); }
W int mkostemp(char *name, int flags) { return mkostemps(name, 0, flags); }
W int mkstemp(char *name) { return mkostemps(name, 0, 0); }

W char *mkdtemp(char *name) {
  char *at = slot(name, 0);
  if (!at) return NULL;
  for (int i = 0; i < TRIES; i++) {
    if (randomize(at)) break;
    if (!mkdir(name, 0700)) return name;
    if (errno != EEXIST) break;
  }
  memcpy(at, "XXXXXX", 6);
  return NULL;
}

W char *mktemp(char *name) {
  char *at = slot(name, 0);
  for (int i = 0; at && i < TRIES; i++) {
    struct stat st;
    if (randomize(at)) break;
    if (lstat(name, &st)) { if (errno == ENOENT) return name; break; }
    errno = EEXIST;
  }
  *name = '\0';
  return name;
}

W char *tempnam(const char *dir, const char *prefix) {
  char name[PATH_MAX];
  if (snprintf(name, sizeof name, "%s/%sXXXXXX", dir ? dir : P_tmpdir, prefix ? prefix : "temp") >= (int)sizeof name) {
    errno = ENAMETOOLONG;
    return NULL;
  }
  return *mktemp(name) ? strdup(name) : NULL;
}

W FILE *tmpfile(void) {
  char name[] = P_tmpdir "/tmpfileXXXXXX";
  int fd = mkstemp(name);
  if (fd < 0) return NULL;
  unlink(name);
  FILE *f = fdopen(fd, "w+");
  if (!f) close(fd);
  return f;
}
