/* SPDX-License-Identifier: MIT */
/* Shared memory and semaphores by name, and files that have none. All are files of /tmp, which the processes of a
 * job share and which ends with it. */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#ifdef _REENTRANT
#include <semaphore.h>
#include <stdarg.h>
#include "threads.h"
#endif
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

/* The file of the `name` of a `kind`: one part of a path, with any slashes before it. */
static int file_of(const char *kind, const char *name, char path[static NAME_MAX + 16]) {
  while (*name == '/') name++;
  size_t n = strlen(name);
  if (!n || strchr(name, '/') || !strcmp(name, ".") || !strcmp(name, "..")) { errno = EINVAL; return -1; }
  if (n > NAME_MAX - 5) { errno = ENAMETOOLONG; return -1; }
  sprintf(path, "/tmp/.%s-%s", kind, name);
  return 0;
}

int shm_open(const char *name, int flags, mode_t mode) {
  char path[NAME_MAX + 16];
  return file_of("shm", name, path) ? -1 : open(path, flags | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, mode);
}

int shm_unlink(const char *name) {
  char path[NAME_MAX + 16];
  return file_of("shm", name, path) ? -1 : unlink(path);
}

/* The name is for debugging alone. No file can be sealed. */
int memfd_create(const char *name, unsigned flags) {
  static unsigned made; /* no two threads get one number */
  char path[48];
  if (flags & ~(MFD_CLOEXEC | MFD_ALLOW_SEALING) || strlen(name) > 249) { errno = EINVAL; return -1; }
  for (;;) {
    sprintf(path, "/tmp/.memfd-%d-%u", (int)getpid(), __atomic_fetch_add(&made, 1, __ATOMIC_RELAXED));
    int fd = open(path, O_RDWR | O_CREAT | O_EXCL | (flags & MFD_CLOEXEC ? O_CLOEXEC : 0), 0600);
    if (fd >= 0) unlink(path);
    if (fd >= 0 || errno != EEXIST) return fd;
  }
}

#ifdef _REENTRANT
/* The file is the semaphore. One of zeros is good as it is, with a value of 0, so whoever comes first may use it before
 * its value is there. `mmap` gives a process one address for one file, and counts how often. */
sem_t *sem_open(const char *name, int flags, ...) {
  char path[NAME_MAX + 16];
  unsigned value = 0;
  mode_t mode = 0;
  if (flags & O_CREAT) {
    va_list more;
    va_start(more, flags);
    mode = va_arg(more, mode_t) & 0666, value = va_arg(more, unsigned);
    va_end(more);
  }
  if (file_of("sem", name, path)) return SEM_FAILED;
  for (;;) {
    int fd = flags & O_CREAT && flags & O_EXCL ? -1 : open(path, O_RDWR | O_NOFOLLOW | O_CLOEXEC), make = fd < 0;
    if (make) {
      if (!(flags & O_CREAT) || (!(flags & O_EXCL) && errno != ENOENT)) return SEM_FAILED;
      if (value > SEM_VALUE_MAX) { errno = EINVAL; return SEM_FAILED; }
      fd = open(path, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, mode);
      /* Another has made it in between */
      if (fd < 0 && errno == EEXIST && !(flags & O_EXCL)) continue;
      if (fd < 0) return SEM_FAILED;
    }
    sem_t *sem = ftruncate(fd, sizeof *sem) ? MAP_FAILED : mmap(NULL, sizeof *sem, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    int error = errno;
    close(fd);
    if (sem == MAP_FAILED) { errno = error; return SEM_FAILED; }
    if (make && value) {
      __atomic_fetch_add((int *)sem, value, __ATOMIC_SEQ_CST);
      __chronolog_ext_futex_wake((int *)sem, -1);
    }
    return sem;
  }
}

int sem_close(sem_t *sem) { return munmap(sem, sizeof *sem); }

int sem_unlink(const char *name) {
  char path[NAME_MAX + 16];
  return file_of("sem", name, path) ? -1 : unlink(path);
}
#endif
