#include_next <sys/resource.h>
#ifndef CHRONOLOG_WRAP_SYS_RESOURCE_H
#define CHRONOLOG_WRAP_SYS_RESOURCE_H
#include <sys/types.h>
#ifdef __cplusplus
extern "C" {
#endif
#ifndef PRIO_PROCESS
#define PRIO_PROCESS 0
#define PRIO_PGRP 1
#define PRIO_USER 2
#endif
int getpriority(int, id_t); int setpriority(int, id_t, int);
#ifndef RLIMIT_NOFILE
typedef unsigned long long rlim_t;
struct rlimit { rlim_t rlim_cur; rlim_t rlim_max; };
#define RLIM_INFINITY (~0ULL)
#define RLIMIT_CPU 0
#define RLIMIT_FSIZE 1
#define RLIMIT_DATA 2
#define RLIMIT_STACK 3
#define RLIMIT_CORE 4
#define RLIMIT_NOFILE 7
#define RLIMIT_AS 9
int getrlimit(int, struct rlimit *); int setrlimit(int, const struct rlimit *);
#endif
#ifndef RLIM_SAVED_CUR
#define RLIM_SAVED_CUR RLIM_INFINITY
#define RLIM_SAVED_MAX RLIM_INFINITY
#endif
#ifdef __cplusplus
}
#endif
#endif
