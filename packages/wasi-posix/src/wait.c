/* SPDX-License-Identifier: MIT */
#include <errno.h>
#include <sys/wait.h>
#include "internal.h"

/* A signal that this process takes itself ends a wait: its handler runs, and the wait goes on or fails
 * with EINTR. The runtime knows the process groups: 0 is the caller's, -group another. */
pid_t waitpid(pid_t pid, int *status, int options) {
  if (options & ~(WNOHANG | WUNTRACED | WCONTINUED)) { errno = EINVAL; return -1; }
  int32_t ended[2] = {0, pid};
  int rc;
  CHRONOLOG_CANCELLATION_POINT();
  while ((rc = __chronolog_ext_waitpid(pid, ended, options)) == EAGAIN && !(options & WNOHANG)) {
    CHRONOLOG_CANCELLATION_POINT();
    if (__chronolog_signals_dispatch()) { rc = EINTR; break; }
  }
  if (rc == EAGAIN) return 0;
  if (rc) { errno = rc; return -1; }
  if (!WIFSTOPPED(ended[0]) && !WIFCONTINUED(ended[0])) __chronolog_child_take(ended[1]);
  /* The SIGCHLD that came with it is handled before this returns */
  __chronolog_signals_dispatch();
  if (status) *status = ended[0];
  return ended[1];
}

pid_t wait(int *status) { return waitpid(-1, status, 0); }
