/* SPDX-License-Identifier: MIT */
/* The only time zone is UTC (timezone.c). CPU clocks and POSIX timers (timers.c). */
#include_next <time.h>
#ifndef CHRONOLOG_POSIX_TIME_H
#define CHRONOLOG_POSIX_TIME_H
#include <sys/types.h>
#ifdef __cplusplus
extern "C" {
#endif
#ifndef CLOCK_PROCESS_CPUTIME_ID
extern const struct __clockid _CLOCK_PROCESS_CPUTIME_ID;
#define CLOCK_PROCESS_CPUTIME_ID (&_CLOCK_PROCESS_CPUTIME_ID)
#endif
#ifndef CLOCK_THREAD_CPUTIME_ID
extern const struct __clockid _CLOCK_THREAD_CPUTIME_ID;
#define CLOCK_THREAD_CPUTIME_ID (&_CLOCK_THREAD_CPUTIME_ID)
#endif
struct sigevent;
int timer_create(clockid_t, struct sigevent *__restrict, timer_t *__restrict);
int timer_delete(timer_t);
int timer_settime(timer_t, int, const struct itimerspec *__restrict, struct itimerspec *__restrict);
int timer_gettime(timer_t, struct itimerspec *);
int timer_getoverrun(timer_t);
int clock_getcpuclockid(pid_t, clockid_t *);
void tzset(void);
extern char *tzname[2];
extern int daylight;
extern long timezone;
#ifdef __cplusplus
}
#endif
#endif
