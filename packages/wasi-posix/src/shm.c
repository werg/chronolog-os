/* SPDX-License-Identifier: MIT */
/* Shared memory by name, and files that have none. Both are files of /tmp, which the processes of a job share
 * and which ends with it. */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

/* The file of the shared memory `name`: one part of a path, with any slashes before it. */
static int file_of(const char *name, char path[static NAME_MAX + 16]) {
  while (*name == '/') name++;
  size_t n = strlen(name);
  if (!n || strchr(name, '/') || !strcmp(name, ".") || !strcmp(name, "..")) { errno = EINVAL; return -1; }
  if (n > NAME_MAX - 5) { errno = ENAMETOOLONG; return -1; }
  sprintf(path, "/tmp/.shm-%s", name);
  return 0;
}

int shm_open(const char *name, int flags, mode_t mode) {
  char path[NAME_MAX + 16];
  return file_of(name, path) ? -1 : open(path, flags | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, mode);
}

int shm_unlink(const char *name) {
  char path[NAME_MAX + 16];
  return file_of(name, path) ? -1 : unlink(path);
}

/* The name is for debugging alone. No file can be sealed. */
int memfd_create(const char *name, unsigned flags) {
  static unsigned made;
  char path[48];
  if (flags & ~(MFD_CLOEXEC | MFD_ALLOW_SEALING) || strlen(name) > 249) { errno = EINVAL; return -1; }
  for (;;) {
    sprintf(path, "/tmp/.memfd-%d-%u", (int)getpid(), made++);
    int fd = open(path, O_RDWR | O_CREAT | O_EXCL | (flags & MFD_CLOEXEC ? O_CLOEXEC : 0), 0600);
    if (fd >= 0) unlink(path);
    if (fd >= 0 || errno != EEXIST) return fd;
  }
}
