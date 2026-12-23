#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <stdio.h>
#include <sys/types.h>
#include <pwd.h>
#include <grp.h>
#define W __attribute__((weak))
W int chown(const char *p, uid_t u, gid_t g) { (void)p; (void)u; (void)g; return 0; }
W int fchown(int f, uid_t u, gid_t g) { (void)f; (void)u; (void)g; return 0; }
/* Preview 1 has no permissions: a file can only be asked for the mode it already has (bzip2, on a copy).
 * wasi-libc's own chmod refuses that too; the linker sends calls here (--wrap in default.nix). */
#include <sys/stat.h>
static int same_mode(int failed, const struct stat *st, mode_t mode) {
  if (failed) return -1;
  if ((st->st_mode & 07777) == (mode & 07777)) return 0;
  errno = ENOSYS;
  return -1;
}
int __wrap_chmod(const char *p, mode_t m) { struct stat st; return same_mode(stat(p, &st), &st, m); }
int __wrap_fchmod(int f, mode_t m) { struct stat st; return same_mode(fstat(f, &st), &st, m); }
W int lchown(const char *p, uid_t u, gid_t g) { (void)p; (void)u; (void)g; return 0; }
W uid_t getuid(void) { return 0; }
W uid_t geteuid(void) { return 0; }
W gid_t getgid(void) { return 0; }
W gid_t getegid(void) { return 0; }
W int getresuid(uid_t *r, uid_t *e, uid_t *s) { *r = *e = *s = 0; return 0; }
W int getresgid(gid_t *r, gid_t *e, gid_t *s) { *r = *e = *s = 0; return 0; }
W void flockfile(FILE *f) { (void)f; }
W void funlockfile(FILE *f) { (void)f; }
W int getdtablesize(void) { return 1024; }
W struct passwd *getpwuid(uid_t u) { (void)u; errno = ENOENT; return NULL; }
W struct passwd *getpwnam(const char *n) { (void)n; errno = ENOENT; return NULL; }
W struct group *getgrgid(gid_t g) { (void)g; errno = ENOENT; return NULL; }
W struct group *getgrnam(const char *n) { (void)n; errno = ENOENT; return NULL; }
#include <signal.h>
#include <string.h>
#include <sys/stat.h>
W struct passwd *getpwent(void) { return NULL; }
W void setpwent(void) {}
W void endpwent(void) {}
W struct group *getgrent(void) { return NULL; }
W void setgrent(void) {}
W void endgrent(void) {}
W unsigned alarm(unsigned s) { (void)s; return 0; }
W mode_t umask(mode_t m) { (void)m; return 022; }
W int sigemptyset(sigset_t *s) { memset(s, 0, sizeof *s); return 0; }
W int sigfillset(sigset_t *s) { memset(s, 0xff, sizeof *s); return 0; }
W int sigaddset(sigset_t *s, int n) { (void)s; (void)n; return 0; }
W int sigdelset(sigset_t *s, int n) { (void)s; (void)n; return 0; }
W int sigismember(const sigset_t *s, int n) { (void)s; (void)n; return 0; }
W int sigprocmask(int h, const sigset_t *s, sigset_t *o) { (void)h; (void)s; if (o) memset(o, 0, sizeof *o); return 0; }
W int pthread_sigmask(int h, const sigset_t *s, sigset_t *o) { return sigprocmask(h, s, o); }
#include <stdlib.h>
#include <unistd.h>
#include <fcntl.h>
static void fill_template(char *t) {
  static const char chars[] = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  size_t n = strlen(t); unsigned char r[6];
  if (n < 6) return;
  getentropy(r, sizeof r);
  for (int i = 0; i < 6; i++) t[n - 6 + i] = chars[r[i] % 62];
}
W int mkstemp(char *t) {
  size_t n = strlen(t);
  if (n < 6 || strcmp(t + n - 6, "XXXXXX")) { errno = EINVAL; return -1; }
  char saved[7]; memcpy(saved, t + n - 6, 7);
  for (int tries = 0; tries < 100; tries++) {
    fill_template(t);
    int fd = open(t, O_RDWR | O_CREAT | O_EXCL, 0600);
    if (fd >= 0 || errno != EEXIST) return fd;
    memcpy(t + n - 6, saved, 7);
  }
  errno = EEXIST; return -1;
}
W char *mkdtemp(char *t) {
  size_t n = strlen(t);
  if (n < 6 || strcmp(t + n - 6, "XXXXXX")) { errno = EINVAL; return NULL; }
  for (int tries = 0; tries < 100; tries++) {
    fill_template(t);
    if (mkdir(t, 0700) == 0) return t;
    if (errno != EEXIST) return NULL;
    memcpy(t + n - 6, "XXXXXX", 7);
  }
  return NULL;
}
W FILE *tmpfile(void) {
  char path[] = "/tmp/tmpfileXXXXXX";
  int fd = mkstemp(path);
  if (fd < 0) return NULL;
  unlink(path);
  return fdopen(fd, "w+");
}
#include <sys/resource.h>
W int getpriority(int w, id_t who) { (void)w; (void)who; return 0; }
W int setpriority(int w, id_t who, int p) { (void)w; (void)who; (void)p; return 0; }
W int getrlimit(int r, struct rlimit *l) { (void)r; l->rlim_cur = l->rlim_max = RLIM_INFINITY; return 0; }
W int setrlimit(int r, const struct rlimit *l) { (void)r; (void)l; errno = ENOSYS; return -1; }
#include <time.h>
char *tzname[2] = { "UTC", "UTC" };
int daylight = 0;
long timezone = 0;
W void tzset(void) {}
#include <mntent.h>
W FILE *setmntent(const char *f, const char *m) { (void)f; (void)m; errno = ENOENT; return NULL; }
W struct mntent *getmntent(FILE *f) { (void)f; return NULL; }
W int endmntent(FILE *f) { (void)f; return 1; }
W char *hasmntopt(const struct mntent *m, const char *o) { (void)m; (void)o; return NULL; }
W int sigaction(int n, const struct sigaction *a, struct sigaction *o) {
  void (*prev)(int) = SIG_DFL;
  if (a) { prev = signal(n, a->sa_handler); if (prev == SIG_ERR) return -1; }
  else { prev = signal(n, SIG_DFL); if (prev == SIG_ERR) return -1; signal(n, prev); }
  if (o) { memset(o, 0, sizeof *o); o->sa_handler = prev; }
  return 0;
}

/* The runtime passes the working directory in PWD; wasi-libc otherwise starts at "/". The linker takes
 * this from the archive for every program (-u in default.nix). */
__attribute__((constructor)) void chronolog_compat_start(void) {
  const char *pwd = getenv("PWD");
  if (pwd && pwd[0] == '/') (void)!chdir(pwd);
  errno = 0; /* as a program finds it */
}

#include <fcntl.h>
#include <wasi/api.h>
/* The linker sends every exit and every open here (--wrap in packages/nix-autoport/default.nix). */

/* An exit status has 8 bits: exit(-1) is 255. */
_Noreturn void __real___wasi_proc_exit(__wasi_exitcode_t status);
_Noreturn void __wrap___wasi_proc_exit(__wasi_exitcode_t status) { __real___wasi_proc_exit(status & 0xff); }

/* open(path, 0) reads: O_RDONLY is 0 elsewhere, and a bit of its own in wasi-libc, which refuses 0. */
int __real___wasilibc_nocwd_openat_nomode(int fd, const char *path, int flags);
int __wrap___wasilibc_nocwd_openat_nomode(int fd, const char *path, int flags) {
  return __real___wasilibc_nocwd_openat_nomode(fd, path, flags & O_ACCMODE ? flags : flags | O_RDONLY);
}
