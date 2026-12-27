/* SPDX-License-Identifier: MIT */
/* chronolog-posix: pseudo-terminals (tty.c, forkpty.c). */
#ifndef CHRONOLOG_POSIX_PTY_H
#define CHRONOLOG_POSIX_PTY_H
#include <sys/ioctl.h>
#include <sys/types.h>
#include <termios.h>
#ifdef __cplusplus
extern "C" {
#endif
int openpty(int *, int *, char *, const struct termios *, const struct winsize *);
int forkpty(int *, char *, const struct termios *, const struct winsize *);
#ifdef __cplusplus
}
#endif
#endif
