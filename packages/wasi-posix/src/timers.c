/* SPDX-License-Identifier: MIT */
/* CPU clocks, interval timers (ITIMER_REAL, ITIMER_VIRTUAL, ITIMER_PROF), alarm/ualarm, and
 * POSIX per-process timers (timer_create/settime/gettime/delete/getoverrun).
 * A single detached background thread wakes for whichever timer is due soonest (when built with
 * threads). CPU timers are also checked synchronously on timer/signal queries so busy loops see
 * SIGVTALRM/SIGPROF promptly without waiting for a syscall. */
#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
#include <wasi/api.h>
#include "internal.h"
#include "threads.h"

#define W __attribute__((weak))
W rlim_t __chronolog_rlimit_cur(int resource);
W rlim_t __chronolog_rlimit_max(int resource);

struct __clockid { __wasi_clockid_t id; };
const struct __clockid _CLOCK_PROCESS_CPUTIME_ID = { __WASI_CLOCKID_PROCESS_CPUTIME_ID };
const struct __clockid _CLOCK_THREAD_CPUTIME_ID = { __WASI_CLOCKID_THREAD_CPUTIME_ID };

enum { SECOND = 1000000000, MAX_POSIX_TIMERS = 32 };

static int fail(int error) { errno = error; return -1; }

W int clock_getcpuclockid(pid_t pid, clockid_t *clock_id) {
  if (pid < 0) return ESRCH;
  if (pid != 0 && pid != getpid()) return ESRCH;
  *clock_id = CLOCK_PROCESS_CPUTIME_ID;
  return 0;
}

#ifdef _REENTRANT
static int any_active(void);
static volatile int timer_signals_queued;
void __chronolog_timers_check(void);
void __chronolog_timers_drained(void) { timer_signals_queued = 0; }
#endif

W int clock_gettime(clockid_t clock_id, struct timespec *tp) {
  if (!clock_id || !tp) return fail(EINVAL);
  __wasi_timestamp_t ns = 0;
  __wasi_errno_t err = __wasi_clock_time_get(clock_id->id, 1, &ns);
  if (err != 0) return fail(err == __WASI_ERRNO_INVAL ? EINVAL : err);
  tp->tv_sec = (time_t)(ns / SECOND);
  tp->tv_nsec = (long)(ns % SECOND);
#ifdef _REENTRANT
  /* Never dispatch from the timer helper thread (futex.c calls clock_gettime there).
   * Drain both host-queued timer signals and any newly due timers so nothing lingers stale. */
  if (!__chronolog_signals_is_apart() && (any_active() || timer_signals_queued)) {
    __chronolog_signals_dispatch();
  }
#endif
  return 0;
}

#ifdef _REENTRANT
static int64_t clock_now(__wasi_clockid_t id) {
  __wasi_timestamp_t ns = 0;
  if (__wasi_clock_time_get(id, 1, &ns) != 0) return 0;
  return ns > (uint64_t)(INT64_MAX / 2) ? INT64_MAX / 2 : (int64_t)ns;
}

static int64_t tv_to_ns(struct timeval t) {
  int64_t n;
  return __builtin_mul_overflow(t.tv_sec, (int64_t)SECOND, &n) || n > INT64_MAX / 2 ? INT64_MAX / 2 : n + t.tv_usec * 1000;
}

static struct timeval ns_to_tv(int64_t n) {
  n = (n + 999) / 1000;
  return (struct timeval){ .tv_sec = n / 1000000, .tv_usec = n % 1000000 };
}

static int64_t ts_to_ns(struct timespec t) {
  int64_t n;
  return __builtin_mul_overflow(t.tv_sec, (int64_t)SECOND, &n) || n > INT64_MAX / 2 ? INT64_MAX / 2 : n + t.tv_nsec;
}

static struct timespec ns_to_ts(int64_t n) {
  if (n < 0) n = 0;
  return (struct timespec){ .tv_sec = (time_t)(n / SECOND), .tv_nsec = (long)(n % SECOND) };
}

static int valid_ts(struct timespec t) {
  return t.tv_sec >= 0 && t.tv_nsec >= 0 && t.tv_nsec < SECOND;
}

struct itimer_slot {
  __wasi_clockid_t clock;
  int sig;
  int64_t due;
  int64_t every;
};

struct posix_timer {
  int in_use;
  __wasi_clockid_t clock;
  int notify;
  int sig;
  void (*notify_fn)(union sigval);
  union sigval val;
  int64_t due;
  int64_t every;
  int overrun;
};

static struct itimer_slot itimers[3] = {
  [ITIMER_REAL]    = { __WASI_CLOCKID_MONOTONIC,          SIGALRM,   0, 0 },
  [ITIMER_VIRTUAL] = { __WASI_CLOCKID_PROCESS_CPUTIME_ID, SIGVTALRM, 0, 0 },
  [ITIMER_PROF]    = { __WASI_CLOCKID_PROCESS_CPUTIME_ID, SIGPROF,   0, 0 },
};
static struct posix_timer ptimers[MAX_POSIX_TIMERS];

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed;
static int waits;

static int any_active(void) {
  for (int i = 0; i < 3; i++) if (itimers[i].due) return 1;
  for (int i = 0; i < MAX_POSIX_TIMERS; i++) if (ptimers[i].in_use && ptimers[i].due) return 1;
  return 0;
}

/* Fire any due timers while holding `lock`. Returns count of signals queued and fills `sigs` (up to 36). */
static int collect_due(int sigs[36], void (*fns[MAX_POSIX_TIMERS])(union sigval), union sigval vals[MAX_POSIX_TIMERS], int *fn_count, int64_t *min_wait_ns) {
  int n = 0;
  int nf = 0;
  int64_t best = INT64_MAX;
  for (int i = 0; i < 3; i++) {
    if (!itimers[i].due) continue;
    int64_t now = clock_now(itimers[i].clock);
    if (now >= itimers[i].due) {
      int64_t at = itimers[i].due;
      itimers[i].due = itimers[i].every ? at + itimers[i].every * ((now - at) / itimers[i].every + 1) : 0;
      sigs[n++] = itimers[i].sig;
    }
    if (itimers[i].due) {
      int64_t left = itimers[i].due - now;
      if (left < 1) left = 1;
      if (left < best) best = left;
    }
  }
  for (int i = 0; i < MAX_POSIX_TIMERS; i++) {
    struct posix_timer *pt = &ptimers[i];
    if (!pt->in_use || !pt->due) continue;
    int64_t now = clock_now(pt->clock);
    if (now >= pt->due) {
      int64_t at = pt->due;
      if (pt->every) {
        int64_t missed = (now - at) / pt->every;
        pt->overrun = missed > INT_MAX ? INT_MAX : (int)missed;
        pt->due = at + pt->every * (missed + 1);
      } else {
        pt->overrun = 0;
        pt->due = 0;
      }
      if (pt->notify == SIGEV_SIGNAL && pt->sig > 0) sigs[n++] = pt->sig;
      else if (pt->notify == SIGEV_THREAD && pt->notify_fn) {
        fns[nf] = pt->notify_fn;
        vals[nf] = pt->val;
        nf++;
      }
    }
    if (pt->due) {
      int64_t left = pt->due - now;
      if (left < 1) left = 1;
      if (left < best) best = left;
    }
  }
  if (fn_count) *fn_count = nf;
  if (min_wait_ns) *min_wait_ns = best;
  return n;
}

static void *wait_for_it(void *arg) {
  __chronolog_signals_apart();
  pthread_setname_np(pthread_self(), "timer");
  pthread_mutex_lock(&lock);
  while (any_active()) {
    int sigs[36];
    void (*fns[MAX_POSIX_TIMERS])(union sigval);
    union sigval vals[MAX_POSIX_TIMERS];
    int nf = 0;
    int64_t wait_ns = INT64_MAX;
    int ns = collect_due(sigs, fns, vals, &nf, &wait_ns);
    if (ns > 0 || nf > 0) {
      if (ns > 0) timer_signals_queued = 1;
      pthread_mutex_unlock(&lock);
      for (int i = 0; i < ns; i++) __chronolog_signals_timer(sigs[i]);
      for (int i = 0; i < nf; i++) fns[i](vals[i]);
      pthread_mutex_lock(&lock);
      continue;
    }
    if (wait_ns < INT64_MAX) {
      int64_t at = clock_now(__WASI_CLOCKID_MONOTONIC) + wait_ns;
      struct timespec until = { .tv_sec = (time_t)(at / SECOND), .tv_nsec = (long)(at % SECOND) };
      pthread_cond_timedwait(&changed, &lock, &until);
    }
  }
  waits = 0;
  pthread_mutex_unlock(&lock);
  return arg;
}

/* Start the timer's thread if there is none. Caller holds `lock`. */
static int begin(void) {
  if (waits) return 0;
  pthread_t t;
  pthread_attr_t a;
  pthread_condattr_t c;
  pthread_condattr_init(&c);
  pthread_condattr_setclock(&c, CLOCK_MONOTONIC);
  pthread_cond_init(&changed, &c);
  pthread_attr_init(&a);
  pthread_attr_setstacksize(&a, 64 << 10);
  pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
  int rc = pthread_create(&t, &a, wait_for_it, NULL);
  waits = !rc;
  return rc;
}

/* Synchronous check called from signal dispatch so busy CPU loops see due timers and RLIMIT_CPU promptly. */
void __chronolog_timers_check(void) {
  if (__chronolog_rlimit_cur) {
    static uint64_t last_cpu_warn;
    rlim_t soft = __chronolog_rlimit_cur(RLIMIT_CPU);
    rlim_t hard = __chronolog_rlimit_max ? __chronolog_rlimit_max(RLIMIT_CPU) : RLIM_INFINITY;
    if (soft != RLIM_INFINITY || hard != RLIM_INFINITY) {
      uint64_t secs = (uint64_t)clock_now(__WASI_CLOCKID_PROCESS_CPUTIME_ID) / SECOND;
      if (hard != RLIM_INFINITY && secs >= hard) raise(SIGKILL);
      if (soft != RLIM_INFINITY && secs >= soft && secs > last_cpu_warn) {
        last_cpu_warn = secs;
        raise(SIGXCPU);
      }
    }
  }
  if (!any_active()) return;
  if (pthread_mutex_trylock(&lock) != 0) return;
  int sigs[36];
  void (*fns[MAX_POSIX_TIMERS])(union sigval);
  union sigval vals[MAX_POSIX_TIMERS];
  int nf = 0;
  int ns = collect_due(sigs, fns, vals, &nf, NULL);
  pthread_mutex_unlock(&lock);
  for (int i = 0; i < ns; i++) raise(sigs[i]);
  for (int i = 0; i < nf; i++) fns[i](vals[i]);
}

/* fork's child has no timers */
void __chronolog_timers_none(void) {
  for (int i = 0; i < 3; i++) itimers[i].due = itimers[i].every = 0;
  memset(ptimers, 0, sizeof ptimers);
  waits = 0;
  timer_signals_queued = 0;
  pthread_mutex_init(&lock, NULL);
}

static void read_itimer_locked(int which, struct itimerval *is) {
  memset(is, 0, sizeof *is);
  struct itimer_slot *s = &itimers[which];
  if (s->due) {
    int64_t left = s->due - clock_now(s->clock);
    is->it_value = ns_to_tv(left > 0 ? left : 1);
    is->it_interval = ns_to_tv(s->every);
  }
}

W int getitimer(int which, struct itimerval *is) {
  if (which < ITIMER_REAL || which > ITIMER_PROF) return fail(EINVAL);
  if (!__chronolog_signals_is_apart() && (any_active() || timer_signals_queued)) {
    __chronolog_signals_dispatch();
  }
  pthread_mutex_lock(&lock);
  read_itimer_locked(which, is);
  pthread_mutex_unlock(&lock);
  return 0;
}

W int setitimer(int which, const struct itimerval *restrict next, struct itimerval *restrict old) {
  if (which < ITIMER_REAL || which > ITIMER_PROF) return fail(EINVAL);
  if (next->it_value.tv_sec < 0 || next->it_value.tv_usec < 0 || next->it_value.tv_usec > 999999 ||
      next->it_interval.tv_sec < 0 || next->it_interval.tv_usec < 0 || next->it_interval.tv_usec > 999999) return fail(EINVAL);
  struct itimerval was;
  int64_t in = tv_to_ns(next->it_value);
  pthread_mutex_lock(&lock);
  read_itimer_locked(which, &was);
  int rc = in ? begin() : 0;
  if (!rc) {
    struct itimer_slot *s = &itimers[which];
    s->due = in ? clock_now(s->clock) + in : 0;
    s->every = in ? tv_to_ns(next->it_interval) : 0;
    if (waits) pthread_cond_signal(&changed);
  }
  pthread_mutex_unlock(&lock);
  if (rc) return fail(rc);
  if (old) *old = was;
  return 0;
}

W int timer_create(clockid_t clockid, struct sigevent *restrict evp, timer_t *restrict timerid) {
  if (!clockid || !timerid) return fail(EINVAL);
  __wasi_clockid_t cid = clockid->id;
  if (cid > __WASI_CLOCKID_THREAD_CPUTIME_ID) return fail(EINVAL);
  int notify = evp ? evp->sigev_notify : SIGEV_SIGNAL;
  if (notify != SIGEV_NONE && notify != SIGEV_SIGNAL && notify != SIGEV_THREAD) return fail(EINVAL);
  int sig = evp ? evp->sigev_signo : SIGALRM;
  if (notify == SIGEV_SIGNAL && (sig < 1 || sig > 64)) return fail(EINVAL);
  pthread_mutex_lock(&lock);
  int idx = -1;
  for (int i = 0; i < MAX_POSIX_TIMERS; i++) {
    if (!ptimers[i].in_use) { idx = i; break; }
  }
  if (idx < 0) {
    pthread_mutex_unlock(&lock);
    return fail(EAGAIN);
  }
  ptimers[idx] = (struct posix_timer){
    .in_use = 1,
    .clock = cid,
    .notify = notify,
    .sig = sig,
    .notify_fn = evp ? evp->sigev_notify_function : NULL,
    .val = evp ? evp->sigev_value : (union sigval){ .sival_int = idx },
    .due = 0,
    .every = 0,
    .overrun = 0,
  };
  pthread_mutex_unlock(&lock);
  *timerid = (timer_t)(uintptr_t)(idx + 1);
  return 0;
}

static struct posix_timer *lookup_ptimer(timer_t id) {
  uintptr_t v = (uintptr_t)id;
  if (v < 1 || v > MAX_POSIX_TIMERS) return NULL;
  struct posix_timer *pt = &ptimers[v - 1];
  return pt->in_use ? pt : NULL;
}

W int timer_delete(timer_t timerid) {
  pthread_mutex_lock(&lock);
  struct posix_timer *pt = lookup_ptimer(timerid);
  if (!pt) { pthread_mutex_unlock(&lock); return fail(EINVAL); }
  memset(pt, 0, sizeof *pt);
  if (waits) pthread_cond_signal(&changed);
  pthread_mutex_unlock(&lock);
  return 0;
}

static void read_ptimer_locked(struct posix_timer *pt, struct itimerspec *curr_value) {
  memset(curr_value, 0, sizeof *curr_value);
  if (pt->due) {
    int64_t left = pt->due - clock_now(pt->clock);
    curr_value->it_value = ns_to_ts(left > 0 ? left : 1);
    curr_value->it_interval = ns_to_ts(pt->every);
  }
}

W int timer_gettime(timer_t timerid, struct itimerspec *curr_value) {
  if (!curr_value) return fail(EINVAL);
  if (!__chronolog_signals_is_apart() && (any_active() || timer_signals_queued)) {
    __chronolog_signals_dispatch();
  }
  pthread_mutex_lock(&lock);
  struct posix_timer *pt = lookup_ptimer(timerid);
  if (!pt) { pthread_mutex_unlock(&lock); return fail(EINVAL); }
  read_ptimer_locked(pt, curr_value);
  pthread_mutex_unlock(&lock);
  return 0;
}

W int timer_settime(timer_t timerid, int flags, const struct itimerspec *restrict new_value, struct itimerspec *restrict old_value) {
  if (!new_value || (flags & ~TIMER_ABSTIME) != 0) return fail(EINVAL);
  if (!valid_ts(new_value->it_value) || !valid_ts(new_value->it_interval)) return fail(EINVAL);
  struct itimerspec was;
  int64_t val = ts_to_ns(new_value->it_value);
  pthread_mutex_lock(&lock);
  struct posix_timer *pt = lookup_ptimer(timerid);
  if (!pt) { pthread_mutex_unlock(&lock); return fail(EINVAL); }
  read_ptimer_locked(pt, &was);
  int rc = val ? begin() : 0;
  if (!rc) {
    if (val) {
      pt->due = (flags & TIMER_ABSTIME) ? val : clock_now(pt->clock) + val;
      pt->every = ts_to_ns(new_value->it_interval);
    } else {
      pt->due = 0;
      pt->every = 0;
    }
    pt->overrun = 0;
    if (waits) pthread_cond_signal(&changed);
  }
  pthread_mutex_unlock(&lock);
  if (rc) return fail(rc);
  if (old_value) *old_value = was;
  return 0;
}

W int timer_getoverrun(timer_t timerid) {
  pthread_mutex_lock(&lock);
  struct posix_timer *pt = lookup_ptimer(timerid);
  if (!pt) { pthread_mutex_unlock(&lock); return fail(EINVAL); }
  int ov = pt->overrun;
  pthread_mutex_unlock(&lock);
  return ov;
}
#else
W int getitimer(int which, struct itimerval *is) {
  if (which < ITIMER_REAL || which > ITIMER_PROF) return fail(EINVAL);
  memset(is, 0, sizeof *is);
  return 0;
}
W int setitimer(int which, const struct itimerval *restrict next, struct itimerval *restrict old) {
  if (which < ITIMER_REAL || which > ITIMER_PROF) return fail(EINVAL);
  if (old) getitimer(which, old);
  return next->it_value.tv_sec || next->it_value.tv_usec ? fail(ENOSYS) : 0;
}
W int timer_create(clockid_t clockid, struct sigevent *restrict evp, timer_t *restrict timerid) { (void)clockid; (void)evp; (void)timerid; return fail(ENOSYS); }
W int timer_delete(timer_t timerid) { (void)timerid; return fail(ENOSYS); }
W int timer_gettime(timer_t timerid, struct itimerspec *curr_value) { (void)timerid; (void)curr_value; return fail(ENOSYS); }
W int timer_settime(timer_t timerid, int flags, const struct itimerspec *restrict new_value, struct itimerspec *restrict old_value) { (void)timerid; (void)flags; (void)new_value; (void)old_value; return fail(ENOSYS); }
W int timer_getoverrun(timer_t timerid) { (void)timerid; return fail(ENOSYS); }
#endif

W unsigned alarm(unsigned seconds) {
  struct itimerval next = { .it_value.tv_sec = seconds }, old = {0};
  int error = errno;
  if (setitimer(ITIMER_REAL, &next, &old)) errno = error;
  /* What is left is never told as nothing */
  return old.it_value.tv_sec + (old.it_value.tv_usec >= 500000 || (!old.it_value.tv_sec && old.it_value.tv_usec));
}
W useconds_t ualarm(useconds_t in, useconds_t then) {
  struct itimerval next = { {then / 1000000, then % 1000000}, {in / 1000000, in % 1000000} }, old = {0};
  setitimer(ITIMER_REAL, &next, &old);
  return old.it_value.tv_sec * 1000000 + old.it_value.tv_usec;
}
