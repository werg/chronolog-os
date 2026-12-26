/* SPDX-License-Identifier: MIT */
/* pthread_cancel. The other thread ends at its next cancellation point: a wait in the runtime
 * (`__chronolog_cancelled` in futex.c, hooks.c and wait.c) or pthread_testcancel. One that is in such a
 * wait is woken for it. One that asks for PTHREAD_CANCEL_ASYNCHRONOUS ends there too, not in between. */
#ifdef _REENTRANT
#include <errno.h>
#include <pthread.h>
#include "threads.h"

/* wasi-libc's third state, for a wait on a condition variable: it hears of it and ends once it has the mutex again. */
enum { MASKED = 2 };

int pthread_cancel(pthread_t t) {
  struct chronolog_thread *its = (struct chronolog_thread *)t;
  its->cancel = 1;
  if (t != pthread_self()) __chronolog_thread_wakes(t);
  else if (its->cancelasync) __chronolog_cancelled();
  return 0;
}

int __chronolog_cancelled(void) {
  struct chronolog_thread *self = (struct chronolog_thread *)pthread_self();
  if (!self->cancel || self->canceldisable == PTHREAD_CANCEL_DISABLE) return 0;
  if (self->canceldisable != MASKED) pthread_exit(PTHREAD_CANCELED);
  self->canceldisable = PTHREAD_CANCEL_DISABLE;
  return ECANCELED;
}

/* In place of wasi-libc's file with these three, whose call of its own `__testcancel` passes an argument
 * and traps on ours. sem_wait, pthread_cond_wait and pthread_join call them. */
void __testcancel(void) {
  struct chronolog_thread *self = (struct chronolog_thread *)pthread_self();
  if (self->cancel && self->canceldisable == PTHREAD_CANCEL_ENABLE) pthread_exit(PTHREAD_CANCELED);
}
void __pthread_testcancel(void) { __testcancel(); }
void pthread_testcancel(void) { __testcancel(); }

/* pthread_cleanup_push((void (*)(void *))pthread_mutex_unlock, &m) is how a program gives a mutex back,
 * and a WebAssembly call has to be of the function's own type. */
static void unlock(void *m) { pthread_mutex_unlock(m); }
void _pthread_cleanup_push(struct __ptcb *cb, void (*run)(void *), void *arg) {
  cb->__f = (void *)run == (void *)pthread_mutex_unlock ? unlock : run;
  cb->__x = arg;
  struct chronolog_thread *self = (struct chronolog_thread *)pthread_self();
  cb->__next = self->cancelbuf;
  self->cancelbuf = cb;
}
void _pthread_cleanup_pop(struct __ptcb *cb, int run) {
  ((struct chronolog_thread *)pthread_self())->cancelbuf = cb->__next;
  if (run) cb->__f(cb->__x);
}
#endif
