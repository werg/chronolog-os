/* SPDX-License-Identifier: MIT */
/* posix_spawn over wasi_ext.posix_spawn. The host runs the child to completion inside the call,
 * with a copy of this process's descriptor table; file actions edit that copy. The child gets
 * the given environment and this process's working directory. */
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
int __chronolog_cloexec_get(int fd);
int __chronolog_umask(void);
__attribute__((weak)) unsigned long long __chronolog_signals_spawn_mask(const sigset_t *override);
__attribute__((weak)) unsigned long long __chronolog_signals_spawn_ign(const sigset_t *reset_def);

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

/* A spawn's path buffers, on the heap: a child may be spawned from deep in a program's stack (a
 * signal handler, a nested popen), where these would take about 28 KiB. */
struct paths { char path[PATH_MAX], cwd[PATH_MAX], dir[PATH_MAX], next[PATH_MAX], pwd[PATH_MAX + 5], joined[PATH_MAX * 2]; };

/* Join `path` onto the directory `base` and remove "." and ".." components, using `joined`
 * (PATH_MAX * 2 bytes) as scratch space. */
static int resolve(const char *base, const char *path, char *out, size_t cap, char *joined) {
  size_t n = (size_t)snprintf(joined, PATH_MAX * 2, "%s/%s", path[0] == '/' ? "" : base, path);
  if (n >= PATH_MAX * 2) return ENAMETOOLONG;
  size_t len = 0;
  out[0] = '\0';
  for (char *save = NULL, *part = strtok_r(joined, "/", &save); part; part = strtok_r(NULL, "/", &save)) {
    if (!strcmp(part, ".")) continue;
    if (!strcmp(part, "..")) {
      while (len && out[len - 1] != '/') len--;
      if (len) len--;
      out[len] = '\0';
      continue;
    }
    size_t part_len = strlen(part);
    if (len + part_len + 2 > cap) return ENAMETOOLONG;
    out[len++] = '/';
    memcpy(out + len, part, part_len + 1);
    len += part_len;
  }
  if (!len) { out[0] = '/'; out[1] = '\0'; }
  return 0;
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

/* `pid` is NULL for exec: the program takes this process's place instead of starting beside it. */
static int spawn_in(struct paths *p, pid_t *restrict pid, const char *command, const posix_spawn_file_actions_t *fa,
                    const posix_spawnattr_t *restrict attr, char *const argv[], char *const envp[]) {
  char *path = p->path;
  int rc = __chronolog_command_path(command, path, sizeof p->path);
  if (rc) return rc;
  /* Every child stays waitable: refuse one the child table cannot hold, before it runs. */
  if (pid && !__chronolog_child_room()) return EAGAIN;
  if (attr) {
    int flags = attr->__flags;
    /* There are no user IDs and no schedulers to set. Signal masks and SIG_IGN resets are passed via env below. */
    if (flags & (POSIX_SPAWN_SETSCHEDPARAM | POSIX_SPAWN_SETSCHEDULER)) return ENOTSUP;
    if (flags & POSIX_SPAWN_SETPGROUP && attr->__pgrp < 0) return EINVAL;
  }
  struct buffer args = {0}, env = {0};
  struct chronolog_action *actions = NULL;
  int count = 0, opened[64], open_count = 0;
  /* As in glibc and musl, closing a descriptor the child does not have (never open, or closed by
   * an earlier action) is no error: such a close is left out of the actions the host runs. */
  static unsigned char state[TRACKED_FDS];
  memset(state, FD_UNKNOWN, sizeof state);
  char *cwd = p->cwd, *dir = p->dir;
  rc = 0;
  if (!getcwd(cwd, sizeof p->cwd)) { rc = errno; goto done; }
  for (char *const *a = argv; *a; a++) if ((rc = append(&args, *a, strlen(*a) + 1))) goto done;
  /* PWD names the child's starting directory, set below. */
  for (char *const *e = envp ? envp : environ; e && *e; e++) {
    if (!strncmp(*e, "PWD=", 4) || !strncmp(*e, "CHRONOLOG_UMASK=", 16) ||
        !strncmp(*e, "CHRONOLOG_SIGMASK=", 18) || !strncmp(*e, "CHRONOLOG_SIGIGN=", 17)) continue;
    if (!strchr(*e, '=') || **e == '=') { rc = EINVAL; goto done; }
    if ((rc = append(&env, *e, strlen(*e) + 1))) goto done;
  }
  if (__chronolog_umask() != 022) {
    char mask[24];
    int n = snprintf(mask, sizeof mask, "CHRONOLOG_UMASK=%03o", (unsigned)__chronolog_umask());
    if ((rc = append(&env, mask, (size_t)n + 1))) goto done;
  }
  if (__chronolog_signals_spawn_mask) {
    const sigset_t *ov = attr && (attr->__flags & POSIX_SPAWN_SETSIGMASK) ? &attr->__mask : NULL;
    unsigned long long sm = __chronolog_signals_spawn_mask(ov);
    if (sm) {
      char buf[40];
      int n = snprintf(buf, sizeof buf, "CHRONOLOG_SIGMASK=%llx", sm);
      if ((rc = append(&env, buf, (size_t)n + 1))) goto done;
    }
  }
  if (__chronolog_signals_spawn_ign) {
    const sigset_t *def = attr && (attr->__flags & POSIX_SPAWN_SETSIGDEF) ? &attr->__def : NULL;
    unsigned long long si = __chronolog_signals_spawn_ign(def);
    if (si) {
      char buf[40];
      int n = snprintf(buf, sizeof buf, "CHRONOLOG_SIGIGN=%llx", si);
      if ((rc = append(&env, buf, (size_t)n + 1))) goto done;
    }
  }
  int capacity = (fa ? fa->__count * 2 : 0) + 1024 + 3;
  if (!(actions = malloc((size_t)capacity * sizeof *actions))) { rc = ENOMEM; goto done; }
  strcpy(dir, cwd);
  /* A file opened for the child waits in a slot above every descriptor an action names, so no
   * earlier action can replace it before it is moved into place. */
  int above = 3;
  for (int i = 0; fa && i < fa->__count; i++) {
    const struct __cposix_spawn_action *a = &fa->__actions[i];
    if (a->kind != FA_CHDIR && a->fd >= above) above = a->fd + 1;
    if (a->kind == FA_DUP2 && a->newfd >= above) above = a->newfd + 1;
  }
  for (int i = 0; fa && i < fa->__count; i++) {
    const struct __cposix_spawn_action *a = &fa->__actions[i];
    if (a->kind == FA_CLOSE) {
      if (!child_open(state, a->fd)) continue;
      actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_CLOSE, a->fd, 0};
      child_set(state, a->fd, 0);
    } else if (a->kind == FA_DUP2) {
      actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_DUP2, a->fd, a->newfd};
      child_set(state, a->newfd, 1);
    }
    else if (a->kind == FA_CHDIR) {
      /* As the child's chdir would: the directory must exist and be one. */
      struct stat st;
      if ((rc = resolve(dir, a->path, p->next, sizeof p->next, p->joined))) goto done;
      if (!a->path[0]) { rc = ENOENT; goto done; }
      if (stat(p->next, &st) != 0) { rc = errno; goto done; }
      if (!S_ISDIR(st.st_mode)) { rc = ENOTDIR; goto done; }
      strcpy(dir, p->next);
    } else {
      /* Open in this process, move the description to the child's slot, close the extra slot. */
      if (open_count == 64) { rc = EMFILE; goto done; }
      if ((rc = resolve(dir, a->path, p->next, sizeof p->next, p->joined))) goto done;
      int first = open(p->next, a->oflag, a->mode);
      if (first < 0) { rc = errno; goto done; }
      int fd = fcntl(first, F_DUPFD, above);
      int saved = errno;
      close(first);
      if (fd < 0) { rc = saved; goto done; }
      opened[open_count++] = fd;
      actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_DUP2, fd, a->fd};
      actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_CLOSE, fd, 0};
      child_set(state, fd, 0);
      child_set(state, a->fd, 1);
    }
  }
  /* Close-on-exec descriptors do not reach the child, unless an action already closed them.
   * A standard slot counts too: with stdin closed,
   * pipe2(O_CLOEXEC) can return descriptor 0. */
  for (int fd = 0; fd < TRACKED_FDS && count < capacity - 3; fd++) {
    if (!__chronolog_cloexec_get(fd) || state[fd] == FD_CLOSED) continue;
    int target = 0;
    for (int i = 0; i < count; i++) if (actions[i].op == CHRONOLOG_ACTION_DUP2 && actions[i].b == fd) target = 1;
    if (!target) actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_CLOSE, fd, 0};
  }
  /* A program file's relative path starts from the child's directory, as when the child of
   * glibc's or musl's posix_spawn runs its chdir actions before execve. The host takes it absolute. */
  if (strncmp(path, "/pkg/", 5) || strchr(path + 5, '/')) {
    if ((rc = resolve(dir, path, p->next, sizeof p->next, p->joined))) goto done;
    strcpy(path, p->next);
  }
  {
    int n = snprintf(p->pwd, sizeof p->pwd, "PWD=%s", dir);
    if ((rc = append(&env, p->pwd, (size_t)n + 1))) goto done;
  }
  if (args.len > SPAWN_BYTES || env.len > SPAWN_BYTES) { rc = E2BIG; goto done; }
  actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_ENV, (int32_t)env.data, (int32_t)env.len};
  actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_CHDIR, (int32_t)dir, (int32_t)strlen(dir)};
  if (!pid) {
    rc = __chronolog_ext_exec(path, strlen(path), args.data ? args.data : "", args.len, actions, (size_t)count);
    goto done;
  }
  if (attr && attr->__flags & (POSIX_SPAWN_SETSID | POSIX_SPAWN_SETPGROUP))
    actions[count++] = (struct chronolog_action){CHRONOLOG_ACTION_GROUP, attr->__flags & POSIX_SPAWN_SETSID ? -1 : attr->__pgrp, 0};
  int32_t child = 0;
  rc = __chronolog_ext_spawn(path, strlen(path), args.data ? args.data : "", args.len, actions, (size_t)count, &child);
  if (!rc) {
    __chronolog_child_add(child);
    *pid = child;
  }
done:
  for (int i = 0; i < open_count; i++) close(opened[i]);
  free(args.data);
  free(env.data);
  free(actions);
  return rc;
}

/* The first line of the file at `path` when it starts with `#!`, without trailing blanks. */
static int script_line(const char *path, char *line, size_t cap) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return 0;
  ssize_t n = read(fd, line, cap - 1);
  close(fd);
  if (n < 2 || line[0] != '#' || line[1] != '!') return 0;
  line[n] = '\0';
  size_t end = strcspn(line, "\n");
  if (end == cap - 1) return 0; /* longer than the buffer: the interpreter may be cut short */
  while (end > 2 && (line[end - 1] == ' ' || line[end - 1] == '\t' || line[end - 1] == '\r')) end--;
  line[end] = '\0';
  return 1;
}

static int spawn(pid_t *restrict pid, const char *command, const posix_spawn_file_actions_t *fa,
                 const posix_spawnattr_t *restrict attr, char *const argv[], char *const envp[]) {
  struct paths *p = malloc(sizeof *p);
  if (!p) return ENOMEM;
  int rc = spawn_in(p, pid, command, fa, attr, argv, envp);
  /* As the kernel does for `#!`: the interpreter runs, with its one argument, the script's path and
   * the script's own arguments. An interpreter that is a script itself is ENOEXEC. */
  char line[256];
  if (rc == ENOEXEC && script_line(p->path, line, sizeof line)) {
    char *interpreter = line + 2 + strspn(line + 2, " \t"), *option = interpreter + strcspn(interpreter, " \t");
    if (*option) { *option++ = '\0'; option += strspn(option, " \t"); }
    int count = 0;
    while (argv[count]) count++;
    char **run = malloc((size_t)(count + 4) * sizeof *run);
    if (!run) { free(p); return ENOMEM; }
    int n = 0;
    run[n++] = interpreter;
    if (*option) run[n++] = option;
    run[n++] = (char *)command;
    for (int i = 1; i < count; i++) run[n++] = argv[i];
    run[n] = NULL;
    if (*interpreter) rc = spawn_in(p, pid, interpreter, fa, attr, run, envp);
    free(run);
  }
  free(p);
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
  if (!*file || strchr(file, '/')) return spawn(pid, file, fa, attr, argv, envp);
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
      if (here) strcpy(path, strlen(file) < PATH_MAX ? file : "");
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
      rc = spawn(pid, path, fa, attr, argv, envp);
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
