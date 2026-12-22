/* SPDX-License-Identifier: MIT */
/* Nobody is logged in and nothing records it (system-gaps.c). */
#ifndef CHRONOLOG_POSIX_UTMPX_H
#define CHRONOLOG_POSIX_UTMPX_H
#include <sys/types.h>
#include <sys/time.h>
#ifdef __cplusplus
extern "C" {
#endif
#define EMPTY 0
#define RUN_LVL 1
#define BOOT_TIME 2
#define NEW_TIME 3
#define OLD_TIME 4
#define INIT_PROCESS 5
#define LOGIN_PROCESS 6
#define USER_PROCESS 7
#define DEAD_PROCESS 8
struct utmpx {
  short ut_type;
  pid_t ut_pid;
  char ut_line[32], ut_id[4], ut_user[32], ut_host[256];
  struct { short e_termination, e_exit; } ut_exit;
  int ut_session;
  struct timeval ut_tv;
};
void setutxent(void);
void endutxent(void);
struct utmpx *getutxent(void);
struct utmpx *getutxid(const struct utmpx *);
struct utmpx *getutxline(const struct utmpx *);
struct utmpx *pututxline(const struct utmpx *);
int utmpxname(const char *);
#ifdef __cplusplus
}
#endif
#endif
