/* SPDX-License-Identifier: MIT */
/* The working directory and the umask, which the kernel keeps for each process. wasi-libc keeps a directory of its own as text
 * and puts it before every path; its one place for that (`__wasilibc_find_relpath_alloc`) gives the kernel the path as it is here.
 * hooks.c names this file, so that every program has it. A link with wasi-libc ahead of this library gets it by --wrap
 * (packages/nix-autoport/default.nix). */
#include <errno.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "internal.h"

static int fail(int error) { errno = error; return -1; }

int __wasilibc_find_relpath_alloc(const char *path, const char **prefix, char **out, size_t *room, int can_realloc) {
  size_t n = strlen(path) + 1;
  if (*room < n) {
    if (!can_realloc) return fail(ERANGE);
    char *more = realloc(*out, n);
    if (!more) return fail(ENOMEM);
    *out = more;
    *room = n;
  }
  memcpy(*out, path, n);
  *prefix = "";
  return CHRONOLOG_CWD;
}

int chdir(const char *path) {
  if (!*path) return fail(ENOENT);
  int rc = __chronolog_ext_chdir(CHRONOLOG_CWD, path, strlen(path));
  return rc ? fail(rc) : 0;
}
int fchdir(int fd) {
  int rc = fd < 0 ? EBADF : __chronolog_ext_chdir(fd, NULL, 0);
  return rc ? fail(rc) : 0;
}

char *getcwd(char *buf, size_t size) {
  uint32_t length = 0;
  if (buf) {
    int rc = size ? __chronolog_ext_getcwd(buf, size - 1, &length) : EINVAL;
    if (rc) { errno = rc; return NULL; }
    buf[length] = 0;
    return buf;
  }
  size_t room = size ? size : 256;
  for (;;) {
    char *made = malloc(room);
    if (!made) return NULL;
    int rc = __chronolog_ext_getcwd(made, room - 1, &length);
    if (!rc) { made[length] = 0; return made; }
    free(made);
    if (rc != ERANGE || size) { errno = rc; return NULL; }
    room = (size_t)length + 1;
  }
}

/* Every run begins in `/`, wherever its session is: its first program goes where PWD says. Any other begins where the one is that started it. */
__attribute__((constructor(101))) static void chronolog_start_directory(void) {
  char at[2];
  uint32_t length = 0;
  const char *pwd;
  if (!__chronolog_ext_getcwd(at, sizeof at, &length) && length == 1 && !getppid() && (pwd = getenv("PWD")) && *pwd == '/') chdir(pwd);
  errno = 0; /* as a program finds it */
}

/* A run without `posix-processes-v1` has no umask: what it makes is as with 022. */
int __chronolog_umask(int next) {
  int32_t before;
  return __chronolog_ext_umask(next, &before) ? 022 : before;
}

int __wrap___wasilibc_find_relpath_alloc(const char *, const char **, char **, size_t *, int) __attribute__((alias("__wasilibc_find_relpath_alloc")));
int __wrap_chdir(const char *) __attribute__((alias("chdir")));
char *__wrap_getcwd(char *, size_t) __attribute__((alias("getcwd")));
