/* SPDX-License-Identifier: MIT */
/* fchdir, which WASI lacks: a descriptor does not tell its path there. So a program that calls it notes the path of all
 * that it opens to read (openat.c), and the working directory becomes the path whose directory the descriptor still is. */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

enum { ROOT = 3 }; /* where wasi-libc begins every path */

static char **names;
static int count;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;

void __chronolog_opened(int fd, int at, const char *path) {
  int saved = errno;
  pthread_mutex_lock(&lock);
  const char *above = at == ROOT ? "" : at >= 0 && at < count ? names[at] : NULL;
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
  pthread_mutex_unlock(&lock);
  errno = saved;
}

static int goes(const char *name, const struct stat *to) {
  struct stat st;
  return name && !stat(name, &st) && st.st_dev == to->st_dev && st.st_ino == to->st_ino && !chdir(name);
}

int fchdir(int fd) {
  int saved = errno;
  struct stat to;
  if (fstat(fd, &to)) return -1;
  if (!S_ISDIR(to.st_mode)) { errno = ENOTDIR; return -1; }
  /* The path it was opened by comes first; a duplicate has that of the first */
  int found = goes(".", &to);
  pthread_mutex_lock(&lock);
  if (!found && fd < count) found = goes(names[fd], &to);
  for (int i = 0; !found && i < count; i++) found = goes(names[i], &to);
  pthread_mutex_unlock(&lock);
  errno = found ? saved : ENOENT;
  return found ? 0 : -1;
}
