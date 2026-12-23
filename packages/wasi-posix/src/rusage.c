/* SPDX-License-Identifier: MIT */
/* getrusage for the whole struct: wasi-libc's knows the first two fields only and would leave the
 * rest unset. The clock is the wall clock, as in wasi-libc's; what is not measured is 0. */
#include <errno.h>
#include <string.h>
#include <sys/resource.h>
#include <time.h>

int getrusage(int who, struct rusage *usage) {
  if (who != RUSAGE_SELF && who != RUSAGE_CHILDREN) { errno = EINVAL; return -1; }
  memset(usage, 0, sizeof *usage);
  if (who == RUSAGE_SELF) {
    long long us = (long long)clock() / (CLOCKS_PER_SEC / 1000000);
    usage->ru_utime = (struct timeval){ .tv_sec = us / 1000000, .tv_usec = us % 1000000 };
  }
  return 0;
}
