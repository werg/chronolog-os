/* SPDX-License-Identifier: MIT */
/* File locks over wasi_ext.fd_lock, which locks a whole file for an open description and never waits.
 * `flock` is that. `fcntl`'s record locks belong to the process and have ranges: the process keeps its
 * ranges here, and holds the whole file as long as it has one, for writing if one of them is. So two
 * processes that lock different parts of a file exclude each other too, which is safe but strict. */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include "internal.h"

enum { HOST_SHARED = 1, HOST_EXCLUSIVE = 2, HOST_UNLOCK = 8, HOST_ASK = 16 };
#define RECORDS 256
#define LAST INT64_MAX

/* `fd`: the descriptor that holds the file for the process. `last` is the last byte. All threads have them: changed with
 * the library's lock, which nobody keeps while it waits for the file. */
static struct record { dev_t dev; ino_t ino; int fd, write; off_t first, last; } records[RECORDS];
static int count;

static int fail(int error) {
  errno = error;
  return -1;
}

/* Between two attempts at a lock that another has: the others get to go on, and it is asked again once they wait or time has
 * passed. An errno if a handler ran. */
static int rest(void) { return nanosleep(&(struct timespec){.tv_nsec = 10000000}, NULL) < 0 ? errno : 0; }

int flock(int fd, int operation) {
  int kind = operation & ~LOCK_NB;
  if (kind != LOCK_SH && kind != LOCK_EX && kind != LOCK_UN) return fail(EINVAL);
  int asks = kind == LOCK_SH ? HOST_SHARED : kind == LOCK_EX ? HOST_EXCLUSIVE : HOST_UNLOCK, rc;
  while ((rc = __chronolog_ext_fd_lock(fd, asks)) == EAGAIN && !(operation & LOCK_NB)) if ((rc = rest())) break;
  return rc ? fail(rc) : 0;
}

static int same(const struct record *r, const struct stat *st) { return r->dev == st->st_dev && r->ino == st->st_ino; }

/* 0 for a file that the process has no lock on, else what the host holds for it. */
static int strongest(const struct record *all, int n, const struct stat *st, int *fd) {
  int kind = 0;
  for (int i = 0; i < n; i++) {
    if (!same(&all[i], st)) continue;
    if (fd) *fd = all[i].fd;
    if (all[i].write) return HOST_EXCLUSIVE;
    kind = HOST_SHARED;
  }
  return kind;
}

/* Gives the process a lock of this type on the bytes from `first` to `last`, or takes it away: 0 or an errno, EAGAIN if another
 * process has the file. Without the library's lock the ranges could be another thread's by the time they are put down. */
static int change(int fd, int type, const struct stat *st, off_t first, off_t last) {
  int holder = fd, held = strongest(records, count, st, &holder);
  /* The ranges as they will be: what overlaps gives way, and may be cut in two. */
  static struct record next[RECORDS + 2];
  int n = 0;
  for (int i = 0; i < count; i++) {
    struct record r = records[i];
    if (!same(&r, st) || r.last < first || r.first > last) { next[n++] = r; continue; }
    if (r.first < first) { next[n] = r; next[n++].last = first - 1; }
    if (r.last > last && n < RECORDS + 1) { next[n] = r; next[n++].first = last + 1; }
    if (n > RECORDS) return ENOLCK;
  }
  if (type != F_UNLCK) next[n++] = (struct record){st->st_dev, st->st_ino, holder, type == F_WRLCK, first, last};
  if (n > RECORDS) return ENOLCK;
  int wants = strongest(next, n, st, NULL);
  if (wants != held) {
    int rc = __chronolog_ext_fd_lock(holder, wants ? wants : HOST_UNLOCK);
    if (rc) return rc;
  }
  memcpy(records, next, (size_t)n * sizeof *records);
  count = n;
  return 0;
}

/* F_GETLK, F_SETLK and F_SETLKW (process.c's fcntl). */
int __chronolog_record_lock(int fd, int cmd, struct flock *lock) {
  struct stat st;
  if (fstat(fd, &st) < 0) return -1;
  if (lock->l_type != F_RDLCK && lock->l_type != F_WRLCK && lock->l_type != F_UNLCK) return fail(EINVAL);
  off_t first = lock->l_start, last;
  if (lock->l_whence == SEEK_CUR) {
    off_t at = lseek(fd, 0, SEEK_CUR);
    if (at < 0) return -1;
    first += at;
  } else if (lock->l_whence == SEEK_END) first += st.st_size;
  else if (lock->l_whence != SEEK_SET) return fail(EINVAL);
  if (lock->l_len < 0) { last = first - 1; first += lock->l_len; }
  else if (__builtin_add_overflow(first, lock->l_len - 1, &last)) return fail(EOVERFLOW);
  if (!lock->l_len) last = LAST;
  if (first < 0) return fail(EINVAL);

  if (cmd == F_GETLK) {
    if (lock->l_type == F_UNLCK) return fail(EINVAL);
    int asks = lock->l_type == F_WRLCK ? HOST_EXCLUSIVE : HOST_SHARED, holder = fd;
    __chronolog_lock();
    strongest(records, count, &st, &holder);
    int rc = __chronolog_ext_fd_lock(holder, HOST_ASK | asks);
    __chronolog_unlock();
    if (!rc) { lock->l_type = F_UNLCK; return 0; }
    if (rc != EAGAIN) return fail(rc);
    /* Who holds it, and what of it, is not known. */
    *lock = (struct flock){.l_type = F_WRLCK, .l_whence = SEEK_SET, .l_pid = -1};
    return 0;
  }

  for (;;) {
    __chronolog_lock();
    int rc = change(fd, lock->l_type, &st, first, last);
    __chronolog_unlock();
    /* What this process has may be otherwise after the wait, so it begins anew */
    if (rc == EAGAIN && cmd == F_SETLKW && !(rc = rest())) continue;
    return rc ? fail(rc) : 0;
  }
}

/* As POSIX has it: closing any descriptor of a file gives up the process's locks on it. */
void __chronolog_locks_close(int fd) {
  struct stat st;
  int holder = fd, n = 0;
  if (!count || fstat(fd, &st) < 0) return;
  __chronolog_lock();
  if (strongest(records, count, &st, &holder)) {
    __chronolog_ext_fd_lock(holder, HOST_UNLOCK);
    for (int i = 0; i < count; i++) if (!same(&records[i], &st)) records[n++] = records[i];
    count = n;
  }
  __chronolog_unlock();
}

/* A forked child has none of its parent's record locks. */
void __chronolog_locks_none(void) { count = 0; }

int lockf(int fd, int operation, off_t size) {
  struct flock lock = {.l_type = operation == F_ULOCK ? F_UNLCK : F_WRLCK, .l_whence = SEEK_CUR, .l_len = size};
  if (operation == F_LOCK) return __chronolog_record_lock(fd, F_SETLKW, &lock);
  if (operation == F_TLOCK || operation == F_ULOCK) return __chronolog_record_lock(fd, F_SETLK, &lock);
  if (operation != F_TEST) return fail(EINVAL);
  if (__chronolog_record_lock(fd, F_GETLK, &lock) < 0) return -1;
  return lock.l_type == F_UNLCK ? 0 : fail(EACCES);
}
