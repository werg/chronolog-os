/* SPDX-License-Identifier: MIT */
/* What the library knows of wasi-libc's threads. */
#ifndef CHRONOLOG_POSIX_THREADS_H
#define CHRONOLOG_POSIX_THREADS_H
#ifdef _REENTRANT

#include <pthread.h>
#include <stdint.h>
#include "internal.h"

/* The beginning of wasi-libc's `struct pthread` (musl/src/internal/pthread_impl.h). */
struct chronolog_thread {
  struct chronolog_thread *self, *prev, *next;
  uintptr_t sysinfo, canary;
  int tid; /* 0: it has ended */
  int errno_val;
  volatile int detach_state, cancel;
  volatile unsigned char canceldisable, cancelasync, flags;
  unsigned char *map_base;
  size_t map_size;
  void *stack;
  size_t stack_size, guard_size;
  void *result;
  struct __ptcb *cancelbuf; /* what pthread_cleanup_push has, the last first */
};

/* A `_Thread_local` variable of another thread. A thread's block of them has its `struct pthread` in it. */
#define THREADS_OWN(thread, variable) ((__typeof__(&(variable)))((char *)&(variable) + ((char *)(thread) - (char *)pthread_self())))

/* The calling thread ends, whatever it is in the middle of. */
int32_t __chronolog_ext_thread_exit(void) CHRONOLOG_EXT(thread_exit);
/* Ends the wait that another thread may be in: its call answers EAGAIN, futex_wait 0. */
int32_t __chronolog_ext_thread_interrupt(int32_t tid) CHRONOLOG_EXT(thread_interrupt);
/* 0: woken or interrupted, 2: the time was over. A negative time has no end. */
int32_t __chronolog_ext_futex_wait(int *at, int64_t nanoseconds) CHRONOLOG_EXT(futex_wait);
int32_t __chronolog_ext_futex_wake(int *at, int32_t count) CHRONOLOG_EXT(futex_wake);

/* A wait of `t` ends, for a signal or because it is cancelled. Weak: only a program that starts threads has it, or another thread. */
__attribute__((weak)) int __chronolog_thread_wakes(pthread_t t);

/* signal.c: the signals a thread blocks, which one that it starts blocks too, and a signal for one thread. */
unsigned long long __chronolog_signals_blocked(void);
void __chronolog_signals_begin(unsigned long long blocked);
void __chronolog_signals_direct(pthread_t t, int sig);
/* The timer's thread takes no signal, and gives the process a timer signal (SIGALRM, SIGVTALRM, SIGPROF, or custom). */
void __chronolog_signals_apart(void);
int __chronolog_signals_is_apart(void);
void __chronolog_signals_timer(int sig);
__attribute__((weak)) void __chronolog_timers_check(void);
__attribute__((weak)) void __chronolog_timers_drained(void);

#endif
#endif
