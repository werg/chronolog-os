/* SPDX-License-Identifier: MIT */
/* C11's threads.h, of which wasi-libc has a part, and what it leaves out of pthread.h: a scheduler has
 * nothing to choose where threads take turns, so the attributes for one are kept to their defaults. */
#ifdef _REENTRANT
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <semaphore.h>
#include <stdint.h>
#include <string.h>
#include <threads.h>

/* A semaphore with a name is for processes, which share no memory here. */
sem_t *sem_open(const char *name, int flags, ...) { (void)name, (void)flags; errno = ENOSYS; return SEM_FAILED; }
int sem_close(sem_t *s) { (void)s; errno = EINVAL; return -1; }
int sem_unlink(const char *name) { (void)name; errno = ENOSYS; return -1; }

static int answer(int rc) { return rc == 0 ? thrd_success : rc == EBUSY ? thrd_busy : rc == ETIMEDOUT ? thrd_timedout : thrd_error; }

int thrd_create(thrd_t *thread, thrd_start_t run, void *arg) {
  /* An int is returned as a pointer is, so both types of function are one here */
  int rc = pthread_create(thread, NULL, (void *(*)(void *))(void *)run, arg);
  return rc == EAGAIN ? thrd_nomem : answer(rc);
}
_Noreturn void thrd_exit(int result) { pthread_exit((void *)(intptr_t)result); }

void call_once(once_flag *flag, void (*run)(void)) { pthread_once(flag, run); }
int mtx_unlock(mtx_t *m) { return answer(pthread_mutex_unlock((pthread_mutex_t *)m)); }

int cnd_init(cnd_t *c) { return answer(pthread_cond_init((pthread_cond_t *)c, NULL)); }
void cnd_destroy(cnd_t *c) { (void)c; }
int cnd_signal(cnd_t *c) { return answer(pthread_cond_signal((pthread_cond_t *)c)); }
int cnd_broadcast(cnd_t *c) { return answer(pthread_cond_broadcast((pthread_cond_t *)c)); }
int cnd_wait(cnd_t *c, mtx_t *m) { return answer(pthread_cond_wait((pthread_cond_t *)c, (pthread_mutex_t *)m)); }
int cnd_timedwait(cnd_t *restrict c, mtx_t *restrict m, const struct timespec *restrict until) {
  return answer(pthread_cond_timedwait((pthread_cond_t *)c, (pthread_mutex_t *)m, until));
}

int tss_create(tss_t *key, tss_dtor_t end) { return answer(pthread_key_create(key, end)); }
void tss_delete(tss_t key) { pthread_key_delete(key); }
int tss_set(tss_t key, void *value) { return answer(pthread_setspecific(key, value)); }

int pthread_attr_setscope(pthread_attr_t *a, int scope) { (void)a; return scope == PTHREAD_SCOPE_SYSTEM ? 0 : scope == PTHREAD_SCOPE_PROCESS ? ENOTSUP : EINVAL; }
int pthread_attr_getscope(const pthread_attr_t *restrict a, int *restrict scope) { (void)a; *scope = PTHREAD_SCOPE_SYSTEM; return 0; }
int pthread_attr_setinheritsched(pthread_attr_t *a, int inherit) { (void)a; return (unsigned)inherit > 1 ? EINVAL : 0; }
int pthread_attr_getinheritsched(const pthread_attr_t *restrict a, int *restrict inherit) { (void)a; *inherit = PTHREAD_INHERIT_SCHED; return 0; }
int pthread_attr_setschedpolicy(pthread_attr_t *a, int policy) { (void)a; return policy == SCHED_OTHER ? 0 : ENOTSUP; }
int pthread_attr_getschedpolicy(const pthread_attr_t *restrict a, int *restrict policy) { (void)a; *policy = SCHED_OTHER; return 0; }
int pthread_mutexattr_setprioceiling(pthread_mutexattr_t *a, int ceiling) { (void)a, (void)ceiling; return ENOTSUP; }
int pthread_mutexattr_getprioceiling(const pthread_mutexattr_t *restrict a, int *restrict ceiling) { (void)a, (void)ceiling; return ENOTSUP; }
int pthread_getconcurrency(void) { return 0; }
int pthread_getaffinity_np(pthread_t t, size_t size, cpu_set_t *set) { (void)t; return sched_getaffinity(0, size, set) ? errno : 0; }
int pthread_setaffinity_np(pthread_t t, size_t size, const cpu_set_t *set) { (void)t; return sched_setaffinity(0, size, set) ? errno : 0; }

int pthread_setattr_default_np(const pthread_attr_t *a) {
  extern unsigned __default_stacksize;
  size_t size;
  int rc = pthread_attr_getstacksize(a, &size);
  if (!rc) __default_stacksize = (unsigned)size;
  return rc;
}
int pthread_getattr_default_np(pthread_attr_t *a) { return pthread_attr_init(a); }
#endif
