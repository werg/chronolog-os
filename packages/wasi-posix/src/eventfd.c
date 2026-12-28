/* SPDX-License-Identifier: MIT */
/* eventfd: the runtime has the count. */
#include <errno.h>
#include <sys/eventfd.h>
#include <unistd.h>
#include <wasi/api.h>
#include "internal.h"

#define W __attribute__((weak))

W int eventfd(unsigned int initial, int flags) {
  int32_t fd;
  int rc = flags & ~(EFD_SEMAPHORE | EFD_NONBLOCK | EFD_CLOEXEC) ? EINVAL
    : __chronolog_ext_event_open(initial, (flags & EFD_SEMAPHORE) | (flags & EFD_NONBLOCK ? __WASI_FDFLAGS_NONBLOCK : 0) | (flags & EFD_CLOEXEC ? CHRONOLOG_CLOEXEC : 0), &fd);
  if (rc) { errno = rc; return -1; }
  return fd;
}
W int eventfd_read(int fd, eventfd_t *value) { return read(fd, value, sizeof *value) == sizeof *value ? 0 : -1; }
W int eventfd_write(int fd, eventfd_t value) { return write(fd, &value, sizeof value) == sizeof value ? 0 : -1; }
