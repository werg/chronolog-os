/* SPDX-License-Identifier: MIT */
/* Terminal test program for libchronolog-posix under chronolog/proc-tree. It reports what the
 * terminal delivers in cooked and raw mode, its size, SIGWINCH and SIGINT; tests drive it with
 * stdin deliveries, `resize` and `signal`, and compare the transcript exactly. */
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <unistd.h>

static volatile int winch, intr;
static void on_winch(int sig) { (void)sig; winch++; }
static void on_int(int sig) { (void)sig; intr++; }

static void size(const char *when) {
  struct winsize ws;
  if (ioctl(1, TIOCGWINSZ, &ws) < 0) { printf("%s: TIOCGWINSZ errno=%d\n", when, errno); return; }
  printf("%s: %ux%u\n", when, ws.ws_col, ws.ws_row);
}

int main(void) {
  struct termios cooked, raw;
  setvbuf(stdout, NULL, _IONBF, 0);
  printf("isatty: %d %d %d\n", isatty(0), isatty(1), isatty(2));
  char name[32];
  printf("ttyname: %s\n", ttyname_r(0, name, sizeof name) == 0 ? name : "none");
  if (tcgetattr(0, &cooked) < 0) { printf("tcgetattr errno=%d\n", errno); return 1; }
  printf("cooked: ICANON=%d ECHO=%d ISIG=%d\n", !!(cooked.c_lflag & ICANON), !!(cooked.c_lflag & ECHO), !!(cooked.c_lflag & ISIG));
  size("size");
  signal(SIGWINCH, on_winch);
  struct sigaction sa = {0};
  sa.sa_handler = on_int;
  sigaction(SIGINT, &sa, NULL);

  char line[128];
  /* Canonical: the line arrives once complete, after erase processing. */
  if (!fgets(line, sizeof line, stdin)) return 2;
  printf("line: [%.*s]\n", (int)strcspn(line, "\n"), line);

  /* ^C in cooked mode: SIGINT, and read(2) answers EINTR (the handler has no SA_RESTART). */
  char buf[64];
  ssize_t n = read(0, buf, sizeof buf);
  printf("after ^C: n=%zd errno=%s intr=%d\n", n, n < 0 && errno == EINTR ? "EINTR" : "?", intr);

  raw = cooked;
  cfmakeraw(&raw);
  if (tcsetattr(0, TCSANOW, &raw) < 0) { printf("tcsetattr errno=%d\n", errno); return 1; }
  struct termios check;
  tcgetattr(0, &check);
  printf("raw: ICANON=%d ECHO=%d OPOST=%d\r\n", !!(check.c_lflag & ICANON), !!(check.c_lflag & ECHO), !!(check.c_oflag & OPOST));
  /* Raw: each key arrives without a newline; ^C is an ordinary byte. */
  for (int i = 0; i < 3; i++) {
    n = read(0, buf, 1);
    printf("key %d: n=%zd byte=0x%02x winch=%d\r\n", i, n, n == 1 ? (unsigned char)buf[0] : 0, winch);
    if (winch) { size("resized"); printf("\r"); }
  }
  tcsetattr(0, TCSAFLUSH, &cooked);
  printf("restored: ICANON=%d\n", !!(cooked.c_lflag & ICANON));
  if (!fgets(line, sizeof line, stdin)) { printf("eof\n"); return 0; }
  printf("line: [%.*s]\n", (int)strcspn(line, "\n"), line);
  return 0;
}
