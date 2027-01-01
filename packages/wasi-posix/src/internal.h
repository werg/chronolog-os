/* SPDX-License-Identifier: MIT */
/* Bindings to the Chronolog `wasi_ext` host imports (see ../CONTRACT.md). Every import
 * returns 0 or a positive WASI errno, which is also the wasi-libc errno value. */
#ifndef CHRONOLOG_POSIX_INTERNAL_H
#define CHRONOLOG_POSIX_INTERNAL_H

#include <fcntl.h>
#include <stddef.h>
#include <stdint.h>
#include <wasi/api.h>

#define CHRONOLOG_EXT(name) __attribute__((import_module("wasi_ext"), import_name(#name)))

/* The process's directory, in place of a descriptor of one (wasi-libc's AT_FDCWD is another number), and where a path counts from. */
#define CHRONOLOG_CWD (-100)
static inline int __chronolog_from(int fd, const char *path) { return fd == AT_FDCWD || *path == '/' ? CHRONOLOG_CWD : fd; }
/* With this flag a call makes descriptors that close with another program. */
#define CHRONOLOG_CLOEXEC 0x80000
/* dup2's: only onto a number that no descriptor has, else EEXIST. */
#define CHRONOLOG_ONLY_FREE 2

/* One lock for what the threads of a program share in this library (process.c): a thread's turn may end between any two
 * instructions. Whoever has it calls nothing that waits or runs a signal's handler, and does not take it again. It may allocate:
 * malloc's own lock comes after it. fork takes both, so that the child finds everything whole. */
#ifdef _REENTRANT
void __chronolog_lock(void);
void __chronolog_unlock(void);
/* sched_yield without what signals do. */
int32_t __chronolog_ext_yield(void) __attribute__((import_module("wasi_snapshot_preview1"), import_name("sched_yield")));
#else
static inline void __chronolog_lock(void) {}
static inline void __chronolog_unlock(void) {}
#endif

struct chronolog_tty {
  uint32_t iflag, oflag, cflag, lflag;
  uint8_t cc[32];
  uint16_t cols, rows;
};
_Static_assert(sizeof(struct chronolog_tty) == 52, "chronolog-tty/v1 record");

/* posix_spawn file actions, little-endian (op, a, b) triples applied in order. */
enum { CHRONOLOG_ACTION_DUP2 = 1, CHRONOLOG_ACTION_CLOSE = 2, CHRONOLOG_ACTION_ENV = 3, CHRONOLOG_ACTION_CHDIR = 4,
       /* `a`: a process group that is there, 0 for one of its own, -1 for a session of its own */ CHRONOLOG_ACTION_GROUP = 6,
       /* `a`, `b`: signals 1 to 32 and 33 to 64, which are blocked, and which are no longer ignored */ CHRONOLOG_ACTION_BLOCK = 7, CHRONOLOG_ACTION_DEFAULT = 8 };
struct chronolog_action { int32_t op, a, b; };

/* What a process has of its own. A length of 0 is the directory that `dir` is open on; a mask of -1 and flags of -1 only ask. */
int32_t __chronolog_ext_chdir(int32_t dir, const char *path, size_t len) CHRONOLOG_EXT(proc_chdir);
int32_t __chronolog_ext_getcwd(char *path, size_t cap, uint32_t *len) CHRONOLOG_EXT(proc_getcwd);
int32_t __chronolog_ext_umask(int32_t mask, int32_t *before) CHRONOLOG_EXT(proc_umask);
int32_t __chronolog_ext_fd_flags(int32_t fd, int32_t flags, int32_t *before) CHRONOLOG_EXT(fd_flags);
int __chronolog_umask(int next); /* directory.c; -1 only asks */
/* Flags: 0 or CHRONOLOG_CLOEXEC, for dup2 also CHRONOLOG_ONLY_FREE. */
int32_t __chronolog_ext_pipe(int32_t fds[2], int32_t flags) CHRONOLOG_EXT(pipe);
int32_t __chronolog_ext_dup2(int32_t from, int32_t to, int32_t flags) CHRONOLOG_EXT(dup2);
int32_t __chronolog_ext_spawn(const char *path, size_t path_len, const char *argv, size_t argv_len,
                              const struct chronolog_action *actions, size_t count, int32_t *pid) CHRONOLOG_EXT(posix_spawn);
/* The calling process goes on as another program; it returns only when that could not start. */
int32_t __chronolog_ext_exec(const char *path, size_t path_len, const char *argv, size_t argv_len,
                             const struct chronolog_action *actions, size_t count) CHRONOLOG_EXT(proc_exec);
/* A signal for a process of this job, this one too, or for a group: its own (0), all others (-1), or that of -pid. 0 asks whether it lives. */
int32_t __chronolog_ext_kill(int32_t pid, int32_t sig) CHRONOLOG_EXT(proc_kill);
/* The signals that this process takes itself with sig_next, and those that it ignores: 1 to 32 and 33 to 64. The others do what they do by themselves. */
int32_t __chronolog_ext_sig_catch(uint32_t low, uint32_t high, uint32_t ignored_low, uint32_t ignored_high) CHRONOLOG_EXT(sig_catch);
/* Which signals the calling thread blocks: these too (0), these no more (1), only these (2). */
int32_t __chronolog_ext_sig_mask(int32_t how, uint32_t low, uint32_t high, uint64_t *before) CHRONOLOG_EXT(sig_mask);
int32_t __chronolog_ext_sig_state(uint64_t waiting_and_ignored[2]) CHRONOLOG_EXT(sig_state);
/* An advisory lock on the whole file: 1 shared, 2 exclusive, 8 none; 16 with 1 or 2 only asks. */
int32_t __chronolog_ext_fd_lock(int32_t fd, int32_t operation) CHRONOLOG_EXT(fd_lock);
/* `ended`: the status and, for any child (-1), its PID. */
int32_t __chronolog_ext_waitpid(int32_t pid, int32_t *ended, int32_t options) CHRONOLOG_EXT(waitpid);
int32_t __chronolog_ext_tty_get(int32_t fd, struct chronolog_tty *tty) CHRONOLOG_EXT(tty_get);
int32_t __chronolog_ext_tty_set(int32_t fd, int32_t action, const struct chronolog_tty *tty) CHRONOLOG_EXT(tty_set);
int32_t __chronolog_ext_sig_next(int32_t *signo) CHRONOLOG_EXT(sig_next);
int32_t __chronolog_ext_proc_ids(int32_t ids[2]) CHRONOLOG_EXT(proc_ids);
/* The process group and session of a process, and the group at the terminal. A PID or group of 0 is one's own. */
int32_t __chronolog_ext_proc_group(int32_t pid, int32_t place[2]) CHRONOLOG_EXT(proc_group);
int32_t __chronolog_ext_setpgid(int32_t pid, int32_t group) CHRONOLOG_EXT(setpgid);
int32_t __chronolog_ext_setsid(int32_t *session) CHRONOLOG_EXT(setsid);
int32_t __chronolog_ext_tty_group(int32_t fd, int32_t *group) CHRONOLOG_EXT(tty_group);
int32_t __chronolog_ext_tty_set_group(int32_t fd, int32_t group) CHRONOLOG_EXT(tty_set_group);
/* `place`: the number of a pseudo-terminal, -1 for the terminal of the job, and whether `fd` is a master. */
int32_t __chronolog_ext_tty_info(int32_t fd, int32_t place[2]) CHRONOLOG_EXT(tty_info);
int32_t __chronolog_ext_tty_size_set(int32_t fd, int32_t cols, int32_t rows) CHRONOLOG_EXT(tty_size_set);
/* Makes the terminal that of the caller's session (1), or of none (0). */
int32_t __chronolog_ext_tty_control(int32_t fd, int32_t take) CHRONOLOG_EXT(tty_control);
int32_t __chronolog_ext_path_chmod(int32_t dir, const char *path, size_t len, int32_t mode) CHRONOLOG_EXT(path_chmod);
int32_t __chronolog_ext_fd_chmod(int32_t fd, int32_t mode) CHRONOLOG_EXT(fd_chmod);
/* A FIFO, and the wait until its other side was open, which `open` ends with: EAGAIN when a signal came, EBADF of anything else. */
int32_t __chronolog_ext_path_mkfifo(int32_t dir, const char *path, size_t len, int32_t mode) CHRONOLOG_EXT(path_mkfifo);
int32_t __chronolog_ext_fifo_opened(int32_t fd) CHRONOLOG_EXT(fifo_opened);
/* inotify: `flags` are preview 1's of descriptors, `path` is under `dir`, the mask is Linux's. */
int32_t __chronolog_ext_watch_open(int32_t flags, int32_t *fd) CHRONOLOG_EXT(watch_open);
int32_t __chronolog_ext_watch_add(int32_t fd, int32_t dir, const char *path, size_t len, int32_t mask, int32_t *wd) CHRONOLOG_EXT(watch_add);
int32_t __chronolog_ext_watch_remove(int32_t fd, int32_t wd) CHRONOLOG_EXT(watch_remove);
/* eventfd (flag 1: a semaphore), signalfd (`fd` -1: a new one) and epoll, whose events are `struct epoll_event`s. `flags` as above. */
int32_t __chronolog_ext_event_open(uint32_t initial, int32_t flags, int32_t *fd) CHRONOLOG_EXT(event_open);
int32_t __chronolog_ext_sig_open(int32_t fd, uint32_t low, uint32_t high, int32_t flags, int32_t *made) CHRONOLOG_EXT(sig_open);
int32_t __chronolog_ext_epoll_open(int32_t flags, int32_t *fd) CHRONOLOG_EXT(epoll_open);
int32_t __chronolog_ext_epoll_ctl(int32_t epfd, int32_t op, int32_t fd, uint32_t events, uint32_t low, uint32_t high) CHRONOLOG_EXT(epoll_ctl);
int32_t __chronolog_ext_epoll_wait(int32_t epfd, void *events, int32_t most, int64_t ns, uint32_t *count) CHRONOLOG_EXT(epoll_wait);
/* O_PATH. Flags: 1 follows a link at the end, 2 only a directory. */
int32_t __chronolog_ext_path_hold(int32_t dir, int32_t flags, const char *path, size_t len, int32_t *fd) CHRONOLOG_EXT(path_hold);
/* Sockets of this job: a Unix socket's address is a name, the other's 127.0.0.1:port. */
/* What the file that a Unix socket is bound to has: a mark, how long the name is that the runtime knows it by, and that.
 * All are of one size. */
#define CHRONOLOG_SOCKET_MARK "chronolog-socket"
#define CHRONOLOG_SOCKET_NAME 200
struct chronolog_socket_file { char mark[sizeof CHRONOLOG_SOCKET_MARK]; unsigned char length; char name[CHRONOLOG_SOCKET_NAME]; };
int __chronolog_socket_file(int fd, struct chronolog_socket_file *);
int32_t __chronolog_ext_sock_open(int32_t domain, int32_t type, int32_t *fd) CHRONOLOG_EXT(sock_open);
int32_t __chronolog_ext_sock_pair(int32_t type, int32_t fds[2]) CHRONOLOG_EXT(sock_pair);
int32_t __chronolog_ext_sock_bind(int32_t fd, const char *address, size_t len) CHRONOLOG_EXT(sock_bind);
int32_t __chronolog_ext_sock_connect(int32_t fd, const char *address, size_t len) CHRONOLOG_EXT(sock_connect);
int32_t __chronolog_ext_sock_listen(int32_t fd, int32_t backlog) CHRONOLOG_EXT(sock_listen);
int32_t __chronolog_ext_sock_accept(int32_t fd, int32_t *accepted, int32_t flags) CHRONOLOG_EXT(sock_accept);
/* `how`: 1 reading, 2 writing; 4: the last close is to break the connection, 0: it is not; 8 answers with SO_ERROR. */
int32_t __chronolog_ext_sock_shutdown(int32_t fd, int32_t how) CHRONOLOG_EXT(sock_shutdown);
/* `name`: how long the address is, and the domain. */
int32_t __chronolog_ext_sock_name(int32_t fd, int32_t peer, char *address, size_t cap, uint32_t name[2]) CHRONOLOG_EXT(sock_name);
/* Flags: 1 leaves what it reads, 2 does not wait. `got`: the bytes, the length of the address and of the whole datagram. */
int32_t __chronolog_ext_sock_send(int32_t fd, const void *data, size_t len, int32_t flags, const char *address, size_t address_len, uint32_t *sent) CHRONOLOG_EXT(sock_send);
int32_t __chronolog_ext_sock_recv(int32_t fd, void *data, size_t len, int32_t flags, char *address, size_t cap, uint32_t got[3]) CHRONOLOG_EXT(sock_recv);
/* The same with descriptors that go with the first byte (`msg.c`). `got` ends with how many came. */
int32_t __chronolog_ext_sock_send_fds(int32_t fd, const void *data, size_t len, int32_t flags, const char *address, size_t address_len, const int32_t *fds, size_t nfds, uint32_t *sent) CHRONOLOG_EXT(sock_send_fds);
int32_t __chronolog_ext_sock_recv_fds(int32_t fd, void *data, size_t len, int32_t flags, char *address, size_t cap, int32_t *fds, size_t fds_cap, uint32_t got[4]) CHRONOLOG_EXT(sock_recv_fds);
struct sockaddr;
/* What `msg.c` needs of `sockets.c`. `named`: the address that a datagram goes to, and its length, 0 for none and -1 with errno. */
struct chronolog_sock_wait { int64_t due; int fd; unsigned char sending, no_wait, timed; };
struct chronolog_sock_wait __chronolog_sock_wait(int fd, int sending, int flags);
int __chronolog_sock_again(const struct chronolog_sock_wait *wait, int32_t rc);
/* Whether `read` (0) or `write` (1) of this descriptor has a time limit, and the call that keeps it: 0 or the errno. */
int __chronolog_sock_timed(int fd, int sending);
int32_t __chronolog_sock_transfer(int fd, int sending, const __wasi_ciovec_t *v, int count, uint32_t *done);
int __chronolog_sock_named(int fd, const struct sockaddr *at, unsigned at_len, char name[CHRONOLOG_SOCKET_NAME]);
void __chronolog_sock_from(int fd, const char *name, size_t len, struct sockaddr *at, unsigned *at_len);
void __chronolog_sock_came(int fd);
/* Memory at `at` that this program shares with an open file, or for -1 with the processes it forks. */
int32_t __chronolog_ext_map_shared(void *at, size_t len, int32_t prot, int32_t fd, int64_t offset) CHRONOLOG_EXT(map_shared);
int32_t __chronolog_ext_map_move(void *at, void *to, size_t len) CHRONOLOG_EXT(map_move);
int32_t __chronolog_ext_munmap(void *at, size_t len) CHRONOLOG_EXT(munmap);
int32_t __chronolog_ext_mprotect(void *at, size_t len, int32_t prot) CHRONOLOG_EXT(mprotect);
int32_t __chronolog_ext_msync(void *at, size_t len, int32_t flags) CHRONOLOG_EXT(msync);
int32_t __chronolog_ext_fork(void *control, int32_t *pid) CHRONOLOG_EXT(fork);

/* posix_spawn's work for exec: the errno of an exec that failed. */
int __chronolog_exec(const char *command, char *const argv[], char *const envp[]);
/* posix_spawnp, or execvpe where `pid` is NULL. */
#include <spawn.h>
int __chronolog_spawn_found(pid_t *__restrict pid, const char *file, const posix_spawn_file_actions_t *,
                            const posix_spawnattr_t *__restrict, char *const argv[], char *const envp[]);

/* Record locks (locks.c), linked in with fcntl. */
struct flock;
int __chronolog_record_lock(int fd, int cmd, struct flock *lock);
__attribute__((weak)) void __chronolog_locks_close(int fd);
__attribute__((weak)) void __chronolog_locks_none(void);

/* malloc.c, where the program has no malloc of its own: 1 before a fork, 0 after it in both. */
__attribute__((weak)) void __chronolog_malloc_fork(int before);

/* fork's child has the one thread that called (threads.c), linked in with pthread_create. */
__attribute__((weak)) void __chronolog_threads_none(void);
__attribute__((weak)) void __chronolog_timers_none(void); /* and no timer (timers.c) */
/* Before and after a wait (cancel.c, linked in with pthread_cancel): ends the thread if another has cancelled it.
 * ECANCELED where the thread wants to hear of it, 0 otherwise. */
__attribute__((weak)) int __chronolog_cancelled(void);
#define CHRONOLOG_CANCELLATION_POINT() ((void)(__chronolog_cancelled && __chronolog_cancelled()))

void __chronolog_ids_none(void);     /* its own number and its parent's are asked for again */

/* The one account (identity.c). */
unsigned __chronolog_uid(void);
#define CHRONOLOG_GID 1000u

/* Run pending signal handlers. Returns 1 if a handler ran that does not restart calls. */
int __chronolog_signals_dispatch(void);
void __chronolog_signals_poll(void);
unsigned long __chronolog_signals_handled(void); /* how many handlers have run */
/* The descriptor is the terminal and waits (no O_NONBLOCK): EAGAIN means "suspended, retry". */
int __chronolog_waits_on_terminal(int fd);

/* Map a command path to the package namespace: x, /pkg/x, and /bin/x, /usr/bin/x, ... to /pkg/x.
 * Any other path with a slash names a program file and is copied as given (`cap` bytes at most). */
int __chronolog_command_path(const char *path, char *out, size_t cap);

#endif
