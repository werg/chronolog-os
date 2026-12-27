/* SPDX-License-Identifier: MIT */
/* inotify: the runtime has the descriptors and their events, also those of what others change on the drive. */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <string.h>
#include <sys/inotify.h>
#include <unistd.h>
#include <wasi/api.h>
#include <wasi/libc-find-relpath.h>
#include "internal.h"

#define W __attribute__((weak))

static int fail(int error) { errno = error; return -1; }

W int inotify_init1(int flags) {
  int32_t fd;
  if (flags & ~(IN_NONBLOCK | IN_CLOEXEC)) return fail(EINVAL);
  int rc = __chronolog_ext_watch_open(flags & IN_NONBLOCK ? __WASI_FDFLAGS_NONBLOCK : 0, &fd);
  if (rc) return fail(rc);
  if (flags & IN_CLOEXEC && fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) {
    int error = errno;
    close(fd);
    return fail(error);
  }
  return fd;
}
W int inotify_init(void) { return inotify_init1(0); }

W int inotify_add_watch(int fd, const char *path, uint32_t mask) {
  char buf[PATH_MAX], *relative = buf;
  const char *prefix;
  int32_t wd;
  if (!*path) return fail(ENOENT);
  int dir = __wasilibc_find_relpath(path, &prefix, &relative, sizeof buf);
  if (dir < 0) return -1;
  int rc = __chronolog_ext_watch_add(fd, dir, relative, strlen(relative), (int32_t)mask, &wd);
  return rc ? fail(rc) : wd;
}

W int inotify_rm_watch(int fd, int wd) {
  int rc = __chronolog_ext_watch_remove(fd, wd);
  return rc ? fail(rc) : 0;
}
