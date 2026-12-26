/* SPDX-License-Identifier: MIT */
/* getrusage for the whole struct: wasi-libc's knows the first two fields only and would leave the
 * rest unset. Uses the process CPU clock (work done, excluding sleeps); what is not measured is 0. */
#include <errno.h>
#include <string.h>
#include <sys/resource.h>
#include <time.h>
#include <wasi/api.h>

int getrusage(int who, struct rusage *usage) {
  if (who != RUSAGE_SELF && who != RUSAGE_CHILDREN) { errno = EINVAL; return -1; }
  memset(usage, 0, sizeof *usage);
  if (who == RUSAGE_SELF) {
    __wasi_timestamp_t ns = 0;
    long long us = __wasi_clock_time_get(__WASI_CLOCKID_PROCESS_CPUTIME_ID, 1, &ns) == 0
      ? (long long)(ns / 1000)
      : (long long)clock() / (CLOCKS_PER_SEC / 1000000);
    usage->ru_utime = (struct timeval){ .tv_sec = us / 1000000, .tv_usec = us % 1000000 };
  }
  return 0;
}
