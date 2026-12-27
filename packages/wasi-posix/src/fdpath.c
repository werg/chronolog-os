/* SPDX-License-Identifier: MIT */
/* What a descriptor's path is, which WASI does not tell. A program that asks, by the link /proc/self/fd/<n>
 * (readlink.c), notes the path of all that it opens (openat.c), and an answer is a noted path that still leads to what the
 * descriptor has open. The notes are the process's memory: a child of fork has them, a program that exec or spawn starts
 * has none for what it inherited. */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "internal.h"

static char **names;
static int count;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;

void __chronolog_opened(int fd, int at, const char *path) {
  int saved = errno;
  pthread_mutex_lock(&lock);
  char *directory = at == CHRONOLOG_CWD && *path != '/' ? getcwd(NULL, 0) : NULL;
  const char *above = *path == '/' ? "" : at == CHRONOLOG_CWD ? directory : at >= 0 && at < count ? names[at] : NULL;
  if (fd >= count) {
    int more = fd < 32 ? 64 : 2 * fd;
    char **grown = realloc(names, more * sizeof *names);
    if (grown) {
      memset(grown + count, 0, (more - count) * sizeof *names);
      names = grown;
      count = more;
    }
  }
  if (fd < count) {
    size_t before = above ? strlen(above) : 0;
    char *name = above ? malloc(before + strlen(path) + 2) : NULL;
    if (name) {
      memcpy(name, above, before);
      name[before] = '/';
      strcpy(name + before + 1, path);
    }
    free(names[fd]);
    names[fd] = name;
  }
  free(directory);
  pthread_mutex_unlock(&lock);
  errno = saved;
}

/* The path of `name` without links and "..", if it still leads to what `to` describes */
static int leads(const char *name, const struct stat *to, char full[PATH_MAX]) {
  struct stat st;
  return name && realpath(name, full) && !stat(full, &st) && st.st_dev == to->st_dev && st.st_ino == to->st_ino;
}

/* ENOENT for a descriptor that is not open, has no path (a pipe, a socket), or whose file was removed or renamed */
int __chronolog_fd_path(int fd, char *buf, size_t size) {
  int saved = errno;
  struct stat to;
  if (fd < 0 || fstat(fd, &to)) { errno = ENOENT; return -1; }
  char full[PATH_MAX];
  int found = 0;
  pthread_mutex_lock(&lock);
  if (fd < count) found = leads(names[fd], &to, full);
  /* A duplicate has the path of the first */
  for (int i = 0; !found && i < count; i++) found = leads(names[i], &to, full);
  pthread_mutex_unlock(&lock);
  if (!found) { errno = ENOENT; return -1; }
  size_t length = strlen(full);
  if (length >= size) { errno = ENAMETOOLONG; return -1; }
  memcpy(buf, full, length + 1);
  errno = saved;
  return 0;
}
