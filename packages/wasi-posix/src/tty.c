/* SPDX-License-Identifier: MIT */
/* The process's terminal is its controlling terminal, /dev/tty (opened by the runtime). */
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <termios.h>
#include <unistd.h>

int ttyname_r(int fd, char *buf, size_t size) {
  struct termios t;
  if (tcgetattr(fd, &t) < 0) return errno;
  if (size < sizeof "/dev/tty") return ERANGE;
  memcpy(buf, "/dev/tty", sizeof "/dev/tty");
  return 0;
}

char *ttyname(int fd) {
  static char name[16];
  int rc = ttyname_r(fd, name, sizeof name);
  if (rc) { errno = rc; return NULL; }
  return name;
}

char *ctermid(char *s) {
  static char name[L_ctermid];
  return strcpy(s ? s : name, "/dev/tty");
}
