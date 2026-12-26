/* SPDX-License-Identifier: MIT */
/* The waits of wasi-libc's locks, condition variables and joins, in place of its own: a signal and a
 * cancellation end one here, as on Linux. All that its futex.c defines is here, so that it is not linked. */
#ifdef _REENTRANT
#include <errno.h>
#include <time.h>
#include <wasi/libc.h>
#include "threads.h"

enum { ABSOLUTE = __WASILIBC_FUTEX_TIMESPEC_ABSOLUTE, SECOND = 1000000000 };

int __wasilibc_futex_wait_atomic_wait(volatile void *at, int is, int64_t nanoseconds) {
  int rc = __chronolog_cancelled ? __chronolog_cancelled() : 0;
  if (rc) return -rc;
  if (*(volatile int *)at != is) return -EWOULDBLOCK;
  rc = __chronolog_ext_futex_wait((int *)at, nanoseconds);
  if (__chronolog_cancelled && __chronolog_cancelled()) return -ECANCELED;
  if (rc == 2) return -ETIMEDOUT;
  return __chronolog_signals_dispatch() ? -EINTR : 0;
}

int __wasilibc_futex_wait(volatile int *at, int is, clockid_t clock, const struct timespec *until, unsigned flags) {
  if ((uintptr_t)at & 3) return -EINVAL;
  if (*at != is) return -EWOULDBLOCK;
  if (!until) return __wasilibc_futex_wait_atomic_wait(at, is, -1);
  if (until->tv_nsec < 0 || until->tv_nsec >= SECOND) return -EINVAL;
  int64_t left;
  struct timespec now = {0};
  if (flags & ABSOLUTE && clock_gettime(clock, &now)) return -EINVAL;
  if (__builtin_mul_overflow(until->tv_sec - now.tv_sec, (int64_t)SECOND, &left)) left = until->tv_sec < now.tv_sec ? -1 : INT64_MAX - SECOND;
  left += until->tv_nsec - now.tv_nsec;
  if (left <= 0) return flags & ABSOLUTE ? -ETIMEDOUT : left ? -EINVAL : -ETIMEDOUT;
  return __wasilibc_futex_wait_atomic_wait(at, is, left);
}

/* A count below zero is all of them. Whoever wakes others goes on, so a hint to yield says nothing here. */
int __wasilibc_futex_wake(volatile int *at, int count, unsigned flags) {
  (void)flags;
  return __chronolog_ext_futex_wake((int *)at, count);
}
#endif
