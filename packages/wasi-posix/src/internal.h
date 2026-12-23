/* SPDX-License-Identifier: MIT */
/* Bindings to the Chronolog `wasi_ext` host imports (see ../CONTRACT.md). Every import
 * returns 0 or a positive WASI errno, which is also the wasi-libc errno value. */
#ifndef CHRONOLOG_POSIX_INTERNAL_H
#define CHRONOLOG_POSIX_INTERNAL_H

#include <stddef.h>
#include <stdint.h>

#define CHRONOLOG_EXT(name) __attribute__((import_module("wasi_ext"), import_name(#name)))

struct chronolog_tty {
  uint32_t iflag, oflag, cflag, lflag;
  uint8_t cc[32];
  uint16_t cols, rows;
};
_Static_assert(sizeof(struct chronolog_tty) == 52, "chronolog-tty/v1 record");

/* posix_spawn file actions, little-endian (op, a, b) triples applied in order. */
enum { CHRONOLOG_ACTION_DUP2 = 1, CHRONOLOG_ACTION_CLOSE = 2, CHRONOLOG_ACTION_ENV = 3, CHRONOLOG_ACTION_CHDIR = 4 };
struct chronolog_action { int32_t op, a, b; };

int32_t __chronolog_ext_pipe(int32_t fds[2]) CHRONOLOG_EXT(pipe);
int32_t __chronolog_ext_dup2(int32_t from, int32_t to) CHRONOLOG_EXT(dup2);
int32_t __chronolog_ext_spawn(const char *path, size_t path_len, const char *argv, size_t argv_len,
                              const struct chronolog_action *actions, size_t count, int32_t *pid) CHRONOLOG_EXT(posix_spawn);
int32_t __chronolog_ext_waitpid(int32_t pid, int32_t *status, int32_t options) CHRONOLOG_EXT(waitpid);
int32_t __chronolog_ext_tty_get(int32_t fd, struct chronolog_tty *tty) CHRONOLOG_EXT(tty_get);
int32_t __chronolog_ext_tty_set(int32_t fd, int32_t action, const struct chronolog_tty *tty) CHRONOLOG_EXT(tty_set);
int32_t __chronolog_ext_sig_next(int32_t *signo) CHRONOLOG_EXT(sig_next);
int32_t __chronolog_ext_proc_ids(int32_t ids[2]) CHRONOLOG_EXT(proc_ids);
int32_t __chronolog_ext_path_chmod(int32_t dir, const char *path, size_t len, int32_t mode) CHRONOLOG_EXT(path_chmod);
int32_t __chronolog_ext_fd_chmod(int32_t fd, int32_t mode) CHRONOLOG_EXT(fd_chmod);
int32_t __chronolog_ext_fork(void *control, int32_t *pid) CHRONOLOG_EXT(fork);

/* Children the process has spawned and not yet reaped (process.c). */
int __chronolog_child_room(void);   /* 0 when posix_spawn must refuse with EAGAIN */
void __chronolog_child_add(int pid);
int __chronolog_child_take(int pid);   /* pid > 0: 1 if it was ours; pid <= 0: any child pid or 0 */
int __chronolog_child_known(int pid);
void __chronolog_child_none(void);   /* a forked child has none of its parent's children */

/* The one account (identity.c). */
unsigned __chronolog_uid(void);
#define CHRONOLOG_GID 1000u

/* Run pending signal handlers. Returns 1 if a handler ran that does not restart calls. */
int __chronolog_signals_dispatch(void);
/* The descriptor is the terminal and waits (no O_NONBLOCK): EAGAIN means "suspended, retry". */
int __chronolog_waits_on_terminal(int fd);

/* Map a command path to the package namespace: x, /pkg/x, and /bin/x, /usr/bin/x, ... to /pkg/x.
 * Any other path with a slash names a program file and is copied as given (`cap` bytes at most). */
int __chronolog_command_path(const char *path, char *out, size_t cap);

#endif
