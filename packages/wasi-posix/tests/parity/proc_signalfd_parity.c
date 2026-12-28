/* SPDX-License-Identifier: MIT */
/* Real compiled C parity test: signalfd + /proc/self/cmdline + /proc/self/fd + /proc/uptime. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/signalfd.h>
#include <unistd.h>

int main(void) {
  /* 1. signalfd delivery of blocked SIGUSR1 */
  sigset_t mask;
  sigemptyset(&mask);
  sigaddset(&mask, SIGUSR1);
  if (sigprocmask(SIG_BLOCK, &mask, NULL) != 0) {
    printf("sigprocmask failed errno=%d\n", errno);
    return 1;
  }
  int sfd = signalfd(-1, &mask, SFD_NONBLOCK | SFD_CLOEXEC);
  if (sfd < 0) {
    printf("signalfd failed errno=%d\n", errno);
    return 1;
  }
  struct signalfd_siginfo info;
  memset(&info, 0, sizeof(info));
  ssize_t n = read(sfd, &info, sizeof(info));
  printf("sfd_empty=%zd eagain=%d\n", n, (n < 0 && errno == EAGAIN) ? 1 : 0);

  kill(getpid(), SIGUSR1);
  n = read(sfd, &info, sizeof(info));
  printf("sfd_got=%zd signo_matches_usr1=%d\n", n, (n == (ssize_t)sizeof(info) && info.ssi_signo == (uint32_t)SIGUSR1) ? 1 : 0);
  close(sfd);

  /* 2. /proc/self/cmdline exists and is non-empty */
  int cfd = open("/proc/self/cmdline", O_RDONLY);
  char buf[256];
  ssize_t cn = cfd >= 0 ? read(cfd, buf, sizeof(buf) - 1) : -1;
  if (cfd >= 0) close(cfd);
  printf("proc_cmdline_ok=%d\n", cn > 0 ? 1 : 0);

  /* 3. /proc/uptime exists and contains two numbers */
  int ufd = open("/proc/uptime", O_RDONLY);
  ssize_t un = ufd >= 0 ? read(ufd, buf, sizeof(buf) - 1) : -1;
  if (ufd >= 0) close(ufd);
  if (un > 0) buf[un] = '\0';
  printf("proc_uptime_ok=%d\n", (un > 3 && strchr(buf, '.') != NULL) ? 1 : 0);

  /* 4. /proc/self/status contains Pid: */
  int stfd = open("/proc/self/status", O_RDONLY);
  char stbuf[1024];
  ssize_t stn = stfd >= 0 ? read(stfd, stbuf, sizeof(stbuf) - 1) : -1;
  if (stfd >= 0) close(stfd);
  if (stn > 0) stbuf[stn] = '\0';
  printf("proc_status_has_pid=%d\n", (stn > 0 && strstr(stbuf, "Pid:") != NULL) ? 1 : 0);

  return 0;
}
