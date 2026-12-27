/* SPDX-License-Identifier: MIT */
/* Signals in a program that never waits. Prints here what it prints on Linux. */
#include <stdio.h>
#include <signal.h>
#include <unistd.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <errno.h>
#include <sys/wait.h>
static volatile sig_atomic_t got; static void on(int s) { got = s; }
/* A program that never waits hears of a signal all the same, at its next read or write */
static int child(int how) {
  int ready[2]; pipe(ready); fflush(stdout); pid_t p = fork();
  if (!p) {
    if (how != 3) signal(SIGUSR1, on);
    if (how == 2) signal(SIGUSR1, SIG_IGN);
    write(ready[1], "x", 1);
    int n = open("/dev/null", O_WRONLY), z = open("/tmp/sig.txt", O_RDWR | O_CREAT, 0600); char c = 'y'; write(z, "abc", 3);
    long turns = how == 2 ? 1000 : 3000000;
    for (long i = 0; i < turns && !got; i++) if (how == 1) { lseek(z, 0, SEEK_SET); if (read(z, &c, 1) != 1) _exit(4); } else if (write(n, &c, 1) != 1) _exit(4);
    _exit(got == SIGUSR1 ? 5 : 6);
  }
  char c; read(ready[0], &c, 1); kill(p, SIGUSR1); int st; waitpid(p, &st, 0); close(ready[0]); close(ready[1]);
  return WIFSIGNALED(st) ? -WTERMSIG(st) : WEXITSTATUS(st);
}
int main(void) { printf("writes %d\n", child(0)); printf("reads %d\n", child(1)); printf("ignored %d\n", child(2)); printf("no handler %d\n", child(3) == -SIGUSR1); return 0; }
