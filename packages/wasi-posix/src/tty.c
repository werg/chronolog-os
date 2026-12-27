/* SPDX-License-Identifier: MIT */
/* The names of terminals, and pseudo-terminals: /dev/ptmx makes one, whose other side is /dev/pts/<n>. The job's own is
 * /dev/tty (opened by the runtime). */
#include <errno.h>
#include <fcntl.h>
#include <pty.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <unistd.h>
#include <utmp.h>
#include "internal.h"

static int name_of(int fd, char *buf, size_t size, int slave) {
  int32_t place[2];
  int rc = __chronolog_ext_tty_info(fd, place);
  if (rc) return rc;
  if (slave && !place[1]) return ENOTTY;
  char name[24];
  int length = place[0] < 0 ? snprintf(name, sizeof name, "/dev/tty") :
    place[1] && !slave ? snprintf(name, sizeof name, "/dev/ptmx") : snprintf(name, sizeof name, "/dev/pts/%d", (int)place[0]);
  if (size <= (size_t)length) return ERANGE;
  memcpy(buf, name, (size_t)length + 1);
  return 0;
}

int ttyname_r(int fd, char *buf, size_t size) { return name_of(fd, buf, size, 0); }

char *ttyname(int fd) {
  static char name[24];
  int rc = ttyname_r(fd, name, sizeof name);
  if (rc) { errno = rc; return NULL; }
  return name;
}

char *ctermid(char *s) {
  static char name[L_ctermid];
  return strcpy(s ? s : name, "/dev/tty");
}

int posix_openpt(int flags) { return open("/dev/ptmx", (flags & ~O_ACCMODE) | O_RDWR | O_NOCTTY); }
int getpt(void) { return posix_openpt(O_RDWR); }

/* The other side is anyone's to open from the beginning. */
static int is_master(int fd) {
  int32_t place[2];
  int rc = __chronolog_ext_tty_info(fd, place);
  if (rc || !place[1]) { errno = rc == EBADF ? EBADF : EINVAL; return -1; }
  return 0;
}
int grantpt(int fd) { return is_master(fd); }
int unlockpt(int fd) { return is_master(fd); }

int ptsname_r(int fd, char *buf, size_t size) {
  int rc = name_of(fd, buf, size, 1);
  if (rc) errno = rc;
  return rc;
}
char *ptsname(int fd) {
  static char name[24];
  return ptsname_r(fd, name, sizeof name) ? NULL : name;
}

int openpty(int *master, int *slave, char *name, const struct termios *mode, const struct winsize *size) {
  char path[24];
  int m = posix_openpt(O_RDWR), s = -1;
  if (m < 0) return -1;
  if (ptsname_r(m, path, sizeof path) || (s = open(path, O_RDWR | O_NOCTTY)) < 0) {
    int error = errno;
    close(m);
    errno = error;
    return -1;
  }
  if (mode) tcsetattr(s, TCSANOW, mode);
  if (size) ioctl(s, TIOCSWINSZ, size);
  if (name) strcpy(name, path);
  *master = m;
  *slave = s;
  return 0;
}

int login_tty(int fd) {
  setsid();
  if (ioctl(fd, TIOCSCTTY, 0) < 0) return -1;
  for (int i = 0; i < 3; i++) if (dup2(fd, i) < 0) return -1;
  if (fd > 2) close(fd);
  return 0;
}
