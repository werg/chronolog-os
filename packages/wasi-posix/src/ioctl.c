/* SPDX-License-Identifier: MIT */
/* wasi-libc's ioctl (FIONREAD, FIONBIO) plus the terminal requests. */
#include <errno.h>
#include <stdarg.h>
#include <stdlib.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <unistd.h>
#include <wasi/api.h>
#include "internal.h"

static int fail(int error) {
  errno = error;
  return -1;
}

int ioctl(int fd, int request, ...) {
  va_list ap;
  va_start(ap, request);
  void *arg = va_arg(ap, void *);
  va_end(ap);
  switch (request) {
  case TCGETS:
    return tcgetattr(fd, arg);
  case TCSETS:
  case TCSETSW:
  case TCSETSF:
    return tcsetattr(fd, request - TCSETS, arg);
  case TIOCGWINSZ: {
    struct chronolog_tty tty;
    int rc = __chronolog_ext_tty_get(fd, &tty);
    if (rc) return fail(rc);
    struct winsize *ws = arg;
    ws->ws_row = tty.rows;
    ws->ws_col = tty.cols;
    ws->ws_xpixel = ws->ws_ypixel = 0;
    return 0;
  }
  case TIOCSWINSZ: {
    /* A pseudo-terminal's from either side. That of the job's terminal is its window's (proc-tree `resize`), and
     * can only be set to what it is. */
    const struct winsize *ws = arg;
    int rc = __chronolog_ext_tty_size_set(fd, ws->ws_col, ws->ws_row);
    struct chronolog_tty tty;
    if (rc == EPERM && !__chronolog_ext_tty_get(fd, &tty) && ws->ws_row == tty.rows && ws->ws_col == tty.cols) rc = 0;
    return rc ? fail(rc) : 0;
  }
  case TIOCSCTTY:
  case TIOCNOTTY: {
    int rc = __chronolog_ext_tty_control(fd, request == TIOCSCTTY);
    return rc ? fail(rc) : 0;
  }
  case (int)TIOCGPTN: {
    int32_t place[2];
    int rc = __chronolog_ext_tty_info(fd, place);
    if (rc || !place[1]) return fail(rc ? rc : ENOTTY);
    *(int *)arg = place[0];
    return 0;
  }
  case TIOCSPTLCK:
    return unlockpt(fd);
  case TCFLSH:
    return tcflush(fd, (int)(intptr_t)arg);
  case TIOCGPGRP: {
    pid_t pgrp = tcgetpgrp(fd);
    if (pgrp < 0) return -1;
    *(pid_t *)arg = pgrp;
    return 0;
  }
  case TIOCSPGRP:
    return tcsetpgrp(fd, *(const pid_t *)arg);
  case FIONREAD: {
    __wasi_subscription_t subs[2] = {
      {.u.tag = __WASI_EVENTTYPE_FD_READ, .u.u.fd_read.file_descriptor = fd},
      {.u.tag = __WASI_EVENTTYPE_CLOCK, .u.u.clock.id = __WASI_CLOCKID_MONOTONIC},
    };
    __wasi_event_t events[2];
    __wasi_size_t n;
    int rc = __wasi_poll_oneoff(subs, events, 2, &n);
    if (rc) return fail(rc);
    *(int *)arg = 0;
    for (__wasi_size_t i = 0; i < n; i++) {
      if (events[i].error) return fail(events[i].error);
      if (events[i].type == __WASI_EVENTTYPE_FD_READ) *(int *)arg = (int)events[i].fd_readwrite.nbytes;
    }
    return 0;
  }
  case FIONBIO: {
    __wasi_fdstat_t st;
    int rc = __wasi_fd_fdstat_get(fd, &st);
    if (rc) return fail(rc);
    if (*(const int *)arg) st.fs_flags |= __WASI_FDFLAGS_NONBLOCK;
    else st.fs_flags &= ~__WASI_FDFLAGS_NONBLOCK;
    rc = __wasi_fd_fdstat_set_flags(fd, st.fs_flags);
    return rc ? fail(rc) : 0;
  }
  default:
    return fail(EINVAL);
  }
}
