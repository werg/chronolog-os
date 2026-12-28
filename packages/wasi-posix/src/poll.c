/* SPDX-License-Identifier: MIT */
/* poll and select that tell of an end whose other side is gone as Linux does. wasi-libc's tell of the hang-up alone, which
 * hides that a write would not wait, and its select leaves such a descriptor out. */
#include <errno.h>
#include <poll.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <sys/time.h>
#include <unistd.h>
#include <wasi/api.h>
#include "internal.h"

static int is_socket(int fd) {
  __wasi_fdstat_t st;
  return !__wasi_fd_fdstat_get(fd, &st) && (st.fs_filetype == __WASI_FILETYPE_SOCKET_STREAM || st.fs_filetype == __WASI_FILETYPE_SOCKET_DGRAM);
}
static int writes(int fd) {
  __wasi_fdstat_t st;
  return !__wasi_fd_fdstat_get(fd, &st) && st.fs_rights_base & __WASI_RIGHTS_FD_WRITE;
}

static int told(int fd, const __wasi_event_t *event) {
  int gone = event->fd_readwrite.flags & __WASI_EVENTRWFLAGS_FD_READWRITE_HANGUP;
  if (event->error == EBADF) return POLLNVAL;
  /* The other side has broken the connection off */
  if (event->error == ECONNRESET) return (event->type == __WASI_EVENTTYPE_FD_READ ? POLLIN : POLLOUT) | POLLERR | POLLHUP;
  if (event->error == ENOTCONN) return event->type == __WASI_EVENTTYPE_FD_READ ? POLLHUP : POLLOUT | POLLHUP;
  if (event->type == __WASI_EVENTTYPE_FD_READ) {
    /* The end for writing, whose reader is gone */
    if (event->error) return POLLERR;
    return (gone ? POLLHUP : 0) | (!gone || event->fd_readwrite.nbytes || is_socket(fd) ? POLLIN : 0);
  }
  if (event->error == EPIPE) return writes(fd) ? POLLOUT | POLLERR : POLLHUP;
  return event->error ? POLLERR : POLLOUT | (gone ? POLLHUP : 0);
}

int ppoll(struct pollfd *fds, nfds_t n, const struct timespec *timeout, const sigset_t *mask) {
  __wasi_subscription_t few[8], *asks = few;
  __wasi_event_t heard[8], *events = heard;
  size_t count = 0, got = 0;
  int invalid = 0, rc = 0;
  if (timeout && (timeout->tv_sec < 0 || timeout->tv_nsec < 0 || timeout->tv_nsec > 999999999)) { errno = EINVAL; return -1; }
  if (n * 2 + 1 > sizeof few / sizeof *few) {
    asks = malloc((n * 2 + 1) * (sizeof *asks + sizeof *events));
    if (!asks) return -1;
    events = (void *)(asks + n * 2 + 1);
  }
  for (nfds_t i = 0; i < n; i++) {
    __wasi_fdstat_t st;
    fds[i].revents = 0;
    if (fds[i].fd < 0) continue;
    /* One that is asked for nothing can only be wrong */
    if (!(fds[i].events & (POLLIN | POLLOUT)) && __wasi_fd_fdstat_get(fds[i].fd, &st)) { fds[i].revents = POLLNVAL; invalid++; }
    for (int write = 0; write < 2; write++) {
      if (!(fds[i].events & (write ? POLLOUT : POLLIN))) continue;
      asks[count] = (__wasi_subscription_t){.userdata = i, .u.tag = write ? __WASI_EVENTTYPE_FD_WRITE : __WASI_EVENTTYPE_FD_READ};
      asks[count++].u.u.fd_read.file_descriptor = fds[i].fd;
    }
  }
  if (timeout || invalid) {
    uint64_t ns = invalid ? 0 : timeout->tv_sec > 9000000000 ? UINT64_MAX / 4 : (uint64_t)timeout->tv_sec * 1000000000 + timeout->tv_nsec;
    asks[count++] = (__wasi_subscription_t){.u = {.tag = __WASI_EVENTTYPE_CLOCK, .u.clock = {.id = __WASI_CLOCKID_MONOTONIC, .timeout = ns}}};
  }
  sigset_t saved;
  unsigned long before = __chronolog_signals_handled();
  if (mask) sigprocmask(SIG_SETMASK, mask, &saved);
  int error = 0;
  /* What the mask let through has come */
  if (mask && __chronolog_signals_handled() != before) error = EINTR;
  else if (count) error = __wasi_poll_oneoff(asks, events, count, &got);
  else { pause(); error = errno; }
  if (mask) sigprocmask(SIG_SETMASK, &saved, NULL);
  if (error) rc = -1;
  else {
    for (size_t i = 0; i < got; i++) {
      if (events[i].type != __WASI_EVENTTYPE_CLOCK) fds[events[i].userdata].revents |= told(fds[events[i].userdata].fd, &events[i]);
    }
    for (nfds_t i = 0; i < n; i++) rc += fds[i].revents != 0;
  }
  if (asks != few) free(asks);
  if (error) errno = error;
  return rc;
}

int poll(struct pollfd *fds, nfds_t n, int ms) {
  return ppoll(fds, n, ms < 0 ? NULL : &(struct timespec){.tv_sec = ms / 1000, .tv_nsec = ms % 1000 * 1000000}, NULL);
}

int pselect(int n, fd_set *restrict reads, fd_set *restrict writes, fd_set *restrict excepts, const struct timespec *restrict timeout, const sigset_t *restrict mask) {
  fd_set *sets[] = {reads, writes};
  size_t count = 0, room = (reads ? reads->__nfds : 0) + (writes ? writes->__nfds : 0);
  if (n < 0) { errno = EINVAL; return -1; }
  struct pollfd few[16], *all = room > sizeof few / sizeof *few ? malloc(room * sizeof *all) : few;
  if (!all) return -1;
  for (int s = 0; s < 2; s++)
    for (size_t i = 0; sets[s] && i < sets[s]->__nfds; i++)
      if (sets[s]->__fds[i] < n) all[count++] = (struct pollfd){.fd = sets[s]->__fds[i], .events = s ? POLLOUT : POLLIN};
  int rc = ppoll(all, count, timeout, mask), error = errno;
  for (size_t i = 0; rc > 0 && i < count; i++) if (all[i].revents & POLLNVAL) { rc = -1; error = EBADF; }
  if (rc >= 0) {
    for (int s = 0; s < 2; s++) if (sets[s]) FD_ZERO(sets[s]);
    /* Nothing has urgent data */
    if (excepts) FD_ZERO(excepts);
    rc = 0;
    for (size_t i = 0; i < count; i++) {
      int s = all[i].events == POLLOUT;
      if (!(all[i].revents & (s ? POLLOUT | POLLERR : POLLIN | POLLERR | POLLHUP))) continue;
      FD_SET(all[i].fd, sets[s]);
      rc++;
    }
  }
  if (all != few) free(all);
  errno = error;
  return rc;
}

int select(int n, fd_set *restrict reads, fd_set *restrict writes, fd_set *restrict excepts, struct timeval *restrict timeout) {
  if (!timeout) return pselect(n, reads, writes, excepts, NULL, NULL);
  if (timeout->tv_sec < 0 || timeout->tv_usec < 0) { errno = EINVAL; return -1; }
  struct timespec at = {.tv_sec = timeout->tv_sec + timeout->tv_usec / 1000000, .tv_nsec = timeout->tv_usec % 1000000 * 1000};
  return pselect(n, reads, writes, excepts, &at, NULL);
}
