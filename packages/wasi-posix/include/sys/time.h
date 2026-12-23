/* SPDX-License-Identifier: MIT */
#include_next <sys/time.h>
#ifndef CHRONOLOG_POSIX_SYS_TIME_H
#define CHRONOLOG_POSIX_SYS_TIME_H
#ifdef __cplusplus
extern "C" {
#endif
#define ITIMER_REAL 0
#define ITIMER_VIRTUAL 1
#define ITIMER_PROF 2
struct itimerval { struct timeval it_interval, it_value; };
int getitimer(int, struct itimerval *);
int setitimer(int, const struct itimerval *__restrict, struct itimerval *__restrict);
struct timezone;
int settimeofday(const struct timeval *, const struct timezone *);
int futimes(int, const struct timeval [2]);
int lutimes(const char *, const struct timeval [2]);
#ifdef __cplusplus
}
#endif
#endif
