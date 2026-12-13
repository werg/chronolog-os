/* SPDX-License-Identifier: MIT */
#include <errno.h>
#include <sys/wait.h>
#include "internal.h"

/* Every child has already exited when posix_spawn returns, so WNOHANG never finds a running
 * child, and stop/continue reports (WUNTRACED, WCONTINUED) never occur without job control. */
pid_t waitpid(pid_t pid, int *status, int options) {
  if (options & ~(WNOHANG | WUNTRACED | WCONTINUED)) { errno = EINVAL; return -1; }
  int target = pid > 0 ? pid : __chronolog_child_take(0);
  if (pid <= 0 && !target) { errno = ECHILD; return -1; }
  int32_t value = 0;
  int rc = __chronolog_ext_waitpid(target, &value, 0);
  if (rc) {
    if (pid <= 0) __chronolog_child_add(target);
    errno = rc;
    return -1;
  }
  if (pid > 0) __chronolog_child_take(target);
  if (status) *status = value;
  return target;
}

pid_t wait(int *status) { return waitpid(-1, status, 0); }
