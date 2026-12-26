/* SPDX-License-Identifier: MIT */
/* Threads, beyond what wasi-libc has for them: pthread_exit, signals for one thread, names, fork's
 * child. Only for the target with threads (wasm32-wasip1-threads). The runtime gives them turns, so
 * no other thread runs between two instructions of one, except where a call waits and at the end of
 * a turn (docs/THREADS.md in Chronolog). */
#ifdef _REENTRANT
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <wasi/api.h>
#include "threads.h"

/* A new thread has 2 MiB of stack, as Rust gives one. glibc's 8 would count against the limit on memory. */
#define STACK (2u << 20)

extern unsigned __default_stacksize;
int __pthread_create(pthread_t *, const pthread_attr_t *, void *(*)(void *), void *);
void __wasi_thread_start_C(int tid, void *args);
extern volatile int __thread_list_lock;
extern struct { char threaded; volatile signed char need_locks; int threads_minus_1; } __libc;

static _Thread_local char name[16];
extern __attribute__((weak)) char *__progname;
/* The number the runtime knows the thread by; 0 for the first, whose number is the PID. */
static _Thread_local int number;

__attribute__((constructor(101))) static void default_stack(void) {
  /* The first pthread_self() sets wasi-libc's own default, the size of this thread's stack. It is declared
   * to have no such effect, hence the barrier. */
  __asm__ volatile("" : : "r"(pthread_self()) : "memory");
  if (__default_stacksize > STACK) __default_stacksize = STACK;
}

pid_t gettid(void) { return number ? number : getpid(); }
static int number_of(pthread_t t) { int n = *THREADS_OWN(t, number); return n ? n : getpid(); }

int __chronolog_thread_wakes(pthread_t t) {
  return ((struct chronolog_thread *)t)->tid ? __chronolog_ext_thread_interrupt(number_of(t)) : ESRCH;
}

struct begins { void *(*run)(void *); void *arg; unsigned long long blocked; char name[16]; };

static void *begin(void *p) {
  struct begins b = *(struct begins *)p;
  free(p);
  number = ((struct chronolog_thread *)pthread_self())->tid;
  memcpy(name, b.name, sizeof name);
  __chronolog_signals_begin(b.blocked);
  return b.run(b.arg);
}

int pthread_create(pthread_t *restrict out, const pthread_attr_t *restrict attr, void *(*run)(void *), void *restrict arg) {
  struct begins *b = malloc(sizeof *b);
  if (!b) return EAGAIN;
  *b = (struct begins){.run = run, .arg = arg, .blocked = __chronolog_signals_blocked()};
  memcpy(b->name, name, sizeof name);
  int rc = __pthread_create(out, attr, begin, b);
  if (rc) free(b);
  return rc;
}

/* What wasi_thread_start does once a thread's function has returned, and then the frames of whoever
 * called go with the thread. C++ destructors in them do not run. The last thread ends the program. */
static void *itself(void *result) { return result; }
_Noreturn void pthread_exit(void *result) {
  struct { void *stack, *tls; void *(*run)(void *); void *arg; } args = {.run = itself, .arg = result};
  __wasi_thread_start_C(((struct chronolog_thread *)pthread_self())->tid, &args);
  __thread_list_lock = 0;
  __chronolog_ext_futex_wake((int *)&__thread_list_lock, 1);
  __chronolog_ext_thread_exit();
  __builtin_unreachable();
}

struct __clockid { __wasi_clockid_t id; };
static _Thread_local struct __clockid thread_cpu_clock = { __WASI_CLOCKID_THREAD_CPUTIME_ID };

int pthread_getcpuclockid(pthread_t t, clockid_t *clock_id) {
  if (!((struct chronolog_thread *)t)->tid) return ESRCH;
  struct __clockid *c = THREADS_OWN(t, thread_cpu_clock);
  c->id = __WASI_CLOCKID_THREAD_CPUTIME_ID;
  *clock_id = c;
  return 0;
}

int pthread_kill(pthread_t t, int sig) {
  if (sig < 0 || sig > 64) return EINVAL;
  if (!((struct chronolog_thread *)t)->tid) return ESRCH;
  if (sig) __chronolog_signals_direct(t, sig);
  return 0;
}

/* The copy that fork makes has the thread that called. It is the first one of its process. */
void __chronolog_threads_none(void) {
  struct chronolog_thread *self = (struct chronolog_thread *)pthread_self();
  self->next = self->prev = self;
  number = 0;
  __thread_list_lock = 0;
  __libc.threads_minus_1 = 0;
  if (__libc.need_locks) __libc.need_locks = -1;
}

int pthread_setname_np(pthread_t t, const char *to) {
  size_t n = strnlen(to, sizeof name);
  if (n == sizeof name) return ERANGE;
  memcpy(*THREADS_OWN(t, name), to, n + 1);
  return 0;
}

int pthread_getname_np(pthread_t t, char *out, size_t size) {
  const char *its = *THREADS_OWN(t, name);
  if (!*its && &__progname && __progname) its = __progname;
  size_t n = strnlen(its, sizeof name - 1);
  if (size <= n) return ERANGE;
  memcpy(out, its, n);
  out[n] = 0;
  return 0;
}
#endif
