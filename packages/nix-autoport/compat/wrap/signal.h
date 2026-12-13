#include_next <signal.h>
#ifndef CHRONOLOG_WRAP_SIGNAL_H
#define CHRONOLOG_WRAP_SIGNAL_H
#define __NEED_sigset_t
#include <bits/alltypes.h>
#ifndef SIG_BLOCK
#define SIG_BLOCK 0
#define SIG_UNBLOCK 1
#define SIG_SETMASK 2
#endif
#ifdef __cplusplus
extern "C" {
#endif
int sigemptyset(sigset_t *); int sigfillset(sigset_t *); int sigaddset(sigset_t *, int);
int sigdelset(sigset_t *, int); int sigismember(const sigset_t *, int);
int sigprocmask(int, const sigset_t *, sigset_t *); int pthread_sigmask(int, const sigset_t *, sigset_t *);
#ifndef SA_RESTART
/* sigaction() over the emulated signal(): handlers run when the program raises the signal itself.
   Masks and flags are accepted and have no effect, since nothing interrupts a Preview 1 call. */
#define SA_NOCLDSTOP 1
#define SA_NOCLDWAIT 2
#define SA_SIGINFO 4
#define SA_ONSTACK 0x08000000
#define SA_RESTART 0x10000000
#define SA_NODEFER 0x40000000
#define SA_RESETHAND 0x80000000
struct sigaction { void (*sa_handler)(int); sigset_t sa_mask; int sa_flags; };
int sigaction(int, const struct sigaction *, struct sigaction *);
#endif
#ifdef __cplusplus
}
#endif
#endif
