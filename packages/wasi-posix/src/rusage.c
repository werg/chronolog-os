/* SPDX-License-Identifier: MIT */
/* getrusage, getrlimit and setrlimit.
 * getrusage fills the whole struct (wasi-libc's knows the first two fields only) using the process
 * CPU clock. getrlimit/setrlimit maintain per-process soft/hard limits with POSIX validation
 * (EINVAL on invalid resource or soft > hard, EPERM when raising a hard limit) and helpers for
 * RLIMIT_FSIZE, RLIMIT_NOFILE and RLIMIT_CPU enforcement. */
#include <errno.h>
#include <string.h>
#include <sys/resource.h>
#include <time.h>
#include <wasi/api.h>

enum { DEFINED_RLIMITS = RLIMIT_AS + 1 };

static struct rlimit rlimits[DEFINED_RLIMITS] = {
  [RLIMIT_CPU]     = { RLIM_INFINITY, RLIM_INFINITY },
  [RLIMIT_FSIZE]   = { RLIM_INFINITY, RLIM_INFINITY },
  [RLIMIT_DATA]    = { RLIM_INFINITY, RLIM_INFINITY },
  [RLIMIT_STACK]   = { 8ULL * 1024 * 1024, RLIM_INFINITY },
  [RLIMIT_CORE]    = { 0, 0 },
  [RLIMIT_RSS]     = { RLIM_INFINITY, RLIM_INFINITY },
  [RLIMIT_NPROC]   = { 4096, 4096 },
  [RLIMIT_NOFILE]  = { 1024, 1024 },
  [RLIMIT_MEMLOCK] = { RLIM_INFINITY, RLIM_INFINITY },
  [RLIMIT_AS]      = { RLIM_INFINITY, RLIM_INFINITY },
};

rlim_t __chronolog_rlimit_cur(int resource) {
  if (resource < 0 || resource >= DEFINED_RLIMITS) return RLIM_INFINITY;
  return rlimits[resource].rlim_cur;
}

rlim_t __chronolog_rlimit_max(int resource) {
  if (resource < 0 || resource >= DEFINED_RLIMITS) return RLIM_INFINITY;
  return rlimits[resource].rlim_max;
}

int getrlimit(int resource, struct rlimit *limit) {
  if (resource < 0 || resource >= DEFINED_RLIMITS) { errno = EINVAL; return -1; }
  if (!limit) { errno = EFAULT; return -1; }
  *limit = rlimits[resource];
  return 0;
}

int setrlimit(int resource, const struct rlimit *limit) {
  if (resource < 0 || resource >= DEFINED_RLIMITS) { errno = EINVAL; return -1; }
  if (!limit) { errno = EFAULT; return -1; }
  /* RLIM_INFINITY is ~0ULL (the maximum unsigned 64-bit value), so > handles infinity naturally. */
  if (limit->rlim_cur > limit->rlim_max) { errno = EINVAL; return -1; }
  if (limit->rlim_max > rlimits[resource].rlim_max) { errno = EPERM; return -1; }
  rlimits[resource] = *limit;
  return 0;
}

int getrusage(int who, struct rusage *usage) {
  if (who != RUSAGE_SELF && who != RUSAGE_CHILDREN) { errno = EINVAL; return -1; }
  memset(usage, 0, sizeof *usage);
  if (who == RUSAGE_SELF) {
    __wasi_timestamp_t ns = 0;
    long long us = __wasi_clock_time_get(__WASI_CLOCKID_PROCESS_CPUTIME_ID, 1, &ns) == 0
      ? (long long)(ns / 1000)
      : (long long)clock() / (CLOCKS_PER_SEC / 1000000);
    usage->ru_utime = (struct timeval){ .tv_sec = us / 1000000, .tv_usec = us % 1000000 };
    usage->ru_maxrss = __builtin_wasm_memory_size(0) * 64; /* KiB, of a memory that never shrinks */
  }
  return 0;
}
