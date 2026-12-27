/* SPDX-License-Identifier: MIT */
/* Process groups and sessions. What this prints is the same on Linux. */
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>
#define P(is) printf("%d ", (int)(is))
static volatile sig_atomic_t got;
static void on(int s) { got += s; }
static int ended(pid_t pid) { int st = -1; while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {} return WIFSIGNALED(st) ? 1000 + WTERMSIG(st) : WEXITSTATUS(st); }
/* The handler that restores the terminal and lets the signal end the process after all, as Node's */
static void once(int s, siginfo_t *i, void *u) { P(i->si_signo == s); raise(s); P(2); }
static void sleeps(void) { for (;;) pause(); }
int main(void) {
  setvbuf(stdout, NULL, _IONBF, 0);
  /* All of this in a group of its own, so that a shell that started it is not meant */
  if (getpgrp() != getpid()) setpgid(0, 0);
  pid_t me = getpid();
  P(getpgrp() == me); P(getpgid(0) == me); P(getpgid(me) == me); P(getsid(0) == getsid(me)); printf("\n");
  int ready[2]; char c; pipe(ready);
  pid_t a = fork(); if (!a) { setpgid(0, 0); write(ready[1], "x", 1); sleeps(); }
  read(ready[0], &c, 1);
  pid_t b = fork(); if (!b) { setpgid(0, a); write(ready[1], "x", 1); sleeps(); }
  read(ready[0], &c, 1);
  P(getpgid(a) == a); P(getpgid(b) == a); P(getsid(b) == getsid(0));
  P(setpgid(a, 99999) < 0 && errno == EPERM); P(setpgid(0, -5) < 0 && errno == EINVAL); P(getpgid(99999) < 0 && errno == ESRCH);
  P(killpg(a, 0)); P(killpg(a, SIGTERM)); P(ended(a)); P(ended(b)); P(killpg(a, SIGTERM) < 0 && errno == ESRCH); printf("\n");
  /* Its own group, and itself before kill is through */
  signal(SIGUSR1, on);
  a = fork(); if (!a) { write(ready[1], "x", 1); while (!got) pause(); _exit(got == SIGUSR1); }
  read(ready[0], &c, 1);
  kill(0, SIGUSR1); P(got == SIGUSR1); P(ended(a));
  got = 0; killpg(getpgrp(), SIGUSR1); P(got == SIGUSR1); printf("\n");
  a = fork(); if (!a) { pid_t s = setsid(); _exit(s == getpid() && getsid(0) == s && getpgrp() == s ? setsid() < 0 && errno == EPERM ? 5 : 6 : 7); }
  P(ended(a));
  P(setsid() < 0 && errno == EPERM);
  /* posix_spawn in a group, and in a session */
  extern char **environ;
  posix_spawnattr_t at; posix_spawnattr_init(&at); posix_spawnattr_setflags(&at, POSIX_SPAWN_SETPGROUP); posix_spawnattr_setpgroup(&at, 99999);
  char *argv[] = {"true", NULL};
  P(posix_spawn(&b, "/bin/true", NULL, &at, argv, environ) == EPERM);
  printf("\n");
  /* No terminal */
  int n = open("/dev/null", O_RDONLY); P(tcgetpgrp(n) < 0 && errno == ENOTTY); P(tcsetpgrp(n, me) < 0 && errno == ENOTTY); printf("\n");
  /* A shell's job: the group ends with the one that leads it */
  a = fork(); if (!a) { setpgid(0, 0); if (!fork()) sleeps(); kill(0, SIGKILL); _exit(1); }
  P(ended(a)); printf("\n");
  /* A handler for one time, which raises its signal again: that ends the process when the handler returns */
  a = fork(); if (!a) { struct sigaction act = {.sa_flags = SA_SIGINFO | SA_RESETHAND}; act.sa_sigaction = once; sigfillset(&act.sa_mask); sigaction(SIGTERM, &act, NULL); kill(getpid(), SIGTERM); P(3); _exit(0); }
  P(ended(a)); printf("\n");
  return 0;
}
