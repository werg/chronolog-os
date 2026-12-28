/* SPDX-License-Identifier: MIT */
/* signalfd: the runtime gives the records of the signals that wait. */
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <sys/signalfd.h>
#include <wasi/api.h>
#include "internal.h"

#define W __attribute__((weak))
_Static_assert(sizeof(struct signalfd_siginfo) == 128, "the runtime's records are Linux's");

W int signalfd(int fd, const sigset_t *mask, int flags) {
  uint64_t set = 0;
  int32_t made;
  for (int signal = 1; signal <= 64; signal++) if (sigismember(mask, signal) == 1) set |= UINT64_C(1) << (signal - 1);
  int rc = flags & ~(SFD_NONBLOCK | SFD_CLOEXEC) ? EINVAL
    : __chronolog_ext_sig_open(fd, (uint32_t)set, (uint32_t)(set >> 32), (flags & SFD_NONBLOCK ? __WASI_FDFLAGS_NONBLOCK : 0) | (flags & SFD_CLOEXEC ? CHRONOLOG_CLOEXEC : 0), &made);
  if (rc) { errno = rc; return -1; }
  return made;
}
