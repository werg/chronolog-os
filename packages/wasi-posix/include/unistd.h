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
long sysconf(int) __asm__("chronolog_sysconf");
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
int chdir(const char *);
char *getcwd(char *, size_t);
int fchdir(int);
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
int getlogin_r(char *, size_t);
pid_t setsid(void);
pid_t getsid(pid_t);
int setpgid(pid_t, pid_t);
pid_t setpgrp(void);
pid_t gettid(void);
int daemon(int, int);
uid_t getuid(void);
uid_t geteuid(void);
gid_t getgid(void);
gid_t getegid(void);
int getresuid(uid_t *, uid_t *, uid_t *);
int getresgid(gid_t *, gid_t *, gid_t *);
int setuid(uid_t);
int seteuid(uid_t);
int setgid(gid_t);
int setegid(gid_t);
int setreuid(uid_t, uid_t);
int setregid(gid_t, gid_t);
int setresuid(uid_t, uid_t, uid_t);
int setresgid(gid_t, gid_t, gid_t);
int getgroups(int, gid_t []);
int setgroups(size_t, const gid_t *);
int issetugid(void);
int chown(const char *, uid_t, gid_t);
int fchown(int, uid_t, gid_t);
int lchown(const char *, uid_t, gid_t);
int fchownat(int, const char *, uid_t, gid_t, int);
int chroot(const char *);
int getdtablesize(void);
int nice(int);
void sync(void);
int syncfs(int);
int pause(void);
unsigned alarm(unsigned);
#ifndef F_ULOCK
#define F_ULOCK 0
#define F_LOCK 1
#define F_TLOCK 2
#define F_TEST 3
#endif
int lockf(int, int, off_t);
char *getpass(const char *);
char *getusershell(void);
void setusershell(void);
void endusershell(void);
int sethostname(const char *, size_t);
char *get_current_dir_name(void);
int euidaccess(const char *, int);
int eaccess(const char *, int);
#ifdef __cplusplus
}
#endif
#endif
