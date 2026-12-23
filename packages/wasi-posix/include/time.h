/* SPDX-License-Identifier: MIT */
/* The only time zone is UTC (timezone.c). */
#include_next <time.h>
#ifndef CHRONOLOG_POSIX_TIME_H
#define CHRONOLOG_POSIX_TIME_H
#ifdef __cplusplus
extern "C" {
#endif
void tzset(void);
extern char *tzname[2];
extern int daylight;
extern long timezone;
#ifdef __cplusplus
}
#endif
#endif
