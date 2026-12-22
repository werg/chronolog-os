/* SPDX-License-Identifier: MIT */
#include_next <sched.h>
#ifndef CHRONOLOG_POSIX_SCHED_H
#define CHRONOLOG_POSIX_SCHED_H
#include <sys/types.h>
#ifdef __cplusplus
extern "C" {
#endif
#define SCHED_OTHER 0
#define SCHED_FIFO 1
#define SCHED_RR 2
#define SCHED_BATCH 3
#define SCHED_IDLE 5
int sched_get_priority_max(int);
int sched_get_priority_min(int);
int sched_getparam(pid_t, struct sched_param *);
int sched_setparam(pid_t, const struct sched_param *);
int sched_getscheduler(pid_t);
int sched_setscheduler(pid_t, int, const struct sched_param *);
#ifndef CPU_SETSIZE
#define CPU_SETSIZE 1024
typedef struct cpu_set_t { unsigned long __bits[CPU_SETSIZE / (8 * sizeof(long))]; } cpu_set_t;
#define __CPU_WORD(i, set) ((set)->__bits[(size_t)(i) / (8 * sizeof(long))])
#define __CPU_BIT(i) (1UL << ((size_t)(i) % (8 * sizeof(long))))
#define CPU_SET(i, set) ((size_t)(i) < CPU_SETSIZE ? (void)(__CPU_WORD(i, set) |= __CPU_BIT(i)) : (void)0)
#define CPU_CLR(i, set) ((size_t)(i) < CPU_SETSIZE ? (void)(__CPU_WORD(i, set) &= ~__CPU_BIT(i)) : (void)0)
#define CPU_ISSET(i, set) ((size_t)(i) < CPU_SETSIZE && (__CPU_WORD(i, set) & __CPU_BIT(i)) != 0)
#define CPU_ZERO(set) __builtin_memset((set), 0, sizeof(cpu_set_t))
static __inline int __chronolog_cpu_count(const cpu_set_t *set) {
  int n = 0;
  for (size_t i = 0; i < sizeof set->__bits / sizeof *set->__bits; i++) n += __builtin_popcountl(set->__bits[i]);
  return n;
}
#define CPU_COUNT(set) __chronolog_cpu_count(set)
#endif
int sched_getaffinity(pid_t, size_t, cpu_set_t *);
int sched_setaffinity(pid_t, size_t, const cpu_set_t *);
int sched_getcpu(void);
#ifdef __cplusplus
}
#endif
#endif
