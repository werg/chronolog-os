/* SPDX-License-Identifier: MIT */
/* epoll: the runtime has the descriptors, what they watch and who waits. */
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <sys/epoll.h>
#include <time.h>
#include "internal.h"

#define W __attribute__((weak))
_Static_assert(sizeof(struct epoll_event) == 16, "the runtime writes the events where the program reads them");

static int fail(int error) { errno = error; return -1; }
static int64_t now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * INT64_C(1000000000) + t.tv_nsec;
}

W int epoll_create1(int flags) {
  int32_t fd;
  if (flags & ~EPOLL_CLOEXEC) return fail(EINVAL);
  int rc = __chronolog_ext_epoll_open(flags & EPOLL_CLOEXEC ? CHRONOLOG_CLOEXEC : 0, &fd);
  return rc ? fail(rc) : fd;
}
W int epoll_create(int size) { return size > 0 ? epoll_create1(0) : fail(EINVAL); }

W int epoll_ctl(int epfd, int op, int fd, struct epoll_event *event) {
  struct epoll_event none = {0};
  if (op == EPOLL_CTL_DEL) event = &none;
  if (!event) return fail(EFAULT);
  int rc = __chronolog_ext_epoll_ctl(epfd, op, fd, event->events, (uint32_t)event->data.u64, (uint32_t)(event->data.u64 >> 32));
  return rc ? fail(rc) : 0;
}

/* `ns` below 0: no end. */
static int waited(int epfd, struct epoll_event *events, int most, int64_t ns, const sigset_t *mask) {
  if (most <= 0) return fail(EINVAL);
  sigset_t saved;
  unsigned long before = __chronolog_signals_handled();
  int64_t due = ns > 0 ? now() + ns : 0;
  uint32_t count = 0;
  int rc;
  if (mask) sigprocmask(SIG_SETMASK, mask, &saved);
  /* What the mask let through has come */
  if (mask && __chronolog_signals_handled() != before) rc = EINTR;
  else for (;;) {
    CHRONOLOG_CANCELLATION_POINT();
    rc = __chronolog_ext_epoll_wait(epfd, events, most, ns, &count);
    /* A signal without a handler, or one for another thread, doesn't end the wait */
    if (rc != EINTR || __chronolog_signals_dispatch() || __chronolog_signals_handled() != before) break;
    if (ns > 0 && (ns = due - now()) < 0) ns = 0;
  }
  if (mask) sigprocmask(SIG_SETMASK, &saved, NULL);
  return rc ? fail(rc) : (int)count;
}

W int epoll_pwait(int epfd, struct epoll_event *events, int most, int ms, const sigset_t *mask) {
  return waited(epfd, events, most, ms < 0 ? -1 : ms * INT64_C(1000000), mask);
}
W int epoll_wait(int epfd, struct epoll_event *events, int most, int ms) { return epoll_pwait(epfd, events, most, ms, NULL); }
W int epoll_pwait2(int epfd, struct epoll_event *events, int most, const struct timespec *timeout, const sigset_t *mask) {
  if (timeout && (timeout->tv_sec < 0 || timeout->tv_nsec < 0 || timeout->tv_nsec > 999999999)) return fail(EINVAL);
  return waited(epfd, events, most, !timeout || timeout->tv_sec > 9000000000 ? -1 : timeout->tv_sec * INT64_C(1000000000) + timeout->tv_nsec, mask);
}
