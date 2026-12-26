/* SPDX-License-Identifier: MIT */
/* alarm, and setitimer's real-time timer: a thread that waits until the timer is due and then signals
 * the process (CONTRACT.md#signals). It exists only while a timer runs. Without threads there is none. */
#include <errno.h>
#include <limits.h>
#include <stdint.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
#include "internal.h"
#include "threads.h"

#define W __attribute__((weak))

static int fail(int error) { errno = error; return -1; }

#ifdef _REENTRANT
enum { SECOND = 1000000000 };

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed;
static int64_t due, every; /* nanoseconds of the monotonic clock; not due: 0 */
static int waits;          /* the thread is there */

static int64_t now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * SECOND + t.tv_nsec;
}

static int64_t nanoseconds(struct timeval t) {
  int64_t n;
  return __builtin_mul_overflow(t.tv_sec, (int64_t)SECOND, &n) || n > INT64_MAX / 2 ? INT64_MAX / 2 : n + t.tv_usec * 1000;
}
static struct timeval interval(int64_t n) {
  n = (n + 999) / 1000;
  return (struct timeval){.tv_sec = n / 1000000, .tv_usec = n % 1000000};
}

static void *wait_for_it(void *arg) {
  __chronolog_signals_apart();
  pthread_setname_np(pthread_self(), "timer");
  pthread_mutex_lock(&lock);
  while (due) {
    int64_t at = due;
    if (now() < at) {
      struct timespec until = {.tv_sec = at / SECOND, .tv_nsec = at % SECOND};
      pthread_cond_timedwait(&changed, &lock, &until);
      continue;
    }
    /* One that the process was too busy to see is not made up for */
    due = every ? at + every * ((now() - at) / every + 1) : 0;
    pthread_mutex_unlock(&lock);
    __chronolog_signals_timer();
    pthread_mutex_lock(&lock);
  }
  waits = 0;
  pthread_mutex_unlock(&lock);
  return arg;
}

/* The timer's thread, if there is none. The caller has the lock. */
static int begin(void) {
  if (waits) return 0;
  pthread_t t;
  pthread_attr_t a;
  pthread_condattr_t c;
  pthread_condattr_init(&c);
  pthread_condattr_setclock(&c, CLOCK_MONOTONIC);
  pthread_cond_init(&changed, &c);
  pthread_attr_init(&a);
  pthread_attr_setstacksize(&a, 64 << 10);
  pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
  int rc = pthread_create(&t, &a, wait_for_it, NULL);
  waits = !rc;
  return rc;
}

/* fork's child has no timer */
void __chronolog_timers_none(void) {
  due = every = waits = 0;
  pthread_mutex_init(&lock, NULL);
}

W int getitimer(int which, struct itimerval *is) {
  if (which < ITIMER_REAL || which > ITIMER_PROF) return fail(EINVAL);
  memset(is, 0, sizeof *is);
  if (which != ITIMER_REAL) return 0;
  pthread_mutex_lock(&lock);
  if (due) {
    int64_t left = due - now();
    is->it_value = interval(left > 0 ? left : 1);
    is->it_interval = interval(every);
  }
  pthread_mutex_unlock(&lock);
  return 0;
}

W int setitimer(int which, const struct itimerval *restrict next, struct itimerval *restrict old) {
  if (next->it_value.tv_sec < 0 || next->it_value.tv_usec < 0 || next->it_value.tv_usec > 999999 ||
      next->it_interval.tv_sec < 0 || next->it_interval.tv_usec < 0 || next->it_interval.tv_usec > 999999) return fail(EINVAL);
  struct itimerval was;
  if (getitimer(which, &was)) return -1;
  int64_t in = nanoseconds(next->it_value);
  /* Those that count the time a process computes */
  if (which != ITIMER_REAL && in) return fail(ENOSYS);
  if (which == ITIMER_REAL) {
    pthread_mutex_lock(&lock);
    int rc = in ? begin() : 0;
    if (!rc) {
      due = in ? now() + in : 0;
      every = in ? nanoseconds(next->it_interval) : 0;
      if (waits) pthread_cond_signal(&changed);
    }
    pthread_mutex_unlock(&lock);
    if (rc) return fail(rc);
  }
  if (old) *old = was;
  return 0;
}
#else
W int getitimer(int which, struct itimerval *is) { (void)which; memset(is, 0, sizeof *is); return 0; }
W int setitimer(int which, const struct itimerval *restrict next, struct itimerval *restrict old) {
  if (old) getitimer(which, old);
  return next->it_value.tv_sec || next->it_value.tv_usec ? fail(ENOSYS) : 0;
}
#endif

W unsigned alarm(unsigned seconds) {
  struct itimerval next = {.it_value.tv_sec = seconds}, old = {0};
  int error = errno;
  if (setitimer(ITIMER_REAL, &next, &old)) errno = error;
  /* What is left is never told as nothing */
  return old.it_value.tv_sec + (old.it_value.tv_usec >= 500000 || (!old.it_value.tv_sec && old.it_value.tv_usec));
}
W useconds_t ualarm(useconds_t in, useconds_t then) {
  struct itimerval next = {{then / 1000000, then % 1000000}, {in / 1000000, in % 1000000}}, old = {0};
  setitimer(ITIMER_REAL, &next, &old);
  return old.it_value.tv_sec * 1000000 + old.it_value.tv_usec;
}
