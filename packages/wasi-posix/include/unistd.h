/* SPDX-License-Identifier: MIT */
/* chronolog-posix: descriptors, process identity and exec-as-spawn (CONTRACT.md). */
/* Our getpid is real (wasi_ext.proc_ids); this only selects wasi-libc's plain declaration. */
#ifndef _WASI_EMULATED_GETPID
#define _WASI_EMULATED_GETPID
#endif
#include_next <unistd.h>
#ifndef CHRONOLOG_POSIX_UNISTD_H
#define CHRONOLOG_POSIX_UNISTD_H
#ifdef __cplusplus
extern "C" {
#endif
int access(const char *, int) __asm__("chronolog_access");
int faccessat(int, const char *, int, int) __asm__("chronolog_faccessat");
int pipe(int [2]);
int pipe2(int [2], int);
int dup(int);
int dup2(int, int);
int dup3(int, int, int);
pid_t getpid(void);
pid_t getppid(void);
pid_t getpgrp(void);
pid_t getpgid(pid_t);
pid_t tcgetpgrp(int);
int tcsetpgrp(int, pid_t);
char *ttyname(int);
int ttyname_r(int, char *, size_t);
pid_t fork(void);
pid_t vfork(void);
int execve(const char *, char *const [], char *const []);
int execv(const char *, char *const []);
int execle(const char *, const char *, ...);
int execl(const char *, const char *, ...);
int execvp(const char *, char *const []);
int execlp(const char *, const char *, ...);
int execvpe(const char *, char *const [], char *const []);
char *getlogin(void);
#ifdef __cplusplus
}
#endif
#endif
