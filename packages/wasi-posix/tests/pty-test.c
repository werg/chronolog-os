/* Pseudo-terminals and job control: prints on Linux what it prints here. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pty.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#include <utmp.h>

static volatile sig_atomic_t got;
static void on(int sig) { got = sig; }
/* What comes until `end` was in it, or nobody has the other side */
static void all(int fd, const char *end) {
  char buf[4096]; size_t n = 0; ssize_t r;
  while (n < sizeof buf - 1 && (r = read(fd, buf + n, sizeof buf - 1 - n)) > 0) { n += r; buf[n] = 0; if (end && strstr(buf, end)) break; }
  buf[n] = 0;
  for (size_t i = 0; i < n; i++) if (buf[i] == '\r') printf("\\r"); else if ((unsigned char)buf[i] < 32 && buf[i] != '\n') printf("^%c", buf[i] + 64); else putchar(buf[i]);
  printf("|\n"); fflush(stdout);
}
static void how(const char *what, int s) {
  printf("%s: %s %d\n", what, WIFSTOPPED(s) ? "stopped" : WIFCONTINUED(s) ? "continued" : WIFSIGNALED(s) ? "killed" : "exited",
    WIFSTOPPED(s) ? WSTOPSIG(s) : WIFCONTINUED(s) ? 0 : WIFSIGNALED(s) ? WTERMSIG(s) : WEXITSTATUS(s)); fflush(stdout);
}

int main(void) {
  int m, s, st; char name[64]; struct winsize ws = {24, 80, 0, 0}, back; struct termios t;
  printf("openpty %d\n", openpty(&m, &s, name, NULL, &ws));
  printf("%d %d %d %d\n", isatty(m), isatty(s), !strncmp(name, "/dev/pts/", 9), !strcmp(name, ptsname(m)));
  printf("ttyname %d, grantpt %d %d\n", !strcmp(name, ttyname(s)), grantpt(m), unlockpt(m));
  ioctl(s, TIOCGWINSZ, &back); printf("size %d %d\n", back.ws_row, back.ws_col);
  tcgetattr(s, &t); printf("echo %d canon %d\n", !!(t.c_lflag & ECHO), !!(t.c_lflag & ICANON));
  write(m, "ab\x7f" "c\n", 5); char line[32] = ""; ssize_t n = read(s, line, sizeof line); printf("line %zd %.*s", n, (int)n, line);
  write(s, "out\n", 4); fflush(stdout); all(m, "out\r\n");
  struct pollfd p = {m, POLLIN, 0}; printf("poll %d\n", poll(&p, 1, 0));
  cfmakeraw(&t); tcsetattr(s, TCSANOW, &t); write(m, "x", 1); n = read(s, line, 1); printf("raw %zd %c\n", n, line[0]);
  close(s); n = read(m, line, 1); printf("read after close %zd %d\n", n, errno == EIO); close(m); fflush(stdout);

  /* A session of its own on the terminal, that Ctrl-C and a size reach */
  int pid = forkpty(&m, NULL, NULL, &ws);
  if (!pid) {
    signal(SIGWINCH, on); struct winsize w;
    printf("tty %d leader %d front %d\n", isatty(0), getsid(0) == getpid(), tcgetpgrp(0) == getpgrp()); fflush(stdout);
    while (!got) pause();
    ioctl(0, TIOCGWINSZ, &w); printf("now %dx%d\n", w.ws_col, w.ws_row); fflush(stdout);
    for (;;) pause();
  }
  all(m, "front 1"); ws.ws_col = 100; ioctl(m, TIOCSWINSZ, &ws); all(m, "100x24");
  write(m, "\003", 1); waitpid(pid, &st, 0); how("ctrl-c", st); close(m);

  /* Stop and go on */
  pid = fork();
  if (!pid) { raise(SIGSTOP); _exit(7); }
  waitpid(pid, &st, WUNTRACED); how("child", st);
  printf("nothing new %d\n", waitpid(pid, &st, WUNTRACED | WNOHANG));
  kill(pid, SIGCONT); 
  waitpid(pid, &st, 0); how("child", st);

  /* What a shell does: a job in the front that Ctrl-Z stops, the background that may not read, fg */
  pid = forkpty(&m, NULL, NULL, &ws);
  if (!pid) {
    signal(SIGTTOU, SIG_IGN); signal(SIGTSTP, SIG_IGN);
    int job = fork();
    if (!job) {
      setpgid(0, 0); tcsetpgrp(0, getpid()); signal(SIGTTOU, SIG_DFL); signal(SIGTSTP, SIG_DFL);
      char b[16]; ssize_t r = read(0, b, sizeof b); printf("job read %.*s", (int)r, b); fflush(stdout); _exit(3);
    }
    setpgid(job, job); tcsetpgrp(0, job); printf("ready\n"); fflush(stdout);
    waitpid(-1, &st, WUNTRACED); how("job", st); tcsetpgrp(0, getpgrp());
    kill(-job, SIGCONT); waitpid(-job, &st, WUNTRACED); how("in background", st);
    tcsetpgrp(0, job); kill(-job, SIGCONT); printf("again\n"); fflush(stdout);
    waitpid(job, &st, WUNTRACED); how("job", st); tcsetpgrp(0, getpgrp()); _exit(0);
  }
  all(m, "ready"); write(m, "\032", 1); all(m, "again"); write(m, "hey\n", 4); all(m, NULL);
  waitpid(pid, &st, 0); how("shell", st);
  return 0;
}
