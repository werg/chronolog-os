/* SPDX-License-Identifier: MIT */
#include <errno.h>
#include <sys/wait.h>
#include "internal.h"

/* A child has ended when posix_spawn or fork returns, unless it waits for bytes this process has yet
 * to write to a pipe: it then runs when this process waits (CONTRACT.md, "Processes"). Stop and
 * continue reports (WUNTRACED, WCONTINUED) never occur without job control. */
pid_t waitpid(pid_t pid, int *status, int options) {
  if (options & ~(WNOHANG | WUNTRACED | WCONTINUED)) { errno = EINVAL; return -1; }
  int target = pid > 0 ? pid : __chronolog_child_take(0), first = target;
  if (pid <= 0 && !target) { errno = ECHILD; return -1; }
  int32_t value = 0;
  int rc;
  /* Any child: the oldest that has ended. One still waiting goes to the back of the table. */
  while ((rc = __chronolog_ext_waitpid(target, &value, pid <= 0 ? WNOHANG : options & WNOHANG)) == EAGAIN && pid <= 0) {
    __chronolog_child_add(target);
    if ((target = __chronolog_child_take(0)) != first) continue;
    if (!(options & WNOHANG)) rc = __chronolog_ext_waitpid(target, &value, 0);
    break;
  }
  if (rc) {
    if (pid <= 0) __chronolog_child_add(target);
    if (rc == EAGAIN && options & WNOHANG) return 0;
    errno = rc;
    return -1;
  }
  if (pid > 0) __chronolog_child_take(target);
  if (status) *status = value;
  return target;
}

pid_t wait(int *status) { return waitpid(-1, status, 0); }
