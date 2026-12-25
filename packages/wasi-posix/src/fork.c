/* SPDX-License-Identifier: MIT */
/* fork over wasi_ext.fork: the runtime copies the process, with the calls it is in (CONTRACT.md,
 * "Processes"). In a run without `posix-processes-v1` it is ENOSYS. */
#include <errno.h>
#include <stdint.h>
#include <unistd.h>
#include "internal.h"

pid_t fork(void) {
  int32_t child;
  if (!__chronolog_child_room()) { errno = EAGAIN; return -1; }
  if (__chronolog_maps_save) __chronolog_maps_save();
  int rc = __chronolog_ext_fork(0, &child);
  if (rc) { errno = rc; return -1; }
  if (child) __chronolog_child_add(child);
  else {
    __chronolog_child_none();
    if (__chronolog_locks_none) __chronolog_locks_none();
  }
  return child;
}

/* The child gets its own memory: what it changes before exec stays its own. */
pid_t vfork(void) { return fork(); }
