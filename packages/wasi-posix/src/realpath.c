/* SPDX-License-Identifier: MIT */
/* realpath: a path from the root, without links, `.` and `..`. The wasi-libc of some toolchains answers ENOSYS. */
#include <errno.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

enum { LINKS = 40 };

char *realpath(const char *restrict path, char *restrict resolved) {
  /* `rest` ends at the end of its buffer: what a link says goes before what is left */
  char at[PATH_MAX], rest[PATH_MAX], link[PATH_MAX];
  if (!path) { errno = EINVAL; return NULL; }
  size_t n = strlen(path), len = 0;
  if (!n) { errno = ENOENT; return NULL; }
  if (n >= sizeof rest) { errno = ENAMETOOLONG; return NULL; }
  char *next = memcpy(rest + sizeof rest - n - 1, path, n + 1);
  if (*path != '/') {
    if (!getcwd(at, sizeof at)) return NULL;
    len = strlen(at);
    while (len && at[len - 1] == '/') len--;
  }
  for (int links = 0;;) {
    size_t slashes = strspn(next, "/");
    next += slashes;
    size_t name = strcspn(next, "/");
    if (!name || (name == 1 && *next == '.')) {
      /* After a slash or a dot, what came before is a directory */
      if (len && (slashes || name)) {
        struct stat st;
        at[len] = 0;
        if (stat(at, &st)) return NULL;
        if (!S_ISDIR(st.st_mode)) { errno = ENOTDIR; return NULL; }
      }
      if (!name) break;
      next += name;
      continue;
    }
    if (name == 2 && next[0] == '.' && next[1] == '.') {
      struct stat st;
      at[len] = 0;
      if (len && stat(at, &st)) return NULL;
      if (len && !S_ISDIR(st.st_mode)) { errno = ENOTDIR; return NULL; }
      while (len && at[--len] != '/') { }
      next += name;
      continue;
    }
    if (len + 1 + name >= sizeof at) { errno = ENAMETOOLONG; return NULL; }
    size_t before = len;
    at[len++] = '/';
    memcpy(at + len, next, name);
    at[len += name] = 0;
    next += name;
    ssize_t to = readlink(at, link, sizeof link);
    if (to < 0) {
      if (errno != EINVAL) return NULL;
      continue;
    }
    if (!to) { errno = ENOENT; return NULL; }
    if (++links > LINKS) { errno = ELOOP; return NULL; }
    if ((size_t)to >= (size_t)(next - rest)) { errno = ENAMETOOLONG; return NULL; }
    next = memcpy(next - to, link, to);
    len = *link == '/' ? 0 : before;
  }
  if (!len) at[len++] = '/';
  at[len] = 0;
  if (!resolved) return strdup(at);
  return memcpy(resolved, at, len + 1);
}
