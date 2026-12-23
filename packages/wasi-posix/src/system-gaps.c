/* SPDX-License-Identifier: MIT */
/* What else Unix programs call without asking whether it exists. Each does what a machine with one
 * process group, one CPU and no kernel services can do, or fails with the error it documents. */
#include <errno.h>
#include <fcntl.h>
#include <ftw.h>
#include <malloc.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/random.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#include <utmpx.h>
#include <wordexp.h>

#define W __attribute__((weak))
static int fail(int error) { errno = error; return -1; }

/* Every process is its own group's leader and there is one session, so a new one is refused as
 * POSIX says it is for a group leader. */
W pid_t setsid(void) { return fail(EPERM); }
W pid_t getsid(pid_t pid) { return getpgid(pid); }
W int setpgid(pid_t pid, pid_t group) {
  pid_t self = getpid();
  if (pid != 0 && pid != self) return fail(ESRCH);
  return group == 0 || group == self ? 0 : fail(EPERM);
}
W pid_t setpgrp(void) { return getpgrp(); }
W pid_t gettid(void) { return getpid(); }
W int daemon(int nochdir, int noclose) { (void)nochdir; (void)noclose; return fail(ENOSYS); }

/* A child's resource use is part of this process's (it runs on the same fuel), not known apart. */
W pid_t wait4(pid_t pid, int *status, int options, struct rusage *usage) {
  pid_t got = waitpid(pid, status, options);
  if (got > 0 && usage) memset(usage, 0, sizeof *usage);
  return got;
}
W pid_t wait3(int *status, int options, struct rusage *usage) { return wait4(-1, status, options, usage); }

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
W int getrlimit(int resource, struct rlimit *limit) {
  limit->rlim_cur = limit->rlim_max = resource == RLIMIT_NOFILE ? 1024 : resource == RLIMIT_CORE ? 0 : RLIM_INFINITY;
  return 0;
}
W int setrlimit(int resource, const struct rlimit *limit) {
  struct rlimit now;
  getrlimit(resource, &now);
  return limit->rlim_cur == now.rlim_cur && limit->rlim_max == now.rlim_max ? 0 : fail(ENOSYS);
}

/* Locks: the runtime has none to take. */
W int flock(int fd, int operation) { (void)fd; return (operation & ~LOCK_NB) == LOCK_UN ? 0 : fail(ENOSYS); }
W int lockf(int fd, int operation, off_t size) { (void)fd; (void)size; return operation == F_ULOCK ? 0 : fail(ENOSYS); }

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
W void *memalign(size_t align, size_t size) { return aligned_alloc(align, size); }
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

/* No timer interrupts a program (CONTRACT.md#signals); turning one off is done already. */
W int getitimer(int which, struct itimerval *now) { (void)which; memset(now, 0, sizeof *now); return 0; }
W int setitimer(int which, const struct itimerval *restrict next, struct itimerval *restrict old) {
  if (old) getitimer(which, old);
  return next->it_value.tv_sec || next->it_value.tv_usec ? fail(ENOSYS) : 0;
}

W int ppoll(struct pollfd *fds, nfds_t n, const struct timespec *timeout, const sigset_t *mask) {
  sigset_t saved;
  int ms = !timeout ? -1 : timeout->tv_sec > 2000000 ? 2000000000 : (int)(timeout->tv_sec * 1000 + (timeout->tv_nsec + 999999) / 1000000);
  if (mask) sigprocmask(SIG_SETMASK, mask, &saved);
  int rc = poll(fds, n, ms), error = errno;
  if (mask) sigprocmask(SIG_SETMASK, &saved, NULL);
  errno = error;
  return rc;
}
