/* SPDX-License-Identifier: MIT */
/* posix_spawn over wasi_ext.posix_spawn, with a copy of this process's descriptor table; file actions edit that copy. The kernel gives
 * the child this process's directory, umask and signal masks, closes what is close-on-exec, and starts a script's interpreter. */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <wasi/api.h>
#include "internal.h"

extern char **environ;
enum { FA_CLOSE, FA_DUP2, FA_OPEN, FA_CHDIR };

struct __cposix_spawn_action {
  int kind, fd, newfd, oflag;
  mode_t mode;
  char *path;
};

int posix_spawnattr_init(posix_spawnattr_t *attr) { memset(attr, 0, sizeof *attr); return 0; }
int posix_spawnattr_destroy(posix_spawnattr_t *attr) { (void)attr; return 0; }

int posix_spawnattr_setflags(posix_spawnattr_t *attr, short flags) {
  if ((unsigned short)flags & ~0xffu) return EINVAL;
  attr->__flags = flags;
  return 0;
}
int posix_spawnattr_getflags(const posix_spawnattr_t *restrict attr, short *restrict flags) { *flags = (short)attr->__flags; return 0; }
int posix_spawnattr_setpgroup(posix_spawnattr_t *attr, pid_t pgrp) { attr->__pgrp = pgrp; return 0; }
int posix_spawnattr_getpgroup(const posix_spawnattr_t *restrict attr, pid_t *restrict pgrp) { *pgrp = attr->__pgrp; return 0; }
int posix_spawnattr_setsigmask(posix_spawnattr_t *restrict attr, const sigset_t *restrict mask) { attr->__mask = *mask; return 0; }
int posix_spawnattr_getsigmask(const posix_spawnattr_t *restrict attr, sigset_t *restrict mask) { *mask = attr->__mask; return 0; }
int posix_spawnattr_setsigdefault(posix_spawnattr_t *restrict attr, const sigset_t *restrict def) { attr->__def = *def; return 0; }
int posix_spawnattr_getsigdefault(const posix_spawnattr_t *restrict attr, sigset_t *restrict def) { *def = attr->__def; return 0; }

int posix_spawn_file_actions_init(posix_spawn_file_actions_t *fa) { memset(fa, 0, sizeof *fa); return 0; }

int posix_spawn_file_actions_destroy(posix_spawn_file_actions_t *fa) {
  for (int i = 0; i < fa->__count; i++) free(fa->__actions[i].path);
  free(fa->__actions);
  memset(fa, 0, sizeof *fa);
  return 0;
}

static int add(posix_spawn_file_actions_t *fa, struct __cposix_spawn_action action, const char *path) {
  if (fa->__count == fa->__capacity) {
    int capacity = fa->__capacity ? fa->__capacity * 2 : 4;
    struct __cposix_spawn_action *next = realloc(fa->__actions, (size_t)capacity * sizeof *next);
    if (!next) return ENOMEM;
    fa->__actions = next;
    fa->__capacity = capacity;
  }
  if (path && !(action.path = strdup(path))) return ENOMEM;
  fa->__actions[fa->__count++] = action;
  return 0;
}

int posix_spawn_file_actions_addclose(posix_spawn_file_actions_t *fa, int fd) {
  if (fd < 0) return EBADF;
  return add(fa, (struct __cposix_spawn_action){.kind = FA_CLOSE, .fd = fd}, NULL);
}

int posix_spawn_file_actions_adddup2(posix_spawn_file_actions_t *fa, int fd, int newfd) {
  if (fd < 0 || newfd < 0) return EBADF;
  return add(fa, (struct __cposix_spawn_action){.kind = FA_DUP2, .fd = fd, .newfd = newfd}, NULL);
}

int posix_spawn_file_actions_addopen(posix_spawn_file_actions_t *restrict fa, int fd, const char *restrict path, int oflag, mode_t mode) {
  if (fd < 0) return EBADF;
  if (!path) return EINVAL;
  return add(fa, (struct __cposix_spawn_action){.kind = FA_OPEN, .fd = fd, .oflag = oflag, .mode = mode}, path);
}

int posix_spawn_file_actions_addchdir_np(posix_spawn_file_actions_t *restrict fa, const char *restrict path) {
  if (!path) return EINVAL;
  return add(fa, (struct __cposix_spawn_action){.kind = FA_CHDIR}, path);
}

/* What the host passes a child (posix-processes-v1). A run without it refuses past 64 KiB: EINVAL. */
#define SPAWN_BYTES (2 * 1024 * 1024)

struct buffer { char *data; size_t len, cap; };

static int append(struct buffer *b, const char *s, size_t n) {
  if (b->len + n > b->cap) {
    size_t cap = b->cap ? b->cap * 2 : 256;
    while (cap < b->len + n) cap *= 2;
    char *next = realloc(b->data, cap);
    if (!next) return ENOMEM;
    b->data = next;
    b->cap = cap;
  }
  memcpy(b->data + b->len, s, n);
  b->len += n;
  return 0;
}

static int is_open(int fd) {
  __wasi_fdstat_t st;
  return __wasi_fd_fdstat_get(fd, &st) != __WASI_ERRNO_BADF;
}

/* What the child's descriptor table will hold at `fd`, as the actions so far leave it. */
enum { FD_UNKNOWN, FD_OPEN, FD_CLOSED };
#define TRACKED_FDS 1024

static int child_open(unsigned char *state, int fd) {
  if (fd < 0 || fd >= TRACKED_FDS) return 1;
  if (state[fd] == FD_UNKNOWN) state[fd] = is_open(fd) ? FD_OPEN : FD_CLOSED;
  return state[fd] == FD_OPEN;
}

static void child_set(unsigned char *state, int fd, int open) {
  if (fd >= 0 && fd < TRACKED_FDS) state[fd] = open ? FD_OPEN : FD_CLOSED;
}

/* Moves a descriptor of this process's own to one that no action names, so that none can replace it or take it for the child's.
 * It closes with the program that starts. */
static int aside(int fd, int above) {
  int moved = fd < 0 ? fd : fcntl(fd, F_DUPFD_CLOEXEC, above), saved = errno;
  if (fd >= 0) close(fd);
  errno = saved;
  return moved;
}

/* `pid` is NULL for exec: the program takes this process's place instead of starting beside it. */
static int spawn_in(char *path, pid_t *restrict pid, const char *command, const posix_spawn_file_actions_t *fa,
                    const posix_spawnattr_t *restrict attr, char *const argv[], char *const envp[]) {
  if (!*command) return ENOENT;
  if (strlen(command) >= PATH_MAX) return ENAMETOOLONG;
  int rc = 0, flags = attr ? attr->__flags : 0;
  /* The directories of the OS's commands; a name alone is a file in the child's directory */
  if (*command == '/') rc = __chronolog_command_path(command, path, PATH_MAX);
  else strcpy(path, command);
  if (rc) return rc;
  /* Every child stays waitable: refuse one the child table cannot hold, before it runs. */
  if (pid && !__chronolog_child_room()) return EAGAIN;
  /* There are no user IDs and no schedulers to set. */
  if (flags & (POSIX_SPAWN_SETSCHEDPARAM | POSIX_SPAWN_SETSCHEDULER)) return ENOTSUP;
  if (flags & POSIX_SPAWN_SETPGROUP && attr->__pgrp < 0) return EINVAL;
  struct buffer args = {0}, env = {0};
  struct chronolog_action *actions = NULL;
  int count = 0, opened[64], open_count = 0, dir = AT_FDCWD;
  /* As in glibc and musl, closing a descriptor the child does not have (never open, or closed by
   * an earlier action) is no error: such a close is left out of the actions the host runs. */
  static unsigned char state[TRACKED_FDS];
  memset(state, FD_UNKNOWN, sizeof state);
  for (char *const *a = argv; *a; a++) if ((rc = append(&args, *a, strlen(*a) + 1))) goto done;
  for (char *const *e = envp ? envp : environ; e && *e; e++) {
    if (!strchr(*e, '=') || **e == '=') { rc = EINVAL; goto done; }
    if ((rc = append(&env, *e, strlen(*e) + 1))) goto done;
  }
  if (args.len > SPAWN_BYTES || env.len > SPAWN_BYTES) { rc = E2BIG; goto done; }
  if (!(actions = malloc((size_t)((fa ? fa->__count : 0) + 4) * sizeof *actions))) { rc = ENOMEM; goto done; }
  int above = 3, last_relative = -1;
  for (int i = 0; fa && i < fa->__count; i++) {
    const struct __cposix_spawn_action *a = &fa->__actions[i];
    if (a->kind != FA_CHDIR && a->fd >= above) above = a->fd + 1;
    if (a->kind == FA_DUP2 && a->newfd >= above) above = a->newfd + 1;
    if (a->kind == FA_OPEN && *a->path != '/') last_relative = i;
  }
  for (int i = 0; fa && i < fa->__count; i++) {
    const struct __cposix_spawn_action *a = &fa->__actions[i];
    if (a->kind == FA_CLOSE) {
      if (!child_open(state, a->fd)) continue;
      actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_CLOSE, a->fd, 0};
      child_set(state, a->fd, 0);
      continue;
    }
    if (a->kind == FA_DUP2) {
      actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_DUP2, a->fd, a->newfd};
      child_set(state, a->newfd, 1);
      continue;
    }
    if (a->kind == FA_CHDIR) {
      if (!*a->path) { rc = ENOENT; goto done; }
      actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_CHDIR, (int32_t)a->path, (int32_t)strlen(a->path)};
      /* This process opens the child's files, from the child's directory */
      if (i > last_relative) continue;
    }
    if (open_count == 64) { rc = EMFILE; goto done; }
    int fd = aside(a->kind == FA_CHDIR ? openat(dir, a->path, O_RDONLY | O_DIRECTORY) : openat(dir, a->path, a->oflag, a->mode), above);
    if (fd < 0) { rc = errno; goto done; }
    opened[open_count++] = fd;
    if (a->kind == FA_CHDIR) { dir = fd; continue; }
    actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_DUP2, fd, a->fd};
    child_set(state, a->fd, 1);
  }
  actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_ENV, (int32_t)env.data, (int32_t)env.len};
  if (flags & POSIX_SPAWN_SETSIGMASK)
    actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_BLOCK, (int32_t)attr->__mask.__bits[0], (int32_t)attr->__mask.__bits[1]};
  if (flags & POSIX_SPAWN_SETSIGDEF)
    actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_DEFAULT, (int32_t)attr->__def.__bits[0], (int32_t)attr->__def.__bits[1]};
  if (flags & (POSIX_SPAWN_SETSID | POSIX_SPAWN_SETPGROUP))
    actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_GROUP, flags & POSIX_SPAWN_SETSID ? -1 : attr->__pgrp, 0};
  if (!pid) rc = __chronolog_ext_exec(path, strlen(path), args.data ? args.data : "", args.len, actions, (size_t)count);
  else {
    int32_t child = 0;
    rc = __chronolog_ext_spawn(path, strlen(path), args.data ? args.data : "", args.len, actions, (size_t)count, &child);
    if (!rc) {
      __chronolog_child_add(child);
      *pid = child;
    }
  }
done:
  for (int i = 0; i < open_count; i++) close(opened[i]);
  free(args.data);
  free(env.data);
  free(actions);
  return rc;
}

/* The path's buffer is on the heap: a child may be spawned from deep in a program's stack (a signal handler, a nested popen). */
static int spawn(pid_t *restrict pid, const char *command, const posix_spawn_file_actions_t *fa,
                 const posix_spawnattr_t *restrict attr, char *const argv[], char *const envp[]) {
  char *path = malloc(PATH_MAX);
  if (!path) return ENOMEM;
  int rc = spawn_in(path, pid, command, fa, attr, argv, envp);
  free(path);
  return rc;
}

/* A file that is neither a program nor names an interpreter is the shell's, where a file is looked up (execvp, posix_spawnp). */
static int spawn_or_shell(pid_t *restrict pid, const char *command, const posix_spawn_file_actions_t *fa,
                          const posix_spawnattr_t *restrict attr, char *const argv[], char *const envp[]) {
  int rc = spawn(pid, command, fa, attr, argv, envp), count = 0;
  if (rc != ENOEXEC) return rc;
  while (argv[count]) count++;
  char **run = malloc((size_t)(count + 3) * sizeof *run);
  if (!run) return ENOMEM;
  run[0] = "/bin/sh";
  run[1] = (char *)command;
  if (count) memcpy(run + 2, argv + 1, (size_t)count * sizeof *run);
  else run[2] = NULL;
  rc = spawn(pid, run[0], fa, attr, run, envp);
  free(run);
  return rc;
}

int __chronolog_exec(const char *command, char *const argv[], char *const envp[]) { return spawn(NULL, command, NULL, NULL, argv, envp); }

int posix_spawn(pid_t *restrict pid, const char *restrict path, const posix_spawn_file_actions_t *fa,
                const posix_spawnattr_t *restrict attr, char *const argv[restrict], char *const envp[restrict]) {
  pid_t child;
  return spawn(pid ? pid : &child, path, fa, attr, argv, envp);
}

/* Whether PATH's directory `dir`, `len` bytes long, is one that has the commands of the OS. */
static int has_commands(const char *dir, size_t len) {
  char name[32], found[32];
  while (len > 1 && dir[len - 1] == '/') len--;
  return len + 3 <= sizeof name && snprintf(name, sizeof name, "%.*s/x", (int)len, dir) > 0
    && !__chronolog_command_path(name, found, sizeof found) && !strcmp(found, "/pkg/x");
}

/* Starts `file` as execvp and posix_spawnp find it: a name without a slash in the directories of this process's PATH, in their
 * order. The commands of the OS are in several of them at once, so they are looked for at the first. */
int __chronolog_spawn_found(pid_t *restrict pid, const char *file, const posix_spawn_file_actions_t *fa,
                            const posix_spawnattr_t *restrict attr, char *const argv[], char *const envp[]) {
  if (!*file || strchr(file, '/')) return spawn_or_shell(pid, file, fa, attr, argv, envp);
  const char *dir = getenv("PATH");
  if (!dir) dir = "/bin";
  char *path = malloc(PATH_MAX);
  if (!path) return ENOMEM;
  int rc = ENOENT, denied = 0, commands = 0;
  for (;;) {
    size_t len = strcspn(dir, ":");
    int here = 0;
    if (len && has_commands(dir, len)) {
      here = !commands;
      commands = 1;
      if (here) snprintf(path, PATH_MAX, "/bin/%s", file);
    } else {
      struct stat st;
      int n = snprintf(path, PATH_MAX, "%.*s/%s", len ? (int)len : 1, len ? dir : ".", file);
      if (n < PATH_MAX && !lstat(path, &st)) {
        /* A link may lead to a command, which is no file */
        here = S_ISLNK(st.st_mode) || (S_ISREG(st.st_mode) && st.st_mode & 0111);
        denied |= !here;
      }
    }
    if (here) {
      rc = spawn_or_shell(pid, path, fa, attr, argv, envp);
      if (rc == EACCES || rc == EISDIR) denied = 1;
      else if (rc != ENOENT && rc != ENOTDIR) break;
    }
    rc = denied ? EACCES : ENOENT;
    if (!dir[len]) break;
    dir += len + 1;
  }
  free(path);
  return rc;
}

int posix_spawnp(pid_t *restrict pid, const char *restrict file, const posix_spawn_file_actions_t *fa,
                 const posix_spawnattr_t *restrict attr, char *const argv[restrict], char *const envp[restrict]) {
  pid_t child;
  return __chronolog_spawn_found(pid ? pid : &child, file, fa, attr, argv, envp);
}
