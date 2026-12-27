/* SPDX-License-Identifier: MIT */
/* Descriptors and process identity over wasi_ext: pipe, dup, getpid, the child table. */
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <unistd.h>
#include <wasi/api.h>
#include "internal.h"

#define MAX_FDS 1024
__attribute__((weak)) rlim_t __chronolog_rlimit_cur(int resource);
static int max_open_fds(void) {
  if (!__chronolog_rlimit_cur) return MAX_FDS;
  rlim_t lim = __chronolog_rlimit_cur(RLIMIT_NOFILE);
  return lim < MAX_FDS ? (int)lim : MAX_FDS;
}
/* As many as a `posix-processes-v1` run allows; another run's posix_spawn answers EAGAIN past 128. */
#define MAX_CHILDREN 4096

static unsigned char cloexec[MAX_FDS / 8];
static int children[MAX_CHILDREN];
static int child_count;

void __chronolog_cloexec_set(int fd, int on) {
  if (fd < 0 || fd >= MAX_FDS) return;
  if (on) cloexec[fd / 8] |= 1u << (fd % 8);
  else cloexec[fd / 8] &= ~(1u << (fd % 8));
}

int __chronolog_cloexec_get(int fd) {
  return fd >= 0 && fd < MAX_FDS && (cloexec[fd / 8] >> (fd % 8)) & 1;
}

/* posix_spawn refuses a child with EAGAIN when the table is full, before the child runs, so a
 * child's status is never lost: every spawned child stays waitable. */
int __chronolog_child_room(void) { return child_count < MAX_CHILDREN; }

void __chronolog_child_add(int pid) {
  if (child_count < MAX_CHILDREN) children[child_count++] = pid;
  else abort(); /* unreachable: spawn checks __chronolog_child_room first, wait re-adds what it took */
}

int __chronolog_child_known(int pid) {
  for (int i = 0; i < child_count; i++) if (children[i] == pid) return 1;
  return 0;
}

void __chronolog_child_none(void) { child_count = 0; }

int __chronolog_child_take(int pid) {
  for (int i = 0; i < child_count; i++) {
    if (pid > 0 && children[i] != pid) continue;
    int found = children[i];
    memmove(children + i, children + i + 1, (size_t)(child_count - i - 1) * sizeof *children);
    child_count--;
    return found;
  }
  return 0;
}

static int fail(int error) {
  errno = error;
  return -1;
}

static int is_open(int fd) {
  __wasi_fdstat_t st;
  return __wasi_fd_fdstat_get(fd, &st) != __WASI_ERRNO_BADF;
}

int pipe2(int fds[2], int flags) {
  if (flags & ~(O_NONBLOCK | O_CLOEXEC)) return fail(EINVAL);
  int32_t out[2];
  int rc = __chronolog_ext_pipe(out);
  if (rc) return fail(rc);
  int lim = max_open_fds();
  if (out[0] >= lim || out[1] >= lim) {
    close(out[0]);
    close(out[1]);
    return fail(EMFILE);
  }
  fds[0] = out[0];
  fds[1] = out[1];
  __chronolog_cloexec_set(fds[0], (flags & O_CLOEXEC) != 0);
  __chronolog_cloexec_set(fds[1], (flags & O_CLOEXEC) != 0);
  /* The ends wait in a one-shot run, unless asked not to; in a resident process they never do. */
  if (flags & O_NONBLOCK) for (int i = 0; i < 2; i++) fcntl(fds[i], F_SETFL, O_NONBLOCK);
  return 0;
}

int pipe(int fds[2]) { return pipe2(fds, 0); }

static int dup_at(int fd, int min, int close_on_exec) {
  int lim = max_open_fds();
  if (min < 0 || min >= MAX_FDS) return fail(EINVAL);
  if (!is_open(fd)) return fail(EBADF);
  if (min >= lim) return fail(EMFILE);
  for (int to = min; to < lim; to++) {
    if (is_open(to)) continue;
    int rc = __chronolog_ext_dup2(fd, to);
    if (rc) return fail(rc);
    __chronolog_cloexec_set(to, close_on_exec);
    return to;
  }
  return fail(EMFILE);
}

int dup(int fd) { return dup_at(fd, 0, 0); }

int dup2(int from, int to) {
  if (to < 0 || to >= max_open_fds()) return fail(EBADF);
  int rc = __chronolog_ext_dup2(from, to);
  if (rc) return fail(rc);
  if (from != to) __chronolog_cloexec_set(to, 0);
  return to;
}

int dup3(int from, int to, int flags) {
  if (from == to || (flags & ~O_CLOEXEC)) return fail(EINVAL);
  if (dup2(from, to) < 0) return -1;
  __chronolog_cloexec_set(to, (flags & O_CLOEXEC) != 0);
  return to;
}

/* wasi-libc's fcntl plus F_DUPFD, F_DUPFD_CLOEXEC, record locks and a tracked close-on-exec bit. */
int fcntl(int fd, int cmd, ...) {
  va_list ap;
  va_start(ap, cmd);
  int locking = cmd == F_GETLK || cmd == F_SETLK || cmd == F_SETLKW;
  struct flock *lock = locking ? va_arg(ap, struct flock *) : NULL;
  int arg = cmd == F_GETFD || cmd == F_GETFL || locking ? 0 : va_arg(ap, int);
  va_end(ap);
  switch (cmd) {
  case F_DUPFD:
  case F_DUPFD_CLOEXEC:
    return dup_at(fd, arg, cmd == F_DUPFD_CLOEXEC);
  case F_GETFD:
    if (!is_open(fd)) return fail(EBADF);
    return __chronolog_cloexec_get(fd) ? FD_CLOEXEC : 0;
  case F_SETFD:
    if (!is_open(fd)) return fail(EBADF);
    __chronolog_cloexec_set(fd, arg & FD_CLOEXEC);
    return 0;
  case F_GETFL: {
    __wasi_fdstat_t st;
    int rc = __wasi_fd_fdstat_get(fd, &st);
    if (rc) return fail(rc);
    int flags = st.fs_flags;
    if (st.fs_rights_base & (__WASI_RIGHTS_FD_READ | __WASI_RIGHTS_FD_READDIR))
      flags |= st.fs_rights_base & __WASI_RIGHTS_FD_WRITE ? O_RDWR : O_RDONLY;
    else if (st.fs_rights_base & __WASI_RIGHTS_FD_WRITE)
      flags |= O_WRONLY;
    else
      flags |= O_SEARCH;
    return flags;
  }
  case F_SETFL: {
    __wasi_fdstat_t st;
    int rc = __wasi_fd_fdstat_get(fd, &st);
    if (rc) return fail(rc);
    rc = __wasi_fd_fdstat_set_flags(fd, arg & 0xfff);
    if (rc) return fail(rc);
    return 0;
  }
  case F_GETLK:
  case F_SETLK:
  case F_SETLKW:
    return __chronolog_record_lock(fd, cmd, lock);
  default:
    return fail(EINVAL);
  }
}

static int32_t ids[2] = {-1, -1};
void __chronolog_ids_none(void) { ids[0] = ids[1] = -1; }

static void load_ids(void) {
  if (ids[0] < 0 && __chronolog_ext_proc_ids(ids)) ids[0] = ids[1] = 0;
}

pid_t getpid(void) { load_ids(); return ids[0]; }
pid_t getppid(void) { load_ids(); return ids[1]; }

/* Process groups and sessions, which children are born into. */
static pid_t place(pid_t pid, int session) {
  int32_t is[2];
  int rc = pid < 0 ? ESRCH : __chronolog_ext_proc_group(pid, is);
  return rc ? fail(rc) : is[session];
}
pid_t getpgrp(void) { return place(0, 0); }
pid_t getpgid(pid_t pid) { return place(pid, 0); }
pid_t getsid(pid_t pid) { return place(pid, 1); }
int setpgid(pid_t pid, pid_t group) {
  int rc = pid < 0 || group < 0 ? EINVAL : __chronolog_ext_setpgid(pid, group);
  return rc ? fail(rc) : 0;
}
pid_t setpgrp(void) { return setpgid(0, 0); }
/* The runtime's answers one that leads a session already, which on Linux is an error. */
pid_t setsid(void) {
  int32_t session;
  int rc = getpgrp() == getpid() ? EPERM : __chronolog_ext_setsid(&session);
  return rc ? fail(rc) : session;
}

int __chronolog_command_path(const char *path, char *out, size_t cap) {
  static const char *const dirs[] = {"/pkg/", "/bin/", "/usr/bin/", "/usr/local/bin/", "/sbin/", "/usr/sbin/"};
  while (path[0] == '/' && path[1] == '/') path++;
  const char *name = strchr(path, '/') ? NULL : path;
  for (size_t i = 0; !name && i < sizeof dirs / sizeof *dirs; i++) {
    size_t n = strlen(dirs[i]);
    if (!strncmp(path, dirs[i], n) && path[n] && !strchr(path + n, '/')) name = path + n;
  }
  size_t len = strlen(name ? name : path);
  if (!len) return ENOENT;
  if (!name) {
    /* A program file, such as ./hello or /mnt/shared/bin/tool. */
    if (len >= cap) return ENAMETOOLONG;
    memcpy(out, path, len + 1);
    return 0;
  }
  if (len > 64) return ENOENT;
  memcpy(out, "/pkg/", 5);
  memcpy(out + 5, name, len + 1);
  return 0;
}

/* The OS names the account running the command in USER (LOGNAME where a caller sets it). */
char *getlogin(void) {
  char *name = getenv("LOGNAME");
  if (!name || !*name) name = getenv("USER");
  if (!name || !*name) { errno = ENXIO; return NULL; }
  return name;
}
