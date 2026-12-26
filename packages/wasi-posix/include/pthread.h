/* SPDX-License-Identifier: MIT */
#include_next <pthread.h>
#ifndef CHRONOLOG_POSIX_PTHREAD_H
#define CHRONOLOG_POSIX_PTHREAD_H
#include <sched.h>
#include <signal.h>
#include <time.h>
#ifdef __cplusplus
extern "C" {
#endif
/* wasi-libc declares none of these for its threads. */
_Noreturn void pthread_exit(void *);
int pthread_cancel(pthread_t);
int pthread_kill(pthread_t, int);
int pthread_getcpuclockid(pthread_t, clockid_t *);
int pthread_atfork(void (*)(void), void (*)(void), void (*)(void));
int pthread_getschedparam(pthread_t, int *__restrict, struct sched_param *__restrict);
int pthread_setschedparam(pthread_t, int, const struct sched_param *);
#ifdef _GNU_SOURCE
int pthread_getaffinity_np(pthread_t, size_t, cpu_set_t *);
int pthread_setaffinity_np(pthread_t, size_t, const cpu_set_t *);
int pthread_getname_np(pthread_t, char *, size_t);
int pthread_setname_np(pthread_t, const char *);
#endif
#ifdef __cplusplus
}
#endif
#endif
