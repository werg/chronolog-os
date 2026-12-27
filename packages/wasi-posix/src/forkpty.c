/* SPDX-License-Identifier: MIT */
/* Apart from tty.c: a program that forks is built for it. */
#include <errno.h>
#include <pty.h>
#include <unistd.h>
#include <utmp.h>

int forkpty(int *master, char *name, const struct termios *mode, const struct winsize *size) {
  int m, s;
  if (openpty(&m, &s, name, mode, size) < 0) return -1;
  pid_t child = fork();
  if (child) {
    int error = errno;
    close(s);
    if (child > 0) *master = m;
    else close(m);
    errno = error;
    return child;
  }
  close(m);
  if (login_tty(s)) _exit(1);
  return 0;
}
