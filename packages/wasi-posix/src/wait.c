/* SPDX-License-Identifier: MIT */
#include <errno.h>
#include <sys/wait.h>
#include "internal.h"

/* A signal that this process takes itself ends a wait: its handler runs, and the wait goes on or fails
 * with EINTR. Stop and continue reports (WUNTRACED, WCONTINUED) never occur without job control. */
pid_t waitpid(pid_t pid, int *status, int options) {
  if (options & ~(WNOHANG | WUNTRACED | WCONTINUED)) { errno = EINVAL; return -1; }
  /* Children are in no group but the caller's (0) or one of their own (-pid). */
  if (pid < -1) pid = -pid;
  else if (pid == 0) pid = -1;
  int32_t ended[2] = {0, pid};
  int rc;
  CHRONOLOG_CANCELLATION_POINT();
  while ((rc = __chronolog_ext_waitpid(pid, ended, options & WNOHANG)) == EAGAIN && !(options & WNOHANG)) {
    CHRONOLOG_CANCELLATION_POINT();
    if (__chronolog_signals_dispatch()) { rc = EINTR; break; }
  }
  if (rc == EAGAIN) return 0;
  if (rc) { errno = rc; return -1; }
  __chronolog_child_take(ended[1]);
  /* The SIGCHLD that came with it is handled before this returns */
  __chronolog_signals_dispatch();
  if (status) *status = ended[0];
  return ended[1];
}

pid_t wait(int *status) { return waitpid(-1, status, 0); }
