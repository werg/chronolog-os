/* SPDX-License-Identifier: MIT */
#include_next <poll.h>
#ifndef CHRONOLOG_POSIX_POLL_H
#define CHRONOLOG_POSIX_POLL_H
#include <signal.h>
#include <time.h>
#ifndef POLLPRI
#define POLLPRI 0x200
#endif
#ifndef POLLRDBAND
#define POLLRDBAND 0x400
#endif
#ifdef __cplusplus
extern "C" {
#endif
/* A name of its own: newer wasi-libcs have a ppoll, without the signal mask, and build poll on it. */
int ppoll(struct pollfd *, nfds_t, const struct timespec *, const sigset_t *) __asm__("__chronolog_ppoll");
#ifdef __cplusplus
}
#endif
#endif
