/* SPDX-License-Identifier: MIT */
/* Signal dispositions and masks. Signals from the host (terminal ISIG characters, proc-tree
 * `signal`) are taken with wasi_ext.sig_next and handled when the process would wait (in a terminal
 * read or a poll), and after a read or write of a program that has handlers. An interpreter asks in its
 * loops with __chronolog_signals_poll. raise() and kill() of the own process handle them at once. Of another
 * process's signal the runtime takes the default action itself, unless sig_catch named it.
 * Each thread has its own mask. A signal for the process goes to any thread that does not block it. */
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
static unsigned long long pending, interrupting;
PER_THREAD unsigned long long blocked;
PER_THREAD unsigned long long directed; /* what pthread_kill and raise have for this thread */
PER_THREAD int depth;
PER_THREAD unsigned long handled; /* handlers run so far */
PER_THREAD unsigned long long awaited; /* in sigwait: these end the wait, still blocked */
#ifdef _REENTRANT
PER_THREAD int apart;          /* the timer's thread, which is not the program's */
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

static unsigned long long to_mask(const sigset_t *set) {
  unsigned long long mask = 0;
  for (int s = 1; s <= MAX_SIGNAL; s++) if (sigismember(set, s) == 1) mask |= BIT(s);
  return mask & ~(BIT(SIGKILL) | BIT(SIGSTOP));
}

static void from_mask(unsigned long long mask, sigset_t *set) {
  sigemptyset(set);
  for (int s = 1; s <= MAX_SIGNAL; s++) if (mask & BIT(s)) sigaddset(set, s);
}

/* What going on is to a stopped process, the runtime does when the signal is sent. */
static int ignored_by_default(int sig) { return sig == SIGCHLD || sig == SIGURG || sig == SIGWINCH || sig == SIGCONT; }
#define STOPS (BIT(SIGSTOP) | BIT(SIGTSTP) | BIT(SIGTTIN) | BIT(SIGTTOU))

/* The parent's waitpid reads the signal, a shell prints 128 + signal. */
_Noreturn static void die(int sig) {
  __chronolog_ext_kill(getpid(), sig);
  _Exit(128 + sig);
}

/* What the runtime leaves to this process: the signals that a handler takes, that are ignored or that are blocked. */
static unsigned long long told;
static int handles; /* some signal has a handler of the program's */
static void tell(void) {
  unsigned long long caught = blocked;
#ifdef _REENTRANT
  /* One that some thread blocks comes here, and another thread takes its default action. */
  if (apart) caught = 0;
  for (struct chronolog_thread *self = (void *)pthread_self(), *t = self->next; t != self; t = t->next)
    if (!*THREADS_OWN(t, apart)) caught |= *THREADS_OWN(t, blocked);
#endif
  handles = 0;
  for (int s = 1; s <= MAX_SIGNAL; s++) {
    if (actions[s].sa_handler == SIG_DFL) continue;
    caught |= BIT(s);
    handles |= actions[s].sa_handler != SIG_IGN;
  }
  if (caught == told) return;
  told = caught;
  __chronolog_ext_sig_catch((uint32_t)caught, (uint32_t)(caught >> 32));
}

/* The whole process stops here until SIGCONT. */
static void stop(int sig) {
  tell();
  /* One that another thread blocks would come back to this process: SIGSTOP does not */
  __chronolog_ext_kill(getpid(), told & BIT(sig) ? SIGSTOP : sig);
  /* The runtime stops a program at its next loop */
  for (volatile int i = 0; i < 2; i++) {}
}

/* A signal that came. One to go on takes back those to stop, and the other way round. */
static unsigned long long with(unsigned long long set, int sig) {
  if (sig == SIGCONT) set &= ~STOPS;
  else if (STOPS & BIT(sig)) set &= ~BIT(SIGCONT);
  return set | BIT(sig);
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
  unsigned long long saved = blocked;
  blocked |= to_mask(&act->sa_mask);
  if (!(flags & SA_NODEFER)) blocked |= BIT(sig);
  if (flags & SA_RESETHAND) {
    act->sa_handler = SIG_DFL;
    act->sa_flags &= ~SA_SIGINFO;
  }
  tell();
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
  blocked = saved;
  tell();
  return !(flags & SA_RESTART) || (interrupting & BIT(sig));
}

static int deliver_pending(void) {
  int interrupted = 0;
  if (!((pending | directed) & ~blocked)) return 0;
  for (int s = 1; s <= MAX_SIGNAL; s++) {
    if (((pending | directed) & BIT(s)) && !(blocked & BIT(s))) {
      if (directed & BIT(s)) directed &= ~BIT(s);
      else pending &= ~BIT(s);
      interrupted |= deliver(s);
      s = 0; /* what the handler raised while it was blocked comes before the program goes on */
    }
  }
  return interrupted;
}

#ifdef _REENTRANT
/* A signal that this thread blocks is for one that does not, or that is in sigwait for it. */
static void offer(void) {
  if (!(pending & blocked & ~awaited)) return;
  for (int s = 1; s <= MAX_SIGNAL; s++) {
    if (!(pending & blocked & ~awaited & BIT(s))) continue;
    for (struct chronolog_thread *self = (void *)pthread_self(), *t = self->next; t != self; t = t->next) {
      if (*THREADS_OWN(t, blocked) & ~*THREADS_OWN(t, awaited) & BIT(s)) continue;
      __chronolog_thread_wakes((pthread_t)t);
      break;
    }
  }
}

unsigned long long __chronolog_signals_blocked(void) { return blocked; }
void __chronolog_signals_begin(unsigned long long mask) { blocked = mask; }
void __chronolog_signals_direct(pthread_t t, int sig) {
  if (t == pthread_self()) raise(sig);
  else {
    *THREADS_OWN(t, directed) |= BIT(sig);
    __chronolog_thread_wakes(t);
  }
}
void __chronolog_signals_apart(void) { blocked = ~0ull; apart = 1; tell(); }
int __chronolog_signals_is_apart(void) { return apart; }
void __chronolog_signals_timer(int sig) {
  /* As the runtime does with another process's: one that nobody takes ends a process that computes, too */
  tell();
  __chronolog_ext_kill(getpid(), sig);
}
#else
static void offer(void) {}
#endif

int __chronolog_signals_dispatch(void) {
#ifdef _REENTRANT
  if (apart) return 0;
#endif
  volatile char frame = 0;
  forget_left_handlers(&frame);
  if (depth > 8) return 0;
  for (;;) {
    int32_t sig = 0;
    if (__chronolog_ext_sig_next(&sig) || sig <= 0) break;
    if (valid(sig)) pending = with(pending, sig);
  }
#ifdef _REENTRANT
  if (__chronolog_timers_drained) __chronolog_timers_drained();
  if (__chronolog_timers_check) __chronolog_timers_check();
#endif
  unsigned long before = handled;
  int interrupted = deliver_pending();
  offer();
  return (interrupted || (suspended && handled != before)) || ((pending | directed) & awaited);
}

/* Between two things that do not wait: handlers of what has come run now. */
void __chronolog_signals_poll(void) { if (handles) __chronolog_signals_dispatch(); }

unsigned long __chronolog_signals_handled(void) { return handled; }

/* Inherit signal mask and SIG_IGN dispositions across posix_spawn/exec (spawn.c). */
unsigned long long __chronolog_signals_spawn_mask(const sigset_t *override) {
  return override ? to_mask(override) : blocked;
}

unsigned long long __chronolog_signals_spawn_ign(const sigset_t *reset_def) {
  unsigned long long ign = 0;
  for (int s = 1; s <= MAX_SIGNAL; s++) {
    if (actions[s].sa_handler == SIG_IGN) ign |= BIT(s);
  }
  if (reset_def) ign &= ~to_mask(reset_def);
  return ign & ~(BIT(SIGKILL) | BIT(SIGSTOP));
}

__attribute__((constructor(101))) static void chronolog_initial_signals(void) {
  int changed = 0;
  const char *m = getenv("CHRONOLOG_SIGMASK");
  if (m && *m) {
    blocked = strtoull(m, NULL, 16) & ~(BIT(SIGKILL) | BIT(SIGSTOP));
    unsetenv("CHRONOLOG_SIGMASK");
    changed = 1;
  }
  const char *ign = getenv("CHRONOLOG_SIGIGN");
  if (ign && *ign) {
    unsigned long long mask = strtoull(ign, NULL, 16) & ~(BIT(SIGKILL) | BIT(SIGSTOP));
    for (int s = 1; s <= MAX_SIGNAL; s++) {
      if (mask & BIT(s)) actions[s].sa_handler = SIG_IGN;
    }
    unsetenv("CHRONOLOG_SIGIGN");
    changed = 1;
  }
  if (changed) tell();
  errno = 0;
}

int sigaction(int sig, const struct sigaction *restrict act, struct sigaction *restrict old) {
  if (!valid(sig) || (act && (sig == SIGKILL || sig == SIGSTOP))) return fail(EINVAL);
  if (old) *old = actions[sig];
  if (act) {
    actions[sig] = *act;
    /* A newly ignored signal that is pending is discarded. */
    if (act->sa_handler == SIG_IGN || (act->sa_handler == SIG_DFL && ignored_by_default(sig))) pending &= ~BIT(sig);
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
  if (old) from_mask(blocked, old);
  if (set) {
    unsigned long long mask = to_mask(set), before = blocked;
    if (how == SIG_BLOCK) blocked |= mask;
    else if (how == SIG_UNBLOCK) blocked &= ~mask;
    else if (how == SIG_SETMASK) blocked = mask;
    else return fail(EINVAL);
    tell();
    /* What another process sent while it was blocked waits in the runtime. */
    if (before & ~blocked) __chronolog_signals_dispatch();
  }
  return 0;
}

int pthread_sigmask(int how, const sigset_t *restrict set, sigset_t *restrict old) {
  return sigprocmask(how, set, old) < 0 ? errno : 0;
}

int sigpending(sigset_t *set) {
  for (;;) {
    int32_t sig = 0;
    if (__chronolog_ext_sig_next(&sig) || sig <= 0) break;
    if (valid(sig)) pending = with(pending, sig);
  }
  from_mask((pending | directed) & blocked, set);
  return 0;
}

int raise(int sig) {
  if (!valid(sig)) return fail(EINVAL);
  if (sig == SIGKILL) die(SIGKILL);
  directed = with(directed, sig);
  deliver_pending();
  return 0;
}

/* wasi-libc's abort traps, which the parent sees as SIGILL and a shell as 132. POSIX's raises
 * SIGABRT, lets a handler run, and ends the process even if it returns: status 134 in a shell. */
_Noreturn void abort(void) {
  blocked &= ~BIT(SIGABRT);
  raise(SIGABRT);
  die(SIGABRT);
}

/* A signal for the process: whichever thread does not block it takes it. */
static int to_itself(int sig) {
  if (sig == SIGKILL) die(SIGKILL);
  pending = with(pending, sig);
  deliver_pending();
  offer();
  return 0;
}

/* A child that ended is a zombie until it is waited for, and takes any signal. */
int kill(pid_t pid, int sig) {
  if (sig != 0 && !valid(sig)) return fail(EINVAL);
  if (pid == getpid()) return sig ? to_itself(sig) : 0;
  int rc = __chronolog_ext_kill(pid, sig);
  if (rc && !(rc == ESRCH && pid > 0 && __chronolog_child_known(pid))) return fail(rc);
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
  unsigned long long saved = blocked;
  unsigned long before = handled;
  int was = suspended;
  blocked = to_mask(mask);
  tell();
  suspended = 1;
  __chronolog_signals_dispatch();
  if (handled == before) poll(NULL, 0, INT_MAX);
  suspended = was;
  blocked = saved;
  tell();
  int ran = handled != before;
  deliver_pending();
  return fail(ran ? EINTR : EDEADLK);
}

/* Wait for a signal of `set` without running its handler, optionally up to `timeout`. */
int sigtimedwait(const sigset_t *restrict set, siginfo_t *restrict info, const struct timespec *restrict timeout) {
  if (timeout && (timeout->tv_sec < 0 || timeout->tv_nsec < 0 || timeout->tv_nsec >= 1000000000)) return fail(EINVAL);
  unsigned long long mask = to_mask(set), saved = blocked, was = awaited;
  unsigned long before = handled;
  blocked |= mask;
  tell();
  awaited = mask;
  __chronolog_signals_dispatch();
  int timed_out = 0;
  if (!((pending | directed) & mask)) {
    if (timeout) {
      if (timeout->tv_sec == 0 && timeout->tv_nsec == 0) {
        timed_out = 1;
      } else {
        __wasi_timestamp_t now = 0, dur = 0;
        (void)__wasi_clock_time_get(__WASI_CLOCKID_MONOTONIC, 1, &now);
        if (__builtin_mul_overflow((__wasi_timestamp_t)timeout->tv_sec, 1000000000ull, &dur) ||
            __builtin_add_overflow(dur, (__wasi_timestamp_t)timeout->tv_nsec, &dur) ||
            __builtin_add_overflow(dur, now, &dur)) dur = ~(__wasi_timestamp_t)0;
        __wasi_subscription_t sub = {
          .u.tag = __WASI_EVENTTYPE_CLOCK,
          .u.u.clock = { .id = __WASI_CLOCKID_MONOTONIC, .timeout = dur, .flags = __WASI_SUBCLOCKFLAGS_SUBSCRIPTION_CLOCK_ABSTIME },
        };
        __wasi_event_t ev;
        __wasi_size_t nev = 0;
        int rc = __wasi_poll_oneoff(&sub, &ev, 1, &nev);
        if (rc == 0) timed_out = 1;
      }
    } else {
      poll(NULL, 0, INT_MAX);
    }
    __chronolog_signals_dispatch();
  }
  awaited = was;
  blocked = saved;
  tell();
  for (int s = 1; s <= MAX_SIGNAL; s++) {
    if (!((pending | directed) & mask & BIT(s))) continue;
    if (directed & BIT(s)) directed &= ~BIT(s);
    else pending &= ~BIT(s);
    if (info) {
      memset(info, 0, sizeof *info);
      info->si_signo = s;
      info->si_code = SI_USER;
      info->si_pid = getpid();
      info->si_uid = __chronolog_uid();
    }
    return s;
  }
  if (handled != before) return fail(EINTR);
  return fail(timed_out ? EAGAIN : EDEADLK);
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
  from_mask(blocked, &mask);
  return sigsuspend(&mask);
}

/* Old or GNU functions that portable programs bring themselves (bmake). */
#define W __attribute__((weak))
W int sigpause(int sig) {
  sigset_t mask;
  from_mask(blocked, &mask);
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
