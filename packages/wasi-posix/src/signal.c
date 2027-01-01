/* SPDX-License-Identifier: MIT */
/* What signals do. The kernel keeps which ones each thread blocks, which the process ignores and which wait; this has the
 * handlers. The kernel gives the process those that it takes itself (`tell`) by wasi_ext.sig_next, and does what the others
 * do by themselves. Handlers run when the process would wait (in a terminal read or a poll), and after a read or write of a
 * program that has handlers. An interpreter asks in its loops with __chronolog_signals_poll. raise() and kill() of the own
 * process handle a signal at once. One for the process goes to any thread that does not block it.
 * A run without `posix-processes-v1` has no signals: there raise() does at once what the signal does, and nothing is blocked. */
#include <errno.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <wasi/api.h>
#include "internal.h"
#include "threads.h"

#define MAX_SIGNAL 64
#define BIT(s) (1ull << ((s) - 1))

#ifdef _REENTRANT
#define PER_THREAD static _Thread_local
#else
#define PER_THREAD static
#endif

static struct sigaction actions[MAX_SIGNAL + 1];
static unsigned long long interrupting;
PER_THREAD int depth;
PER_THREAD unsigned long handled; /* handlers run so far */
PER_THREAD unsigned long long awaited; /* in sigwait: one of these ends the wait, and no handler takes it */
PER_THREAD int came;                   /* the one that did */
#ifdef _REENTRANT
PER_THREAD unsigned long long directed; /* what pthread_kill and raise have for this thread */
PER_THREAD int apart;                   /* the timer's thread, which is not the program's */
#endif
PER_THREAD int suspended;      /* in sigsuspend: any handler ends the wait, SA_RESTART or not */

/* How many handlers are running. sigsetjmp saves it and siglongjmp restores it, so a handler
 * that leaves by siglongjmp (back to a prompt, say) does not count as running forever. */
int __chronolog_signal_depth(void) { return depth; }
void __chronolog_signal_depth_restore(int saved) { depth = saved; }

/* A handler left by a plain longjmp never returns to deliver(). Each running handler's entry is
 * the address of a local in the deliver() frame that called it; the stack grows down, so code
 * still inside that handler runs below it. A frame at or above that address means the handler's
 * frames are gone: it is no longer running. */
#define TRACKED_DEPTH 16
PER_THREAD uintptr_t entered[TRACKED_DEPTH];

static void forget_left_handlers(const volatile char *here) {
  while (depth > 0 && depth <= TRACKED_DEPTH && (uintptr_t)here >= entered[depth - 1]) depth--;
}

void __SIG_IGN(int sig) { (void)sig; }
void __SIG_ERR(int sig) { (void)sig; }

static int fail(int error) {
  errno = error;
  return -1;
}

static int valid(int sig) { return sig >= 1 && sig <= MAX_SIGNAL; }

int sigemptyset(sigset_t *set) { memset(set, 0, sizeof *set); return 0; }
int sigfillset(sigset_t *set) { memset(set, 0xff, sizeof *set); return 0; }

int sigaddset(sigset_t *set, int sig) {
  if (!valid(sig)) return fail(EINVAL);
  set->__bits[(sig - 1) / (8 * sizeof(long))] |= 1ul << ((sig - 1) % (8 * sizeof(long)));
  return 0;
}

int sigdelset(sigset_t *set, int sig) {
  if (!valid(sig)) return fail(EINVAL);
  set->__bits[(sig - 1) / (8 * sizeof(long))] &= ~(1ul << ((sig - 1) % (8 * sizeof(long))));
  return 0;
}

int sigismember(const sigset_t *set, int sig) {
  if (!valid(sig)) return fail(EINVAL);
  return (set->__bits[(sig - 1) / (8 * sizeof(long))] >> ((sig - 1) % (8 * sizeof(long)))) & 1;
}

static unsigned long long to_mask(const sigset_t *set) { return set->__bits[0] | (unsigned long long)set->__bits[1] << 32; }

static void from_mask(unsigned long long mask, sigset_t *set) {
  sigemptyset(set);
  set->__bits[0] = (unsigned long)mask;
  set->__bits[1] = (unsigned long)(mask >> 32);
}

/* What the calling thread blocked before: these too (SIG_BLOCK), these no more (SIG_UNBLOCK) or only these (SIG_SETMASK). */
static unsigned long long block(int how, unsigned long long mask) {
  uint64_t before = 0;
  __chronolog_ext_sig_mask(how, (uint32_t)mask, (uint32_t)(mask >> 32), &before);
  return before;
}
_Static_assert(SIG_BLOCK == 0 && SIG_UNBLOCK == 1 && SIG_SETMASK == 2, "the numbers of sig_mask");

/* What going on is to a stopped process, the kernel does when the signal is sent. */
static int ignored_by_default(int sig) { return sig == SIGCHLD || sig == SIGURG || sig == SIGWINCH || sig == SIGCONT; }
#define STOPS (BIT(SIGSTOP) | BIT(SIGTSTP) | BIT(SIGTTIN) | BIT(SIGTTOU))

/* Those that the process takes itself, those that it ignores, and those that it takes though they do nothing (sigtimedwait). */
static unsigned long long caught, ignored, kept;

/* A program begins with what the one that started it ignored. */
static void begin(void) {
  static int begun;
  uint64_t state[2];
  if (begun) return;
  begun = 1;
  if (__chronolog_ext_sig_state(state)) return;
  ignored = state[1];
  for (int s = 1; s <= MAX_SIGNAL; s++) if (ignored & BIT(s)) actions[s].sa_handler = SIG_IGN;
}

static void catch(unsigned long long takes, unsigned long long ignores) {
  __chronolog_ext_sig_catch((uint32_t)takes, (uint32_t)(takes >> 32), (uint32_t)ignores, (uint32_t)(ignores >> 32));
}

static void tell(void) {
  begin();
  unsigned long long takes = kept | awaited, ignores = 0;
#ifdef _REENTRANT
  for (struct chronolog_thread *self = (void *)pthread_self(), *t = self->next; t != self; t = t->next) takes |= *THREADS_OWN(t, awaited);
#endif
  for (int s = 1; s <= MAX_SIGNAL; s++) {
    if (actions[s].sa_handler == SIG_IGN) ignores |= BIT(s);
    else if (actions[s].sa_handler != SIG_DFL) takes |= BIT(s);
  }
  if (takes == caught && ignores == ignored) return;
  catch(caught = takes, ignored = ignores);
}

/* What a signal does by itself, which is the kernel's to do: it ends the process or stops it. */
static void by_itself(int sig) {
  catch(caught & ~BIT(sig), ignored & ~BIT(sig));
  block(SIG_UNBLOCK, BIT(sig));
  __chronolog_ext_kill(getpid(), sig);
}

/* The parent's waitpid reads the signal, a shell prints 128 + signal. */
_Noreturn static void die(int sig) {
  by_itself(sig);
  _Exit(128 + sig);
}

/* The whole process stops here until SIGCONT. */
static void stop(int sig) {
  by_itself(sig);
  /* The kernel stops a program at its next loop */
  for (volatile int i = 0; i < 2; i++) {}
  catch(caught, ignored);
}

/* Returns 1 when a handler without SA_RESTART ran. */
static int deliver(int sig) {
  struct sigaction *act = &actions[sig];
  /* Both names of the one handler, read before SA_RESETHAND clears it */
  void (*handler)(int) = act->sa_handler, (*informed)(int, siginfo_t *, void *) = act->sa_sigaction;
  if (handler == SIG_IGN) return 0;
  if (handler == SIG_DFL) {
    if (ignored_by_default(sig)) return 0;
    if (STOPS & BIT(sig)) { stop(sig); return 0; }
    die(sig);
  }
  int flags = act->sa_flags;
  unsigned long long saved = block(SIG_BLOCK, to_mask(&act->sa_mask) | (flags & SA_NODEFER ? 0 : BIT(sig)));
  if (flags & SA_RESETHAND) {
    act->sa_handler = SIG_DFL;
    act->sa_flags &= ~SA_SIGINFO;
    tell();
  }
  volatile char frame = 0;
  forget_left_handlers(&frame);
  if (depth < TRACKED_DEPTH) entered[depth] = (uintptr_t)&frame;
  depth++;
  handled++;
  if (flags & SA_SIGINFO) {
    siginfo_t info = {.si_signo = sig, .si_code = SI_KERNEL};
    informed(sig, &info, NULL);
  } else {
    handler(sig);
  }
  depth--;
  block(SIG_SETMASK, saved);
  return !(flags & SA_RESTART) || (interrupting & BIT(sig));
}

/* The next signal for this thread, or 0. */
static int next(void) {
#ifdef _REENTRANT
  if (directed) {
    unsigned long long open = directed & ~block(SIG_BLOCK, 0);
    if (open) {
      int own = __builtin_ctzll(open) + 1;
      directed &= ~BIT(own);
      return own;
    }
  }
#endif
  int32_t sig = 0;
  return __chronolog_ext_sig_next(&sig) || !valid(sig) ? 0 : sig;
}

/* Does what has come, also what a handler raised while it was blocked. */
static int take(void) {
  int interrupted = 0;
  while (!came) {
    int sig = next();
    if (!sig) break;
    if (awaited & BIT(sig)) came = sig;
    else interrupted |= deliver(sig);
  }
  return interrupted;
}

#ifdef _REENTRANT
void __chronolog_signals_direct(pthread_t t, int sig) {
  *THREADS_OWN(t, directed) |= BIT(sig);
  if (t == pthread_self()) take();
  else __chronolog_thread_wakes(t);
}
void __chronolog_signals_apart(void) { block(SIG_SETMASK, ~0ull); apart = 1; }
int __chronolog_signals_is_apart(void) { return apart; }
void __chronolog_signals_timer(int sig) { __chronolog_ext_kill(getpid(), sig); }
#endif

int __chronolog_signals_dispatch(void) {
#ifdef _REENTRANT
  if (apart) return 0;
#endif
  volatile char frame = 0;
  forget_left_handlers(&frame);
  if (depth > 8) return 0;
#ifdef _REENTRANT
  if (__chronolog_timers_drained) __chronolog_timers_drained();
  if (__chronolog_timers_check) __chronolog_timers_check();
#endif
  unsigned long before = handled;
  int interrupted = take();
  return interrupted || (suspended && handled != before) || came;
}

/* Between two things that do not wait: handlers of what has come run now. */
void __chronolog_signals_poll(void) {
#ifdef _REENTRANT
  if (directed) __chronolog_signals_dispatch();
  else
#endif
  if (caught) __chronolog_signals_dispatch();
}

unsigned long __chronolog_signals_handled(void) { return handled; }

int sigaction(int sig, const struct sigaction *restrict act, struct sigaction *restrict old) {
  if (!valid(sig) || (act && (sig == SIGKILL || sig == SIGSTOP))) return fail(EINVAL);
  begin();
  if (old) *old = actions[sig];
  if (act) {
    actions[sig] = *act;
    kept &= ~BIT(sig);
#ifdef _REENTRANT
    /* The kernel forgets one that waits and does nothing any more */
    if (act->sa_handler == SIG_IGN || (act->sa_handler == SIG_DFL && ignored_by_default(sig))) directed &= ~BIT(sig);
#endif
    tell();
  }
  return 0;
}

void (*signal(int sig, void (*handler)(int)))(int) {
  struct sigaction act = {.sa_flags = SA_RESTART}, old;
  act.sa_handler = handler;
  if (sigaction(sig, &act, &old) < 0) return SIG_ERR;
  return old.sa_handler;
}

void (*bsd_signal(int sig, void (*handler)(int)))(int) { return signal(sig, handler); }

int siginterrupt(int sig, int flag) {
  if (!valid(sig)) return fail(EINVAL);
  if (flag) {
    interrupting |= BIT(sig);
    actions[sig].sa_flags &= ~SA_RESTART;
  } else {
    interrupting &= ~BIT(sig);
    actions[sig].sa_flags |= SA_RESTART;
  }
  return 0;
}

int sigprocmask(int how, const sigset_t *restrict set, sigset_t *restrict old) {
  if (set && (how < SIG_BLOCK || how > SIG_SETMASK)) return fail(EINVAL);
  unsigned long long before = set ? block(how, to_mask(set)) : block(SIG_BLOCK, 0);
  if (old) from_mask(before, old);
  /* What waited for it */
  if (set && how != SIG_BLOCK) __chronolog_signals_poll();
  return 0;
}

int pthread_sigmask(int how, const sigset_t *restrict set, sigset_t *restrict old) {
  return sigprocmask(how, set, old) < 0 ? errno : 0;
}

int sigpending(sigset_t *set) {
  uint64_t state[2] = {0};
  __chronolog_ext_sig_state(state);
#ifdef _REENTRANT
  state[0] |= directed;
#endif
  from_mask(state[0] & block(SIG_BLOCK, 0), set);
  return 0;
}

/* A signal for the process: whichever thread does not block it takes it. */
static int to_itself(int sig) {
  if (__chronolog_ext_kill(getpid(), sig) == ENOSYS) deliver(sig);
  else take();
  return 0;
}

int raise(int sig) {
  if (!valid(sig)) return fail(EINVAL);
#ifdef _REENTRANT
  if (((struct chronolog_thread *)pthread_self())->next != (void *)pthread_self() && sig != SIGKILL && sig != SIGSTOP) {
    __chronolog_signals_direct(pthread_self(), sig);
    return 0;
  }
#endif
  return to_itself(sig);
}

/* wasi-libc's abort traps, which the parent sees as SIGILL and a shell as 132. POSIX's raises
 * SIGABRT, lets a handler run, and ends the process even if it returns: status 134 in a shell. */
_Noreturn void abort(void) {
  block(SIG_UNBLOCK, BIT(SIGABRT));
  raise(SIGABRT);
  die(SIGABRT);
}

/* A child that ended is a zombie until it is waited for, and takes any signal. */
int kill(pid_t pid, int sig) {
  if (sig != 0 && !valid(sig)) return fail(EINVAL);
  if (pid == getpid()) return sig ? to_itself(sig) : 0;
  int rc = __chronolog_ext_kill(pid, sig);
  int32_t place[2];
  if (rc && !(rc == ESRCH && pid > 0 && !__chronolog_ext_proc_group(pid, place))) return fail(rc);
  /* In the group itself: it takes the signal before `kill` is through */
  if (pid <= 0 && sig) __chronolog_signals_dispatch();
  return 0;
}

int killpg(pid_t pgrp, int sig) {
  if (pgrp < 0) return fail(EINVAL);
  /* The group of the job's first process, whose number `kill` cannot name */
  if (pgrp == 1) { if (getpgrp() != 1) return fail(EPERM); pgrp = 0; }
  return kill(pgrp == 0 ? 0 : -pgrp, sig);
}
void (*__sysv_signal(int sig, void (*handler)(int)))(int) { return signal(sig, handler); }

/* Wait for a handler to run. A process that nothing can signal would wait forever: a batch run's
 * lone timer elapses at once, and the call fails with EDEADLK. */
int sigsuspend(const sigset_t *mask) {
  unsigned long before = handled;
  int was = suspended;
  suspended = 1;
  unsigned long long saved = block(SIG_SETMASK, to_mask(mask));
  __chronolog_signals_dispatch();
  if (handled == before) poll(NULL, 0, INT_MAX);
  suspended = was;
  block(SIG_SETMASK, saved);
  int ran = handled != before;
  __chronolog_signals_poll();
  return fail(ran ? EINTR : EDEADLK);
}

/* Waits up to `timeout`, or without end where that is NULL. Returns 1 when the time was over. */
static int wait_for(const struct timespec *timeout) {
  if (!timeout) { poll(NULL, 0, INT_MAX); return 0; }
  if (!timeout->tv_sec && !timeout->tv_nsec) return 1;
  __wasi_timestamp_t now = 0, end = 0;
  (void)__wasi_clock_time_get(__WASI_CLOCKID_MONOTONIC, 1, &now);
  if (__builtin_mul_overflow((__wasi_timestamp_t)timeout->tv_sec, 1000000000ull, &end) ||
      __builtin_add_overflow(end, (__wasi_timestamp_t)timeout->tv_nsec, &end) ||
      __builtin_add_overflow(end, now, &end)) end = ~(__wasi_timestamp_t)0;
  __wasi_subscription_t sub = {
    .u.tag = __WASI_EVENTTYPE_CLOCK,
    .u.u.clock = { .id = __WASI_CLOCKID_MONOTONIC, .timeout = end, .flags = __WASI_SUBCLOCKFLAGS_SUBSCRIPTION_CLOCK_ABSTIME },
  };
  __wasi_event_t ev;
  __wasi_size_t n = 0;
  return !__wasi_poll_oneoff(&sub, &ev, 1, &n);
}

/* Wait for a signal of `set` without running its handler, optionally up to `timeout`. The thread lets them through meanwhile, and the
 * process takes them itself. */
int sigtimedwait(const sigset_t *restrict set, siginfo_t *restrict info, const struct timespec *restrict timeout) {
  if (timeout && (timeout->tv_sec < 0 || timeout->tv_nsec < 0 || timeout->tv_nsec >= 1000000000)) return fail(EINVAL);
  unsigned long long mask = to_mask(set) & ~(BIT(SIGKILL) | BIT(SIGSTOP)), was = awaited;
  unsigned long before = handled;
  int timed_out = 0;
  begin();
  /* The kernel forgets a signal that comes to do nothing, and a second one may be there when this returns */
  for (int s = 1; s <= MAX_SIGNAL; s++)
    if (mask & BIT(s) && (actions[s].sa_handler == SIG_IGN || (actions[s].sa_handler == SIG_DFL && ignored_by_default(s)))) kept |= BIT(s);
  awaited = mask;
  tell();
  unsigned long long saved = block(SIG_UNBLOCK, mask);
  __chronolog_signals_dispatch();
  if (!came && handled == before) {
    timed_out = wait_for(timeout);
    if (!came) __chronolog_signals_dispatch();
  }
  int sig = came;
  came = 0;
  block(SIG_SETMASK, saved);
  awaited = was;
  tell();
  if (!sig) return fail(handled != before ? EINTR : timed_out ? EAGAIN : EDEADLK);
  if (info) *info = (siginfo_t){.si_signo = sig, .si_code = SI_USER, .si_pid = getpid(), .si_uid = __chronolog_uid()};
  return sig;
}

int sigwaitinfo(const sigset_t *restrict set, siginfo_t *restrict info) {
  return sigtimedwait(set, info, NULL);
}

/* Take one signal of the set without running its handler; EDEADLK as for sigsuspend. */
int sigwait(const sigset_t *restrict set, int *restrict sig) {
  siginfo_t info;
  int s = sigtimedwait(set, &info, NULL);
  if (s < 0) return errno;
  *sig = s;
  return 0;
}

int pause(void) {
  sigset_t mask;
  from_mask(block(SIG_BLOCK, 0), &mask);
  return sigsuspend(&mask);
}

/* Old or GNU functions that portable programs bring themselves (bmake). */
#define W __attribute__((weak))
W int sigpause(int sig) {
  sigset_t mask;
  from_mask(block(SIG_BLOCK, 0), &mask);
  return sigdelset(&mask, sig) ? -1 : sigsuspend(&mask);
}

static int hold(int how, int sig) {
  sigset_t set;
  sigemptyset(&set);
  return sigaddset(&set, sig) ? -1 : sigprocmask(how, &set, NULL);
}
W int sighold(int sig) { return hold(SIG_BLOCK, sig); }
W int sigrelse(int sig) { return hold(SIG_UNBLOCK, sig); }
W int sigignore(int sig) { return signal(sig, SIG_IGN) == SIG_ERR ? -1 : 0; }

W int sigisemptyset(const sigset_t *set) {
  for (int s = 1; s <= MAX_SIGNAL; s++) if (sigismember(set, s) == 1) return 0;
  return 1;
}
W int sigorset(sigset_t *out, const sigset_t *a, const sigset_t *b) {
  for (size_t i = 0; i < sizeof out->__bits / sizeof *out->__bits; i++) out->__bits[i] = a->__bits[i] | b->__bits[i];
  return 0;
}
W int sigandset(sigset_t *out, const sigset_t *a, const sigset_t *b) {
  for (size_t i = 0; i < sizeof out->__bits / sizeof *out->__bits; i++) out->__bits[i] = a->__bits[i] & b->__bits[i];
  return 0;
}

/* A handler runs on the program's own stack; Wasm gives it no other. */
int sigaltstack(const stack_t *restrict next, stack_t *restrict old) {
  if (old) *old = (stack_t){.ss_flags = SS_DISABLE};
  return !next || next->ss_flags & SS_DISABLE ? 0 : fail(ENOSYS);
}
