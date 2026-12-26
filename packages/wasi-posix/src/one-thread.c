/* SPDX-License-Identifier: MIT */
/* What wasi-libc has of threads only for programs built with them, for the others: one thread and its semaphores. */
#ifndef _REENTRANT
#include <errno.h>
#include <limits.h>
#include <pthread.h>
#include <semaphore.h>
#include <signal.h>
#include <string.h>
#include <time.h>

static int fail(int error) { errno = error; return -1; }

int sem_init(sem_t *sem, int shared, unsigned value) {
  if (value > SEM_VALUE_MAX) return fail(EINVAL);
  if (shared) return fail(ENOSYS);
  memset(sem, 0, sizeof *sem);
  sem->__val[0] = (int)value;
  return 0;
}
int sem_destroy(sem_t *sem) { (void)sem; return 0; }
int sem_getvalue(sem_t *restrict sem, int *restrict value) { *value = sem->__val[0]; return 0; }
int sem_post(sem_t *sem) {
  if (sem->__val[0] == SEM_VALUE_MAX) return fail(EOVERFLOW);
  sem->__val[0]++;
  return 0;
}
int sem_trywait(sem_t *sem) {
  if (!sem->__val[0]) return fail(EAGAIN);
  sem->__val[0]--;
  return 0;
}
/* Only a signal's handler could post while this waits: without one to come, sigsuspend says EDEADLK. */
int sem_wait(sem_t *sem) {
  sigset_t mask;
  sigprocmask(SIG_SETMASK, NULL, &mask);
  while (sem_trywait(sem)) if (sigsuspend(&mask) && errno != EINTR) return -1;
  return 0;
}
int sem_timedwait(sem_t *restrict sem, const struct timespec *restrict until) {
  while (sem_trywait(sem)) {
    if (until->tv_nsec < 0 || until->tv_nsec >= 1000000000) return fail(EINVAL);
    int error = clock_nanosleep(CLOCK_REALTIME, TIMER_ABSTIME, until, NULL);
    if (error != EINTR) return sem_trywait(sem) ? fail(error ? error : ETIMEDOUT) : 0;
  }
  return 0;
}

/* A thread's name is seen nowhere here. */
int pthread_setname_np(pthread_t thread, const char *name) { (void)thread; return strlen(name) < 16 ? 0 : ERANGE; }
#endif
