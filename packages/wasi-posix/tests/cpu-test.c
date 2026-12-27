/* SPDX-License-Identifier: MIT */
/* The timers and clocks of the time a process computes. What this prints is the same on Linux. */
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <fcntl.h>
#include <spawn.h>
static volatile sig_atomic_t prof, virt, xcpu, xfsz, alrm;
static void on(int s) { if (s == SIGPROF) prof++; else if (s == SIGVTALRM) virt++; else if (s == SIGXCPU) xcpu++; else if (s == SIGXFSZ) xfsz++; else alrm++; }
static volatile unsigned long sink;
static void burn(int ms) { /* pure work, no calls */
  for (int i = 0; i < ms; i++) for (unsigned long j = 0; j < 300000; j++) sink += j * j;
}
static int until(volatile sig_atomic_t *n, int want) { /* a program that also calls something */
  for (int i = 0; i < 4000 && *n < want; i++) { burn(1); getppid(); struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); }
  return *n >= want;
}
int main(int argc, char **argv) {
  if (argc > 1 && !strcmp(argv[1], "mask")) {
    sigset_t m; sigprocmask(SIG_SETMASK, NULL, &m);
    struct sigaction a; sigaction(SIGPIPE, NULL, &a);
    printf("%d %d %d\n", sigismember(&m, SIGUSR1), sigismember(&m, SIGUSR2), a.sa_handler == SIG_IGN); return 0;
  }
  int all[] = {SIGPROF, SIGVTALRM, SIGXCPU, SIGXFSZ, SIGALRM};
  for (int i = 0; i < 5; i++) signal(all[i], on);
  struct itimerval t = {{0, 20000}, {0, 20000}}, off = {0}, was;
  setitimer(ITIMER_PROF, &t, NULL); printf("prof %d ", until(&prof, 3));
  setitimer(ITIMER_PROF, &off, &was); printf("%d\n", was.it_interval.tv_usec >= 20000 && was.it_interval.tv_usec <= 24000);
  setitimer(ITIMER_VIRTUAL, &t, NULL); printf("virt %d\n", until(&virt, 3)); setitimer(ITIMER_VIRTUAL, &off, NULL);
  int before = prof; setitimer(ITIMER_PROF, &t, NULL); usleep(100000); printf("asleep %d\n", prof - before <= 1); setitimer(ITIMER_PROF, &off, NULL);
  setitimer(ITIMER_REAL, &(struct itimerval){{0, 0}, {0, 20000}}, NULL); printf("real %d\n", until(&alrm, 1));
  struct rlimit l = {10, RLIM_INFINITY}; setrlimit(RLIMIT_FSIZE, &l);
  int f = open("/tmp/limited", O_CREAT | O_RDWR | O_TRUNC, 0600);
  int a = write(f, "0123456789abc", 13), b = write(f, "x", 1); int e = errno;
  printf("fsize %d %d %d %d\n", a, b, e == EFBIG, (int)xfsz);
  l.rlim_cur = RLIM_INFINITY; printf("lift %d\n", setrlimit(RLIMIT_FSIZE, &l));
  l = (struct rlimit){20, 20}; setrlimit(RLIMIT_NOFILE, &l);
  int last = 0, d; while ((d = dup(f)) >= 0) last = d;
  printf("nofile %d %d ", last, errno == EMFILE); printf("%d\n", (l.rlim_max = 30, setrlimit(RLIMIT_NOFILE, &l)) < 0 && errno == EPERM);
  close(last); close(last - 1); close(last - 2); close(last - 3); close(last - 4); close(last - 5);
  fflush(stdout);
  sigset_t m; sigemptyset(&m); sigaddset(&m, SIGUSR1); sigprocmask(SIG_SETMASK, &m, NULL); signal(SIGPIPE, SIG_IGN);
  if (argc < 2 || !argv[1][0]) return 0;
  pid_t p = fork(); if (!p) { execv(argv[0], (char *[]){argv[0], "mask", NULL}); _exit(9); }
  int st; waitpid(p, &st, 0); printf("exec %d\n", WEXITSTATUS(st));
  return 0;
}
