/* SPDX-License-Identifier: MIT */
/* Signal dispositions and masks. Signals from the host (terminal ISIG characters, proc-tree
 * `signal`) are taken with wasi_ext.sig_next and handled when the process would wait: in a
 * terminal read or a poll. raise() and kill() of the own process handle them at once. */
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "internal.h"

#define MAX_SIGNAL 64
#define BIT(s) (1ull << ((s) - 1))

static struct sigaction actions[MAX_SIGNAL + 1];
static unsigned long long blocked, pending, interrupting;
static int depth;

/* How many handlers are running. sigsetjmp saves it and siglongjmp restores it, so a handler
 * that leaves by siglongjmp (back to a prompt, say) does not count as running forever. */
int __chronolog_signal_depth(void) { return depth; }
void __chronolog_signal_depth_restore(int saved) { depth = saved; }

/* A handler left by a plain longjmp never returns to deliver(). Each running handler's entry is
 * the address of a local in the deliver() frame that called it; the stack grows down, so code
 * still inside that handler runs below it. A frame at or above that address means the handler's
 * frames are gone: it is no longer running. */
#define TRACKED_DEPTH 16
static uintptr_t entered[TRACKED_DEPTH];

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

/* Default actions without job control: stop signals and the ignored group do nothing; the
 * rest end the process with the shell's 128 + signal convention. */
static int ignored_by_default(int sig) {
  return sig == SIGCHLD || sig == SIGURG || sig == SIGWINCH || sig == SIGCONT ||
    sig == SIGSTOP || sig == SIGTSTP || sig == SIGTTIN || sig == SIGTTOU;
}

/* Returns 1 when a handler without SA_RESTART ran. */
static int deliver(int sig) {
  struct sigaction *act = &actions[sig];
  void (*handler)(int) = act->sa_handler;
  if (handler == SIG_IGN) return 0;
  if (handler == SIG_DFL) {
    if (ignored_by_default(sig)) return 0;
    _Exit(128 + sig);
  }
  int flags = act->sa_flags;
  unsigned long long saved = blocked;
  blocked |= to_mask(&act->sa_mask);
  if (!(flags & SA_NODEFER)) blocked |= BIT(sig);
  if (flags & SA_RESETHAND) {
    act->sa_handler = SIG_DFL;
    act->sa_flags &= ~SA_SIGINFO;
  }
  volatile char frame = 0;
  forget_left_handlers(&frame);
  if (depth < TRACKED_DEPTH) entered[depth] = (uintptr_t)&frame;
  depth++;
  if (flags & SA_SIGINFO) {
    siginfo_t info = {.si_signo = sig, .si_code = SI_KERNEL};
    act->sa_sigaction(sig, &info, NULL);
  } else {
    handler(sig);
  }
  depth--;
  blocked = saved;
  return !(flags & SA_RESTART) || (interrupting & BIT(sig));
}

static int deliver_pending(void) {
  int interrupted = 0;
  for (int s = 1; s <= MAX_SIGNAL; s++) {
    if ((pending & BIT(s)) && !(blocked & BIT(s))) {
      pending &= ~BIT(s);
      interrupted |= deliver(s);
    }
  }
  return interrupted;
}

int __chronolog_signals_dispatch(void) {
  volatile char frame = 0;
  forget_left_handlers(&frame);
  if (depth > 8) return 0;
  for (;;) {
    int32_t sig = 0;
    if (__chronolog_ext_sig_next(&sig) || sig <= 0) break;
    if (valid(sig)) pending |= BIT(sig);
  }
  return deliver_pending();
}

int sigaction(int sig, const struct sigaction *restrict act, struct sigaction *restrict old) {
  if (!valid(sig) || (act && (sig == SIGKILL || sig == SIGSTOP))) return fail(EINVAL);
  if (old) *old = actions[sig];
  if (act) {
    actions[sig] = *act;
    /* A newly ignored signal that is pending is discarded. */
    if (act->sa_handler == SIG_IGN || (act->sa_handler == SIG_DFL && ignored_by_default(sig))) pending &= ~BIT(sig);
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
  if (flag) interrupting |= BIT(sig);
  else interrupting &= ~BIT(sig);
  return 0;
}

int sigprocmask(int how, const sigset_t *restrict set, sigset_t *restrict old) {
  if (old) from_mask(blocked, old);
  if (set) {
    unsigned long long mask = to_mask(set);
    if (how == SIG_BLOCK) blocked |= mask;
    else if (how == SIG_UNBLOCK) blocked &= ~mask;
    else if (how == SIG_SETMASK) blocked = mask;
    else return fail(EINVAL);
    deliver_pending();
  }
  return 0;
}

int pthread_sigmask(int how, const sigset_t *restrict set, sigset_t *restrict old) {
  return sigprocmask(how, set, old) < 0 ? errno : 0;
}

int sigpending(sigset_t *set) {
  from_mask(pending & blocked, set);
  return 0;
}

int raise(int sig) {
  if (!valid(sig)) return fail(EINVAL);
  if (sig == SIGKILL) _Exit(128 + SIGKILL);
  pending |= BIT(sig);
  deliver_pending();
  return 0;
}

/* The own process; an unreaped child is a zombie that ignores signals (POSIX permits success). */
int kill(pid_t pid, int sig) {
  if (sig != 0 && !valid(sig)) return fail(EINVAL);
  if (pid == getpid() || pid == 0 || pid == -1 || pid == -getpid()) return sig ? raise(sig) : 0;
  if (pid > 0 && __chronolog_child_known(pid)) return 0;
  return fail(ESRCH);
}

int killpg(pid_t pgrp, int sig) {
  if (pgrp < 0) return fail(EINVAL);
  return kill(pgrp == 0 ? 0 : -pgrp, sig);
}
void (*__sysv_signal(int sig, void (*handler)(int)))(int) { return signal(sig, handler); }
