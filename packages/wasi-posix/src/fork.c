/* SPDX-License-Identifier: MIT */
/* fork over wasi_ext.fork: the runtime copies the process, with the calls it is in (CONTRACT.md,
 * "Processes"). In a run without `posix-processes-v1` it is ENOSYS. */
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <unistd.h>
#include "internal.h"

/* pthread_atfork's: `prepare` from the last to the first, the others from the first on. One stays where it is once it is there,
 * so a fork goes through those that it found without the lock: what they do is the program's business. */
static struct handlers { void (*prepare)(void), (*parent)(void), (*child)(void); struct handlers *before, *after; } *first, *last;

int pthread_atfork(void (*prepare)(void), void (*parent)(void), void (*child)(void)) {
  struct handlers *one = malloc(sizeof *one);
  if (!one) return ENOMEM;
  __chronolog_lock();
  *one = (struct handlers){prepare, parent, child, last, NULL};
  if (last) last->after = one;
  else first = one;
  last = one;
  __chronolog_unlock();
  return 0;
}

pid_t fork(void) {
  int32_t child;
  struct handlers *end = last;
  for (struct handlers *h = end; h; h = h->before) if (h->prepare) h->prepare();
  /* Nobody is in the middle of a change to what the child gets a copy of */
  __chronolog_lock();
  if (__chronolog_malloc_fork) __chronolog_malloc_fork(1);
  int rc = __chronolog_ext_fork(0, &child);
  if (__chronolog_malloc_fork) __chronolog_malloc_fork(0);
  __chronolog_unlock();
  if (!rc && !child) {
    if (__chronolog_threads_none) __chronolog_threads_none();
    if (__chronolog_timers_none) __chronolog_timers_none();
    __chronolog_ids_none();
    if (__chronolog_locks_none) __chronolog_locks_none();
  }
  for (struct handlers *h = end ? first : NULL; h; h = h == end ? NULL : h->after) {
    void (*then)(void) = !rc && !child ? h->child : h->parent;
    if (then) then();
  }
  if (rc) { errno = rc; return -1; }
  return child;
}

/* The child gets its own memory: what it changes before exec stays its own. */
pid_t vfork(void) { return fork(); }
