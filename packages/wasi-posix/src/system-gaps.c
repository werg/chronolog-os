/* SPDX-License-Identifier: MIT */
/* What else Unix programs call without asking whether it exists. Each does what a machine with one
 * process group, one CPU and no kernel services can do, or fails with the error it documents. */
#include <errno.h>
#include <fcntl.h>
#include <ftw.h>
#include <malloc.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#include <utmpx.h>
#include <wordexp.h>

#define W __attribute__((weak))
static int fail(int error) { errno = error; return -1; }

/* Every process is a group and a session of its own, so whoever makes one, or makes one of a child, has it. */
W pid_t setsid(void) { return getpid(); }
W pid_t getsid(pid_t pid) { return getpgid(pid); }
W int setpgid(pid_t pid, pid_t group) {
  if (pid == 0) pid = getpid();
  if (getpgid(pid) < 0) return -1;
  return group == 0 || group == pid ? 0 : fail(EPERM);
}
W pid_t setpgrp(void) { return getpgrp(); }
W pid_t gettid(void) { return getpid(); }
W int daemon(int nochdir, int noclose) {
  pid_t child = fork();
  if (child < 0) return -1;
  if (child) _exit(0);
  if (!nochdir && chdir("/")) return -1;
  if (!noclose) {
    int null = open("/dev/null", O_RDWR);
    if (null < 0) return -1;
    for (int fd = 0; fd < 3; fd++) if (dup2(null, fd) < 0) return -1;
    if (null > 2) close(null);
  }
  return 0;
}

/* A child's resource use is part of this process's (it runs on the same fuel), not known apart. */
W pid_t wait4(pid_t pid, int *status, int options, struct rusage *usage) {
  pid_t got = waitpid(pid, status, options);
  if (got > 0 && usage) memset(usage, 0, sizeof *usage);
  return got;
}
W pid_t wait3(int *status, int options, struct rusage *usage) { return wait4(-1, status, options, usage); }

/* A drive has no size (sys/statfs.h). */
W int statfs(const char *path, struct statfs *out) { (void)path; (void)out; return fail(ENOSYS); }
W int fstatfs(int fd, struct statfs *out) { (void)fd; (void)out; return fail(ENOSYS); }

/* One CPU and one priority. */
W int getpriority(int which, id_t who) { (void)which; (void)who; return 0; }
W int setpriority(int which, id_t who, int priority) { (void)which; (void)who; return priority == 0 ? 0 : fail(ENOSYS); }
W int nice(int by) { return by == 0 ? 0 : fail(ENOSYS); }
W int sched_get_priority_max(int policy) { return policy == SCHED_OTHER ? 0 : fail(EINVAL); }
W int sched_get_priority_min(int policy) { return policy == SCHED_OTHER ? 0 : fail(EINVAL); }
W int sched_getscheduler(pid_t pid) { (void)pid; return SCHED_OTHER; }
W int sched_setscheduler(pid_t pid, int policy, const struct sched_param *param) { (void)pid; (void)param; return policy == SCHED_OTHER ? 0 : fail(ENOSYS); }
W int sched_getparam(pid_t pid, struct sched_param *param) { (void)pid; memset(param, 0, sizeof *param); return 0; }
W int sched_setparam(pid_t pid, const struct sched_param *param) { (void)pid; (void)param; return fail(ENOSYS); }
W int sched_getaffinity(pid_t pid, size_t size, cpu_set_t *set) {
  (void)pid;
  if (size < sizeof(unsigned long)) return fail(EINVAL);
  memset(set, 0, size);
  *(unsigned char *)set = 1;
  return 0;
}
W int sched_setaffinity(pid_t pid, size_t size, const cpu_set_t *set) {
  (void)pid;
  return size && (*(const unsigned char *)set & 1) ? 0 : fail(EINVAL);
}
W int sched_getcpu(void) { return 0; }
W int getloadavg(double *load, int n) { (void)load; (void)n; return -1; }

W int getdtablesize(void) { return 1024; }

long __chronolog_real_sysconf(int) __asm__("sysconf");
/* wasi-libc has no limits to look up here, and answers with numbers of its own table. */
long sysconf(int name) {
  /* What a program that sizes its buffers by the memory may take for it: a GiB */
  const long memory = (1L << 30) / getpagesize();
  switch (name) {
    case _SC_OPEN_MAX: return getdtablesize();
    case _SC_CHILD_MAX: return 4096;
    case _SC_ARG_MAX: return 2 * 1024 * 1024;
    case _SC_LINE_MAX: return 2048;
    case _SC_PHYS_PAGES: return memory;
    case _SC_AVPHYS_PAGES: {
      long used = __builtin_wasm_memory_size(0);
      return used < memory ? memory - used : 0;
    }
    default: return __chronolog_real_sysconf(name);
  }
}
W int getrlimit(int resource, struct rlimit *limit) {
  limit->rlim_cur = limit->rlim_max = resource == RLIMIT_NOFILE ? 1024 : resource == RLIMIT_CORE ? 0 : RLIM_INFINITY;
  return 0;
}
W int setrlimit(int resource, const struct rlimit *limit) {
  struct rlimit now;
  getrlimit(resource, &now);
  return limit->rlim_cur == now.rlim_cur && limit->rlim_max == now.rlim_max ? 0 : fail(ENOSYS);
}

/* A write is in the process's file system when it returns. */
W void sync(void) {}
W int syncfs(int fd) { return fsync(fd); }

W int futimes(int fd, const struct timeval tv[2]) {
  struct timespec ts[2];
  if (tv) for (int i = 0; i < 2; i++) ts[i] = (struct timespec){tv[i].tv_sec, tv[i].tv_usec * 1000};
  return futimens(fd, tv ? ts : NULL);
}
W int lutimes(const char *path, const struct timeval tv[2]) {
  struct timespec ts[2];
  if (tv) for (int i = 0; i < 2; i++) ts[i] = (struct timespec){tv[i].tv_sec, tv[i].tv_usec * 1000};
  return utimensat(AT_FDCWD, path, tv ? ts : NULL, AT_SYMLINK_NOFOLLOW);
}
/* nftw's callback takes one argument more, and a Wasm call must match its function's type. */
static int (*ftw_visit)(const char *, const struct stat *, int);
static int ftw_step(const char *path, const struct stat *st, int type, struct FTW *at) { (void)at; return ftw_visit(path, st, type); }
W int ftw(const char *path, int (*fn)(const char *, const struct stat *, int), int fds) {
  int (*saved)(const char *, const struct stat *, int) = ftw_visit;
  ftw_visit = fn;
  int rc = nftw(path, ftw_step, fds, 0);
  ftw_visit = saved;
  return rc;
}

W char *get_current_dir_name(void) { return getcwd(NULL, 0); }
W int euidaccess(const char *path, int mode) { return access(path, mode); }
W int eaccess(const char *path, int mode) { return access(path, mode); }
W char *secure_getenv(const char *name) { return getenv(name); }
W void *valloc(size_t size) { return aligned_alloc(4096, size); }
W int ftrylockfile(FILE *f) { (void)f; return 0; }
W void flockfile(FILE *f) { (void)f; }
W void funlockfile(FILE *f) { (void)f; }
W int sethostname(const char *name, size_t n) { (void)name; (void)n; return fail(EPERM); }
W int chroot(const char *path) { (void)path; return fail(EPERM); }
W int settimeofday(const struct timeval *tv, const struct timezone *tz) { (void)tv; (void)tz; return fail(EPERM); }

W ssize_t getrandom(void *buf, size_t size, unsigned flags) {
  (void)flags;
  for (size_t at = 0; at < size;) {
    size_t n = size - at < 256 ? size - at : 256;
    if (getentropy((char *)buf + at, n)) return -1;
    at += n;
  }
  return (ssize_t)size;
}

/* Advice about memory the program keeps is heeded by doing nothing. */
W int madvise(void *at, size_t n, int advice) { (void)at; (void)n; (void)advice; return 0; }
W int posix_madvise(void *at, size_t n, int advice) { (void)at; (void)n; (void)advice; return 0; }

/* A password is read from the terminal with echo off, never from standard input. */
W char *getpass(const char *prompt) {
  static char line[128];
  int fd = open("/dev/tty", O_RDWR);
  if (fd < 0) return NULL;
  struct termios saved, quiet;
  tcgetattr(fd, &saved);
  quiet = saved;
  quiet.c_lflag &= ~(tcflag_t)(ECHO | ISIG);
  quiet.c_lflag |= ICANON;
  tcsetattr(fd, TCSAFLUSH, &quiet);
  dprintf(fd, "%s", prompt);
  ssize_t n = read(fd, line, sizeof line);
  if (n > 0 && (line[n - 1] == '\n' || n == (ssize_t)sizeof line)) n--;
  if (n >= 0) line[n] = '\0';
  tcsetattr(fd, TCSAFLUSH, &saved);
  dprintf(fd, "\n");
  close(fd);
  return n < 0 ? NULL : line;
}

/* There are no pseudo-terminals. */
W int posix_openpt(int flags) { (void)flags; return fail(ENOSYS); }
W int grantpt(int fd) { (void)fd; return fail(ENOTTY); }
W int unlockpt(int fd) { (void)fd; return fail(ENOTTY); }
W char *ptsname(int fd) { (void)fd; errno = ENOTTY; return NULL; }

/* Word expansion runs a shell on Unix; there is none to rely on here. */
W int wordexp(const char *restrict words, wordexp_t *restrict out, int flags) { (void)words; (void)out; (void)flags; return WRDE_NOSYS; }
W void wordfree(wordexp_t *w) { (void)w; }

/* Nobody is logged in and nothing records it. */
W void setutxent(void) {}
W void endutxent(void) {}
W struct utmpx *getutxent(void) { return NULL; }
W struct utmpx *getutxid(const struct utmpx *u) { (void)u; return NULL; }
W struct utmpx *getutxline(const struct utmpx *u) { (void)u; return NULL; }
W struct utmpx *pututxline(const struct utmpx *u) { (void)u; errno = EPERM; return NULL; }
W int utmpxname(const char *path) { (void)path; return fail(ENOTSUP); }
