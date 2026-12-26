/* SPDX-License-Identifier: MIT */
/* fork over wasi_ext.fork: the runtime copies the process, with the calls it is in (CONTRACT.md,
 * "Processes"). In a run without `posix-processes-v1` it is ENOSYS. */
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <unistd.h>
#include "internal.h"

/* pthread_atfork's: `prepare` from the last to the first, the others from the first on. */
static struct handlers { void (*prepare)(void), (*parent)(void), (*child)(void); } *handlers;
static size_t handler_count;

int pthread_atfork(void (*prepare)(void), void (*parent)(void), void (*child)(void)) {
  struct handlers *more = realloc(handlers, (handler_count + 1) * sizeof *more);
  if (!more) return ENOMEM;
  handlers = more;
  handlers[handler_count++] = (struct handlers){prepare, parent, child};
  return 0;
}

pid_t fork(void) {
  int32_t child;
  if (!__chronolog_child_room()) { errno = EAGAIN; return -1; }
  for (size_t i = handler_count; i-- > 0;) if (handlers[i].prepare) handlers[i].prepare();
  if (__chronolog_malloc_fork) __chronolog_malloc_fork(1);
  int rc = __chronolog_ext_fork(0, &child);
  if (__chronolog_malloc_fork) __chronolog_malloc_fork(0);
  if (!rc && child) __chronolog_child_add(child);
  else if (!rc) {
    if (__chronolog_threads_none) __chronolog_threads_none();
    if (__chronolog_timers_none) __chronolog_timers_none();
    __chronolog_child_none();
    __chronolog_ids_none();
    if (__chronolog_locks_none) __chronolog_locks_none();
  }
  for (size_t i = 0; i < handler_count; i++) {
    void (*then)(void) = !rc && !child ? handlers[i].child : handlers[i].parent;
    if (then) then();
  }
  if (rc) { errno = rc; return -1; }
  return child;
}

/* The child gets its own memory: what it changes before exec stays its own. */
pid_t vfork(void) { return fork(); }
