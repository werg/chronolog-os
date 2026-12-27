/* SPDX-License-Identifier: MIT */
/* Terminal attributes, kept by the host terminal (wasi_ext tty_get/tty_set): the mode changes
 * how the host processes input (canonical lines, echo, ISIG) and output (OPOST/ONLCR). */
#include <errno.h>
#include <string.h>
#include <termios.h>
#include <unistd.h>
#include "internal.h"

static int fail(int error) {
  errno = error;
  return -1;
}

int tcgetattr(int fd, struct termios *t) {
  struct chronolog_tty tty;
  int rc = __chronolog_ext_tty_get(fd, &tty);
  if (rc) return fail(rc);
  memset(t, 0, sizeof *t);
  t->c_iflag = tty.iflag;
  t->c_oflag = tty.oflag;
  t->c_cflag = tty.cflag;
  t->c_lflag = tty.lflag;
  memcpy(t->c_cc, tty.cc, NCCS);
  t->__c_ispeed = t->__c_ospeed = tty.cflag & CBAUD;
  return 0;
}

int tcsetattr(int fd, int action, const struct termios *t) {
  if (action < TCSANOW || action > TCSAFLUSH) return fail(EINVAL);
  struct chronolog_tty tty = {.iflag = t->c_iflag, .oflag = t->c_oflag, .cflag = t->c_cflag, .lflag = t->c_lflag};
  memcpy(tty.cc, t->c_cc, NCCS);
  int rc;
  /* From the background this stops the process (SIGTTOU), which does it when it goes on */
  while ((rc = __chronolog_ext_tty_set(fd, action, &tty)) == EINTR) __chronolog_signals_dispatch();
  return rc ? fail(rc) : 0;
}

void cfmakeraw(struct termios *t) {
  t->c_iflag &= ~(IGNBRK | BRKINT | PARMRK | ISTRIP | INLCR | IGNCR | ICRNL | IXON);
  t->c_oflag &= ~OPOST;
  t->c_lflag &= ~(ECHO | ECHONL | ICANON | ISIG | IEXTEN);
  t->c_cflag &= ~(CSIZE | PARENB);
  t->c_cflag |= CS8;
  t->c_cc[VMIN] = 1;
  t->c_cc[VTIME] = 0;
}

speed_t cfgetospeed(const struct termios *t) { return t->c_cflag & CBAUD; }
speed_t cfgetispeed(const struct termios *t) { return cfgetospeed(t); }

int cfsetospeed(struct termios *t, speed_t speed) {
  if (speed & ~CBAUD) return fail(EINVAL);
  t->c_cflag = (t->c_cflag & ~CBAUD) | speed;
  t->__c_ospeed = speed;
  return 0;
}

int cfsetispeed(struct termios *t, speed_t speed) { return speed ? cfsetospeed(t, speed) : 0; }
int cfsetspeed(struct termios *t, speed_t speed) { return cfsetospeed(t, speed); }

/* Output is never queued: a write reaches the terminal before it returns. */
int tcdrain(int fd) {
  struct termios t;
  return tcgetattr(fd, &t);
}

int tcflush(int fd, int queue) {
  struct termios t;
  if (queue < TCIFLUSH || queue > TCIOFLUSH) return fail(EINVAL);
  if (tcgetattr(fd, &t) < 0) return -1;
  return queue == TCOFLUSH ? 0 : tcsetattr(fd, TCSAFLUSH, &t);
}

/* Flow control (XON/XOFF) and breaks belong to serial lines; the host terminal has neither. */
int tcflow(int fd, int action) {
  struct termios t;
  if (tcgetattr(fd, &t) < 0) return -1;
  return action < TCOOFF || action > TCION ? fail(EINVAL) : fail(ENOTSUP);
}

int tcsendbreak(int fd, int duration) {
  struct termios t;
  (void)duration;
  return tcgetattr(fd, &t) < 0 ? -1 : 0;
}

/* Its signals go to one group of the session whose terminal it is. */
pid_t tcgetpgrp(int fd) {
  int32_t group;
  int rc = __chronolog_ext_tty_group(fd, &group);
  return rc ? fail(rc) : group;
}

int tcsetpgrp(int fd, pid_t pgrp) {
  int rc;
  while ((rc = __chronolog_ext_tty_set_group(fd, pgrp)) == EINTR) __chronolog_signals_dispatch();
  return rc ? fail(rc) : 0;
}

pid_t tcgetsid(int fd) { return tcgetpgrp(fd) < 0 ? -1 : getsid(0); }
