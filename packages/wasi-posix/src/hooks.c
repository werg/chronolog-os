/* SPDX-License-Identifier: MIT */
/* Interposed Preview 1 imports. wasi-libc reaches the host through these symbols; defining them
 * here routes every libc read, write and poll through the Chronolog semantics:
 *  - a terminal read or poll that would wait answers EAGAIN and suspends the process at its next
 *    poll point (wasi-proc-v3 continuations); retrying makes the call block as POSIX expects;
 *  - pending signals are handled before each retry (EINTR unless SA_RESTART), and after what did not wait;
 *  - EPIPE raises SIGPIPE;
 *  - relative poll timeouts become absolute, so a suspended wait ends at its first deadline. */
#include <errno.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <unistd.h>
#include <wasi/api.h>
#include "internal.h"

__attribute__((weak)) rlim_t __chronolog_rlimit_cur(int resource);

#define PREVIEW1(name) __attribute__((import_module("wasi_snapshot_preview1"), import_name(#name)))

int32_t __chronolog_real_fd_read(int32_t, int32_t, int32_t, int32_t) PREVIEW1(fd_read);
int32_t __chronolog_real_fd_write(int32_t, int32_t, int32_t, int32_t) PREVIEW1(fd_write);
int32_t __chronolog_real_poll_oneoff(int32_t, int32_t, int32_t, int32_t) PREVIEW1(poll_oneoff);
int32_t __chronolog_real_fd_close(int32_t) PREVIEW1(fd_close);
int32_t __chronolog_real_fd_seek(int32_t, int64_t, int32_t, int32_t) PREVIEW1(fd_seek);
int32_t __chronolog_real_fd_tell(int32_t, int32_t) PREVIEW1(fd_tell);
int32_t __chronolog_real_sched_yield(void) PREVIEW1(sched_yield);
void __chronolog_cloexec_set(int fd, int on);

int __chronolog_waits_on_terminal(int fd) {
  __wasi_fdstat_t st;
  if (__wasi_fd_fdstat_get(fd, &st)) return 0;
  return st.fs_filetype == __WASI_FILETYPE_CHARACTER_DEVICE &&
    !(st.fs_rights_base & (__WASI_RIGHTS_FD_SEEK | __WASI_RIGHTS_FD_TELL)) &&
    !(st.fs_flags & __WASI_FDFLAGS_NONBLOCK);
}

/* The call waited until a signal came: AGAIN of a descriptor without O_NONBLOCK. */
static int interrupted(int fd, int32_t rc) {
  __wasi_fdstat_t st;
  return rc == __WASI_ERRNO_AGAIN && !__wasi_fd_fdstat_get(fd, &st) && !(st.fs_flags & __WASI_FDFLAGS_NONBLOCK);
}

/* Sockets with SO_RCVTIMEO or SO_SNDTIMEO, in programs that have sockets. */
__attribute__((weak)) int __chronolog_sock_timed(int fd, int sending);
__attribute__((weak)) int32_t __chronolog_sock_transfer(int fd, int sending, const __wasi_ciovec_t *v, int count, uint32_t *done);

int32_t __imported_wasi_snapshot_preview1_fd_read(int32_t fd, int32_t iovs, int32_t count, int32_t nread) {
  if (__chronolog_sock_timed && __chronolog_sock_timed(fd, 0)) return __chronolog_sock_transfer(fd, 0, (const void *)iovs, count, (void *)nread);
  for (;;) {
    CHRONOLOG_CANCELLATION_POINT();
    int32_t rc = __chronolog_real_fd_read(fd, iovs, count, nread);
    if (!interrupted(fd, rc)) { __chronolog_signals_poll(); return rc; }
    if (__chronolog_signals_dispatch()) return __WASI_ERRNO_INTR;
  }
}

int32_t __imported_wasi_snapshot_preview1_fd_write(int32_t fd, int32_t iovs, int32_t count, int32_t nwritten) {
  if (__chronolog_sock_timed && __chronolog_sock_timed(fd, 1)) return __chronolog_sock_transfer(fd, 1, (const void *)iovs, count, (void *)nwritten);
  rlim_t fsize = __chronolog_rlimit_cur ? __chronolog_rlimit_cur(RLIMIT_FSIZE) : RLIM_INFINITY;
  if (fsize != RLIM_INFINITY && count > 0) {
    __wasi_fdstat_t st;
    if (__wasi_fd_fdstat_get(fd, &st) == 0 && st.fs_filetype == __WASI_FILETYPE_REGULAR_FILE) {
      __wasi_filesize_t pos = 0;
      int have_pos = 0;
      if (st.fs_flags & __WASI_FDFLAGS_APPEND) {
        __wasi_filestat_t fst;
        if (__wasi_fd_filestat_get(fd, &fst) == 0) { pos = fst.size; have_pos = 1; }
      } else {
        if (__chronolog_real_fd_tell(fd, (int32_t)&pos) == 0) have_pos = 1;
      }
      if (have_pos) {
        const __wasi_ciovec_t *v = (const __wasi_ciovec_t *)iovs;
        uint64_t total = 0;
        for (int32_t i = 0; i < count; i++) total += v[i].buf_len;
        if (total > 0) {
          if (pos >= fsize) {
            raise(SIGXFSZ);
            return __WASI_ERRNO_FBIG;
          }
          if (pos + total > fsize) {
            uint64_t allow = fsize - pos;
            __wasi_ciovec_t small[16], *trunc = count > 16 ? malloc((size_t)count * sizeof *trunc) : small;
            if (!trunc) return __WASI_ERRNO_NOMEM;
            int32_t tcount = 0;
            uint64_t left = allow;
            for (int32_t i = 0; i < count && left > 0; i++) {
              size_t take = v[i].buf_len <= left ? v[i].buf_len : (size_t)left;
              trunc[tcount].buf = v[i].buf;
              trunc[tcount].buf_len = take;
              tcount++;
              left -= take;
            }
            int32_t rc;
            for (;;) {
              CHRONOLOG_CANCELLATION_POINT();
              rc = __chronolog_real_fd_write(fd, (int32_t)trunc, tcount, nwritten);
              if (rc == __WASI_ERRNO_PIPE) raise(SIGPIPE);
              if (!interrupted(fd, rc)) break;
              if (__chronolog_signals_dispatch()) { rc = __WASI_ERRNO_INTR; break; }
            }
            if (trunc != small) free(trunc);
            return rc;
          }
        }
      }
    }
  }
  for (;;) {
    CHRONOLOG_CANCELLATION_POINT();
    int32_t rc = __chronolog_real_fd_write(fd, iovs, count, nwritten);
    if (rc == __WASI_ERRNO_PIPE) raise(SIGPIPE);
    if (!interrupted(fd, rc)) { __chronolog_signals_poll(); return rc; }
    if (__chronolog_signals_dispatch()) return __WASI_ERRNO_INTR;
  }
}

/* The runtime calls a stream (standard input, a pipe, the terminal) a bad descriptor for seeking.
 * POSIX says ESPIPE for one that is open, and programs such as grep then read on. */
static int32_t seek_error(int32_t fd, int32_t rc) {
  __wasi_fdstat_t st;
  return rc == __WASI_ERRNO_BADF && !__wasi_fd_fdstat_get(fd, &st) ? __WASI_ERRNO_SPIPE : rc;
}

int32_t __imported_wasi_snapshot_preview1_fd_seek(int32_t fd, int64_t offset, int32_t whence, int32_t at) {
  return seek_error(fd, __chronolog_real_fd_seek(fd, offset, whence, at));
}

int32_t __imported_wasi_snapshot_preview1_fd_tell(int32_t fd, int32_t at) {
  return seek_error(fd, __chronolog_real_fd_tell(fd, at));
}

/* A closed descriptor forgets its close-on-exec mark, so a later spawn does not close it again. */
int32_t __imported_wasi_snapshot_preview1_fd_close(int32_t fd) {
  if (__chronolog_locks_close) __chronolog_locks_close(fd);
  int32_t rc = __chronolog_real_fd_close(fd);
  if (rc == 0) __chronolog_cloexec_set(fd, 0);
  return rc;
}

/* fd_renumber (freopen) moves a descriptor; the runtime implements it as wasi_ext.dup2 + close. */
int32_t __imported_wasi_snapshot_preview1_fd_renumber(int32_t from, int32_t to) {
  int32_t rc = __chronolog_ext_dup2(from, to);
  if (rc) return rc;
  if (from != to) {
    __chronolog_cloexec_set(to, 0);
    rc = __imported_wasi_snapshot_preview1_fd_close(from);
  }
  return rc;
}

int32_t __imported_wasi_snapshot_preview1_sched_yield(void) {
  int32_t rc = __chronolog_real_sched_yield();
  if (!rc) __chronolog_signals_dispatch();
  return rc;
}

int32_t __imported_wasi_snapshot_preview1_poll_oneoff(int32_t in, int32_t out, int32_t count, int32_t nevents) {
  const __wasi_subscription_t *subs = (const __wasi_subscription_t *)in;
  __wasi_subscription_t local[16], *copy = local;
  if (count > 16 && !(copy = malloc((size_t)count * sizeof *copy))) return __WASI_ERRNO_NOMEM;
  if (count > 0) memcpy(copy, subs, (size_t)count * sizeof *copy);
  for (int32_t i = 0; i < count; i++) {
    __wasi_subscription_clock_t *clock = &copy[i].u.u.clock;
    if (copy[i].u.tag != __WASI_EVENTTYPE_CLOCK || clock->flags & __WASI_SUBCLOCKFLAGS_SUBSCRIPTION_CLOCK_ABSTIME) continue;
    __wasi_timestamp_t now;
    if (__wasi_clock_time_get(clock->id, 1, &now)) continue;
    clock->timeout += now;
    clock->flags |= __WASI_SUBCLOCKFLAGS_SUBSCRIPTION_CLOCK_ABSTIME;
  }
  int32_t rc;
  CHRONOLOG_CANCELLATION_POINT();
  for (;;) {
    rc = __chronolog_real_poll_oneoff((int32_t)copy, out, count, nevents);
    if (rc != __WASI_ERRNO_AGAIN) break;
    CHRONOLOG_CANCELLATION_POINT();
    /* SA_RESTART starts no poll and no sleep again. */
    unsigned long before = __chronolog_signals_handled();
    if (__chronolog_signals_dispatch() || __chronolog_signals_handled() != before) { rc = __WASI_ERRNO_INTR; break; }
  }
  if (copy != local) free(copy);
  return rc;
}

/* The runtime passes the working directory in PWD, already without links and `..`; wasi-libc otherwise starts at "/".
 * A program's own constructors, as those of C++ objects, may ask for it already: this library's come first. */
int __chronolog_libc_chdir(const char *) __asm__("chdir");
__attribute__((constructor(101))) static void chronolog_initial_cwd(void) {
  const char *pwd = getenv("PWD");
  if (pwd && pwd[0] == '/') __chronolog_libc_chdir(pwd);
  errno = 0; /* as a program finds it */
}

/* wasi-libc never names the program: getprogname, error() and err() would print none. The strings
 * are weak references, present only in a program that uses one of those. */
extern __attribute__((weak)) char *__progname, *__progname_full;
__attribute__((constructor(101))) static void chronolog_program_name(void) {
  static char name[256];
  size_t count, size;
  if ((!&__progname && !&__progname_full) || __wasi_args_sizes_get(&count, &size) || !count) return;
  uint8_t **argv = malloc((count + 1) * sizeof *argv), *text = malloc(size);
  if (argv && text && !__wasi_args_get(argv, text)) {
    strncpy(name, (char *)argv[0], sizeof name - 1);
    char *slash = strrchr(name, '/');
    if (&__progname) __progname = slash ? slash + 1 : name;
    if (&__progname_full) __progname_full = name;
  }
  free(argv);
  free(text);
}
