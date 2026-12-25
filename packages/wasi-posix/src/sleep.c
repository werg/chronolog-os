/* SPDX-License-Identifier: MIT */
/* wasi-libc's clock_nanosleep answers ENOTSUP for every sleep that did not run its whole time. One
 * that a signal ends is EINTR, and says what was left. Both names are here, so that a program
 * takes nothing of wasi-libc's; nanosleep, sleep and usleep call it. */
#include <errno.h>
#include <time.h>
#include <wasi/api.h>

struct __clockid { __wasi_clockid_t id; };
enum { SECOND = 1000000000 };

int clock_nanosleep(clockid_t clock, int flags, const struct timespec *time, struct timespec *left) {
  if (flags & ~TIMER_ABSTIME || time->tv_sec < 0 || time->tv_nsec < 0 || time->tv_nsec >= SECOND) return EINVAL;
  __wasi_timestamp_t until, now = 0;
  if (__builtin_mul_overflow((__wasi_timestamp_t)time->tv_sec, SECOND, &until) ||
      __builtin_add_overflow(until, (__wasi_timestamp_t)time->tv_nsec, &until)) until = ~(__wasi_timestamp_t)0;
  if (!(flags & TIMER_ABSTIME)) {
    int rc = __wasi_clock_time_get(clock->id, 1, &now);
    if (rc) return rc;
    if (__builtin_add_overflow(until, now, &until)) until = ~(__wasi_timestamp_t)0;
  }
  __wasi_subscription_t sub = {
    .u.tag = __WASI_EVENTTYPE_CLOCK,
    .u.u.clock = { .id = clock->id, .timeout = until, .flags = __WASI_SUBCLOCKFLAGS_SUBSCRIPTION_CLOCK_ABSTIME },
  };
  __wasi_event_t event;
  __wasi_size_t count;
  int rc = __wasi_poll_oneoff(&sub, &event, 1, &count);
  if (rc == 0) rc = event.error;
  if (rc == EINTR && left && !(flags & TIMER_ABSTIME) && !__wasi_clock_time_get(clock->id, 1, &now)) {
    __wasi_timestamp_t rest = until > now ? until - now : 0;
    *left = (struct timespec){ .tv_sec = (time_t)(rest / SECOND), .tv_nsec = (long)(rest % SECOND) };
  }
  return rc;
}
extern __typeof(clock_nanosleep) __clock_nanosleep __attribute__((weak, alias("clock_nanosleep")));
