/* SPDX-License-Identifier: MIT */
/* Sockets between the processes of one job (CONTRACT.md#sockets): Unix ones, and TCP and UDP on 127.0.0.1.
 * A Unix socket that is bound to a path has a file there, as on Linux, with the name that the runtime knows it by:
 * who can read the file can connect, and one that is gone from its path can no longer be reached. */
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#include <wasi/api.h>
#include "internal.h"

__attribute__((weak)) rlim_t __chronolog_rlimit_cur(int resource);
static int over_nofile(int fd) {
  if (!__chronolog_rlimit_cur) return 0;
  return (rlim_t)fd >= __chronolog_rlimit_cur(RLIMIT_NOFILE);
}

enum { UNIX = 1, INET = 2, STREAM = 1, DGRAM = 2, PEEK = 1, DONT_WAIT = 2, NAME = CHRONOLOG_SOCKET_NAME };

static int fail(int error) { errno = error; return -1; }
static int result(int32_t rc) { return rc ? fail(rc) : 0; }

/* -1 and errno where `fd` is no socket. */
static int kind(int fd) {
  __wasi_fdstat_t st;
  int rc = __wasi_fd_fdstat_get(fd, &st);
  if (rc) return fail(rc);
  if (st.fs_filetype == __WASI_FILETYPE_SOCKET_STREAM) return SOCK_STREAM;
  return st.fs_filetype == __WASI_FILETYPE_SOCKET_DGRAM ? SOCK_DGRAM : fail(ENOTSOCK);
}
static int waits(int fd) {
  __wasi_fdstat_t st;
  return !__wasi_fd_fdstat_get(fd, &st) && !(st.fs_flags & __WASI_FDFLAGS_NONBLOCK);
}

/* The options that are on. They change nothing here, but are read back. */
enum { DESCRIPTORS = 1024 };
static unsigned char options[DESCRIPTORS];
/* SO_RCVTIMEO and SO_SNDTIMEO in microseconds, one more than given: 0 is none. */
static int64_t timeouts[DESCRIPTORS][2];
/* SO_LINGER: its seconds and one more, 0 for none. */
static int lingers[DESCRIPTORS];
static int option_bit(int level, int option) {
  if (level == IPPROTO_TCP) return option == TCP_NODELAY ? 1 : 0;
  if (level != SOL_SOCKET) return 0;
  switch (option) {
  case SO_REUSEADDR: return 2;
  case SO_REUSEPORT: return 4;
  case SO_KEEPALIVE: return 8;
  case SO_BROADCAST: return 16;
  case SO_DONTROUTE: return 32;
  case SO_OOBINLINE: return 64;
  case SO_DEBUG: return 128;
  default: return 0;
  }
}

/* A socket that has just been made. */
static int with_flags(int fd, int type) {
  if (fd < DESCRIPTORS) options[fd] = 0, lingers[fd] = 0, timeouts[fd][0] = timeouts[fd][1] = 0;
  if (type & SOCK_NONBLOCK) fcntl(fd, F_SETFL, O_RDWR | O_NONBLOCK);
  return fd;
}
static int type_of(int type) {
  type &= ~(SOCK_NONBLOCK | SOCK_CLOEXEC);
  return type == SOCK_STREAM ? STREAM : type == SOCK_DGRAM ? DGRAM : 0;
}

static int closing(int type) { return type & SOCK_CLOEXEC ? CHRONOLOG_CLOEXEC : 0; }

int socket(int domain, int type, int protocol) {
  int32_t fd;
  int t = type_of(type);
  if (domain != AF_UNIX && domain != AF_INET) return fail(EAFNOSUPPORT);
  if (!t) return fail(domain == AF_INET && (type & 0xff) == SOCK_RAW ? EPERM : EPROTONOSUPPORT);
  if (protocol && (domain == AF_UNIX || protocol != (t == STREAM ? IPPROTO_TCP : IPPROTO_UDP))) return fail(EPROTONOSUPPORT);
  int32_t rc = __chronolog_ext_sock_open(domain == AF_UNIX ? UNIX : INET, t | closing(type), &fd);
  if (rc) return fail(rc);
  if (over_nofile(fd)) { close(fd); return fail(EMFILE); }
  return with_flags(fd, type);
}

int socketpair(int domain, int type, int protocol, int fds[2]) {
  int t = type_of(type);
  if (domain != AF_UNIX) return fail(domain == AF_INET ? EOPNOTSUPP : EAFNOSUPPORT);
  if (!t || protocol) return fail(EPROTONOSUPPORT);
  int32_t rc = __chronolog_ext_sock_pair(t | closing(type), fds);
  if (rc) return fail(rc);
  if (over_nofile(fds[0]) || over_nofile(fds[1])) {
    close(fds[0]);
    close(fds[1]);
    return fail(EMFILE);
  }
  with_flags(fds[0], type);
  with_flags(fds[1], type);
  return 0;
}

/* The path that `at` names, for open; the length, 0 for no name and -1 for one that is no path. */
static int path_of(const struct sockaddr_un *at, socklen_t len, char path[sizeof at->sun_path + 1]) {
  size_t n = len - offsetof(struct sockaddr_un, sun_path);
  if (len <= offsetof(struct sockaddr_un, sun_path) || len > sizeof *at) return 0;
  if (!at->sun_path[0]) return -1;
  n = strnlen(at->sun_path, n);
  memcpy(path, at->sun_path, n);
  path[n] = 0;
  return n;
}

/* What the runtime calls the address that a socket is to have or to reach: its length, or -1 and errno. */
static int named(const struct sockaddr *at, socklen_t len, char name[NAME], int own) {
  if (len < sizeof(sa_family_t)) return fail(EINVAL);
  if (at->sa_family == AF_INET) {
    const struct sockaddr_in *in = (const void *)at;
    if (len < sizeof *in) return fail(EINVAL);
    uint32_t host = ntohl(in->sin_addr.s_addr);
    if (host != INADDR_LOOPBACK && host != INADDR_ANY) return fail(own ? EADDRNOTAVAIL : ENETUNREACH);
    if (!own && !in->sin_port) return fail(ECONNREFUSED);
    return snprintf(name, NAME, own && host == INADDR_ANY ? "0.0.0.0:%d" : "127.0.0.1:%d", ntohs(in->sin_port));
  }
  if (at->sa_family != AF_UNIX) return fail(EAFNOSUPPORT);
  const struct sockaddr_un *un = (const void *)at;
  char path[sizeof un->sun_path + 1];
  static unsigned count;
  if (len > sizeof *un) return fail(EINVAL);
  int n = path_of(un, len, path);
  /* Without a name it gets one that nobody has, as on Linux */
  if (!n) {
    if (!own) return fail(EINVAL);
    name[0] = 0;
    return 1 + snprintf(name + 1, NAME - 1, "%x.%x", (int)getpid(), __atomic_add_fetch(&count, 1, __ATOMIC_RELAXED));
  }
  if (n < 0) {
    /* An abstract one has no file. A bare NUL is one on Linux, and here none: Python sends it for "", and expects an error where it does not run on Linux */
    n = len - offsetof(struct sockaddr_un, sun_path);
    if (n <= 1) return fail(EINVAL);
    memcpy(name, un->sun_path, n);
    return n;
  }
  if (own) {
    n = snprintf(name, NAME, "%s", path);
    return n + 1 + snprintf(name + n + 1, NAME - n - 1, "%d.%u", (int)getpid(), __atomic_add_fetch(&count, 1, __ATOMIC_RELAXED));
  }
  struct chronolog_socket_file file;
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  int is = __chronolog_socket_file(fd, &file);
  close(fd);
  if (!is) return fail(ECONNREFUSED);
  memcpy(name, file.name, file.length);
  return file.length;
}

/* The family of a socket's own address: EINVAL for one of another. */
static int same_family(int fd, const struct sockaddr *at) {
  uint32_t is[2];
  char none[1];
  int32_t rc = __chronolog_ext_sock_name(fd, 0, none, 0, is);
  if (rc) return fail(rc);
  return at->sa_family == (is[1] == UNIX ? AF_UNIX : AF_INET) ? 0 : fail(at->sa_family == AF_UNSPEC || is[1] == UNIX ? EINVAL : EAFNOSUPPORT);
}

int bind(int fd, const struct sockaddr *at, socklen_t len) {
  char name[NAME], path[sizeof((struct sockaddr_un *)0)->sun_path + 1];
  if (kind(fd) < 0 || same_family(fd, at)) return -1;
  int file = -1, n;
  if (at->sa_family == AF_UNIX && path_of((const void *)at, len, path) > 0) {
    file = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0777);
    if (file < 0) return fail(errno == EEXIST ? EADDRINUSE : errno);
  }
  int32_t rc;
  do {
    n = named(at, len, name, 1);
    rc = n < 0 ? errno : __chronolog_ext_sock_bind(fd, name, n);
  } while (file >= 0 && rc == EADDRINUSE);
  if (file >= 0) {
    struct chronolog_socket_file text = {.length = rc ? 0 : n};
    memcpy(text.mark, CHRONOLOG_SOCKET_MARK, sizeof text.mark);
    memcpy(text.name, name, text.length);
    if (!rc && write(file, &text, sizeof text) < 0) rc = errno;
    close(file);
    if (rc) unlink(path);
  }
  return result(rc);
}

static int64_t now(void) {
  __wasi_timestamp_t ns = 0;
  return __wasi_clock_time_get(__WASI_CLOCKID_MONOTONIC, 1, &ns) ? 0 : (int64_t)ns;
}
static int64_t left(const struct chronolog_sock_wait *wait) { return wait->due - now(); }
/* A call that begins, and how long it may wait. */
struct chronolog_sock_wait __chronolog_sock_wait(int fd, int sending, int flags) {
  struct chronolog_sock_wait wait = {.fd = fd, .sending = sending, .no_wait = flags & MSG_DONTWAIT || !waits(fd)};
  int64_t us = fd < DESCRIPTORS ? timeouts[fd][sending] : 0;
  if (us && !wait.no_wait) {
    wait.timed = 1;
    if (__builtin_mul_overflow(us - 1, (int64_t)1000, &wait.due) || __builtin_add_overflow(wait.due, now(), &wait.due)) wait.due = INT64_MAX;
  }
  return wait;
}
int connect(int fd, const struct sockaddr *at, socklen_t len) {
  char name[NAME];
  if (kind(fd) < 0 || same_family(fd, at)) return -1;
  int n = named(at, len, name, 0);
  if (n < 0) return -1;
  struct chronolog_sock_wait wait = __chronolog_sock_wait(fd, 1, 0);
  for (;;) {
    int32_t rc = __chronolog_ext_sock_connect(fd, name, n);
    /* As many wait there as may */
    if (rc != EAGAIN || !waits(fd) || (wait.timed && left(&wait) <= 0)) return result(rc == EAGAIN && at->sa_family == AF_INET ? ECONNREFUSED : rc);
    if (usleep(1000)) return -1;
  }
}

int listen(int fd, int backlog) { return kind(fd) < 0 ? -1 : result(__chronolog_ext_sock_listen(fd, backlog)); }

/* The runtime's name as the address it is of: as much as there is room for, and how long the whole is. */
static void address(const char *name, uint32_t n, uint32_t domain, struct sockaddr *restrict out, socklen_t *restrict len) {
  union { struct sockaddr_in in; struct sockaddr_un un; } at;
  size_t size;
  memset(&at, 0, sizeof at);
  if (domain == INET) {
    const char *port = n ? memchr(name, ':', n) : NULL;
    at.in.sin_family = AF_INET;
    if (port) {
      at.in.sin_addr.s_addr = htonl(name[0] == '0' ? INADDR_ANY : INADDR_LOOPBACK);
      int number = 0;
      while (++port < name + n) number = number * 10 + *port - '0';
      at.in.sin_port = htons(number);
    }
    size = sizeof at.in;
  } else {
    at.un.sun_family = AF_UNIX;
    size_t path = n && name[0] ? strnlen(name, n) + 1 : n;
    if (path > sizeof at.un.sun_path) path = sizeof at.un.sun_path;
    memcpy(at.un.sun_path, name, n && name[0] ? path - 1 : path);
    size = offsetof(struct sockaddr_un, sun_path) + path;
  }
  memcpy(out, &at, size < *len ? size : *len);
  *len = size;
}

static int name_of(int fd, int peer, struct sockaddr *restrict out, socklen_t *restrict len) {
  char name[NAME];
  uint32_t is[2];
  if (kind(fd) < 0) return -1;
  int32_t rc = __chronolog_ext_sock_name(fd, peer, name, sizeof name, is);
  if (rc) return fail(rc);
  address(name, is[0], is[1], out, len);
  return 0;
}
int getsockname(int fd, struct sockaddr *restrict at, socklen_t *restrict len) { return name_of(fd, 0, at, len); }
int getpeername(int fd, struct sockaddr *restrict at, socklen_t *restrict len) { return name_of(fd, 1, at, len); }

/* Whether a call that waits is to be made again: a signal ended it, and its handler restarts calls. Else errno is set.
 * One with a time limit does not wait in the runtime: there is something to do now, or no time left. As on Linux no
 * signal's handler restarts it. */
int __chronolog_sock_again(const struct chronolog_sock_wait *wait, int32_t rc) {
  if (rc != EAGAIN || wait->no_wait) { errno = rc; return 0; }
  if (wait->timed) {
    int64_t ns = left(wait);
    struct pollfd at = {.fd = wait->fd, .events = wait->sending ? POLLOUT : POLLIN};
    int ready = ns > 0 ? ppoll(&at, 1, &(struct timespec){.tv_sec = ns / 1000000000, .tv_nsec = ns % 1000000000}, NULL) : 0;
    if (!ready) errno = EAGAIN;
    return ready > 0;
  }
  if (__chronolog_signals_dispatch()) { errno = EINTR; return 0; }
  return 1;
}

int accept4(int fd, struct sockaddr *restrict at, socklen_t *restrict len, int flags) {
  int32_t accepted, rc;
  if (kind(fd) < 0) return -1;
  struct chronolog_sock_wait wait = __chronolog_sock_wait(fd, 0, 0);
  __wasi_fdstat_t st;
  if (wait.timed && (rc = __wasi_fd_fdstat_get(fd, &st))) return fail(rc);
  do {
    CHRONOLOG_CANCELLATION_POINT();
    /* The runtime's call has no flag for it */
    if (wait.timed && (rc = __wasi_fd_fdstat_set_flags(fd, st.fs_flags | __WASI_FDFLAGS_NONBLOCK))) return fail(rc);
    rc = __chronolog_ext_sock_accept(fd, &accepted, closing(flags));
    if (wait.timed) (void)!__wasi_fd_fdstat_set_flags(fd, st.fs_flags);
  } while (rc && __chronolog_sock_again(&wait, rc));
  if (rc) return -1;
  if (over_nofile(accepted)) { close(accepted); return fail(EMFILE); }
  if (at) getpeername(accepted, at, len);
  with_flags(accepted, flags);
  if (fd < DESCRIPTORS && accepted < DESCRIPTORS) {
    options[accepted] = options[fd];
    lingers[accepted] = lingers[fd];
    memcpy(timeouts[accepted], timeouts[fd], sizeof timeouts[fd]);
  }
  return accepted;
}
int accept(int fd, struct sockaddr *restrict at, socklen_t *restrict len) { return accept4(fd, at, len, 0); }

int shutdown(int fd, int how) { return kind(fd) < 0 ? -1 : result(__chronolog_ext_sock_shutdown(fd, how)); }

int __chronolog_sock_named(int fd, const struct sockaddr *at, socklen_t at_len, char name[NAME]) {
  int type = kind(fd);
  if (type < 0) return -1;
  /* A stream goes to who it is connected with */
  if (!at || !at_len || type != SOCK_DGRAM) return 0;
  return same_family(fd, at) ? -1 : named(at, at_len, name, 0);
}
ssize_t sendto(int fd, const void *data, size_t len, int flags, const struct sockaddr *at, socklen_t at_len) {
  char name[NAME];
  int n = __chronolog_sock_named(fd, at, at_len, name);
  if (n < 0) return -1;
  if (flags & MSG_OOB) return fail(EOPNOTSUPP);
  struct chronolog_sock_wait wait = __chronolog_sock_wait(fd, 1, flags);
  uint32_t went;
  size_t sent = 0;
  int32_t rc;
  do {
    CHRONOLOG_CANCELLATION_POINT();
    rc = __chronolog_ext_sock_send(fd, (const char *)data + sent, len - sent, wait.no_wait || wait.timed ? DONT_WAIT : 0, name, n, &went);
    if (!rc) sent += went;
    /* What waits sends all of it, or what it could before its time was up */
  } while (rc ? __chronolog_sock_again(&wait, rc) : wait.timed && sent < len);
  if (rc && sent) return sent;
  /* A network loses what is for nobody, and only who is connected hears of it */
  if (rc == ECONNREFUSED && n && at->sa_family == AF_INET) return len;
  if (rc == EPIPE && !(flags & MSG_NOSIGNAL)) { raise(SIGPIPE); errno = EPIPE; }
  return rc ? -1 : (ssize_t)sent;
}
ssize_t send(int fd, const void *data, size_t len, int flags) { return sendto(fd, data, len, flags, NULL, 0); }

/* Who sent a datagram, as `recvfrom` says it. */
void __chronolog_sock_from(int fd, const char *name, size_t len, struct sockaddr *at, socklen_t *at_len) {
  uint32_t is[2];
  char none[1];
  __chronolog_ext_sock_name(fd, 0, none, 0, is);
  address(name, len, is[1], at, at_len);
}
ssize_t recvfrom(int fd, void *restrict data, size_t len, int flags, struct sockaddr *restrict at, socklen_t *restrict at_len) {
  char name[NAME];
  uint32_t got[3];
  int type = kind(fd);
  size_t done = 0;
  if (type < 0) return -1;
  if (flags & MSG_OOB) return fail(EINVAL);
  struct chronolog_sock_wait wait = __chronolog_sock_wait(fd, 0, flags);
  for (;;) {
    int32_t rc;
    do {
      CHRONOLOG_CANCELLATION_POINT();
      rc = __chronolog_ext_sock_recv(fd, (char *)data + done, len - done, (flags & MSG_PEEK ? PEEK : 0) | (wait.no_wait || wait.timed ? DONT_WAIT : 0), name, sizeof name, got);
    } while (rc && __chronolog_sock_again(&wait, rc));
    if (rc) return done ? (ssize_t)done : -1;
    done += got[0];
    if (type == SOCK_DGRAM || !(flags & MSG_WAITALL) || flags & MSG_PEEK || done == len || !got[0]) break;
  }
  if (at_len) {
    if (type == SOCK_STREAM) *at_len = 0;
    else if (at) __chronolog_sock_from(fd, name, got[1], at, at_len);
  }
  return done;
}
ssize_t recv(int fd, void *data, size_t len, int flags) { return recvfrom(fd, data, len, flags, NULL, NULL); }

int __chronolog_sock_timed(int fd, int sending) { return fd >= 0 && fd < DESCRIPTORS && timeouts[fd][sending] && kind(fd) >= 0; }
int32_t __chronolog_sock_transfer(int fd, int sending, const __wasi_ciovec_t *v, int count, uint32_t *done) {
  size_t len = 0, at = 0;
  for (int i = 0; i < count; i++) len += v[i].buf_len;
  char *all = count == 1 ? (char *)v->buf : malloc(len + 1);
  if (!all) return ENOBUFS;
  if (sending && count != 1) for (int i = 0; i < count; at += v[i++].buf_len) memcpy(all + at, v[i].buf, v[i].buf_len);
  ssize_t n = sending ? send(fd, all, len, 0) : recv(fd, all, len, 0);
  int32_t error = n < 0 ? errno : 0;
  if (!sending && count != 1) for (int i = 0; i < count && (ssize_t)at < n; i++) {
    size_t part = (size_t)n - at < v[i].buf_len ? (size_t)n - at : v[i].buf_len;
    memcpy((void *)v[i].buf, all + at, part);
    at += part;
  }
  if (count != 1) free(all);
  if (!error) *done = n;
  return error;
}

/* A descriptor that somebody sent has a number of this process, which may have been another's. */
void __chronolog_sock_came(int fd) { with_flags(fd, 0); }

int setsockopt(int fd, int level, int option, const void *value, socklen_t len) {
  int bit = option_bit(level, option), on;
  if (kind(fd) < 0) return -1;
  if (bit) {
    if (len < sizeof on) return fail(EINVAL);
    memcpy(&on, value, sizeof on);
    if (fd < DESCRIPTORS) {
      if (on) __atomic_or_fetch(&options[fd], bit, __ATOMIC_RELAXED);
      else __atomic_and_fetch(&options[fd], ~bit, __ATOMIC_RELAXED);
    }
    return 0;
  }
  if (level != SOL_SOCKET) return level == IPPROTO_TCP || level == IPPROTO_IP ? 0 : fail(ENOPROTOOPT);
  switch (option) {
  case SO_SNDBUF: case SO_RCVBUF: return 0;
  case SO_LINGER: {
    struct linger l;
    if (len < sizeof l) return fail(EINVAL);
    memcpy(&l, value, sizeof l);
    int rc = __chronolog_ext_sock_shutdown(fd, l.l_onoff && !l.l_linger ? 4 : 0);
    if (rc) return fail(rc);
    if (fd < DESCRIPTORS) lingers[fd] = l.l_onoff ? l.l_linger + 1 : 0;
    return 0;
  }
  case SO_RCVTIMEO: case SO_SNDTIMEO: {
    struct timeval t;
    if (len < sizeof t) return fail(EINVAL);
    memcpy(&t, value, sizeof t);
    if (t.tv_usec < 0 || t.tv_usec >= 1000000) return fail(EDOM);
    if (fd >= DESCRIPTORS) return fail(ENOPROTOOPT);
    /* Zero is no limit, and less than zero no time at all */
    timeouts[fd][option == SO_SNDTIMEO] = t.tv_sec < 0 ? 1 : !t.tv_sec && !t.tv_usec ? 0 : t.tv_sec > INT64_MAX / 2000000 ? INT64_MAX / 2 : t.tv_sec * 1000000 + t.tv_usec + 1;
    return 0;
  }
  default: return fail(ENOPROTOOPT);
  }
}
int getsockopt(int fd, int level, int option, void *restrict value, socklen_t *restrict len) {
  int type = kind(fd), bit = option_bit(level, option), is = 0;
  if (type < 0) return -1;
  if (bit) is = fd < DESCRIPTORS && options[fd] & bit ? 1 : 0;
  else if (level == SOL_SOCKET) {
    uint32_t its[2];
    char none[1];
    switch (option) {
    case SO_TYPE: is = type; break;
    case SO_SNDBUF: case SO_RCVBUF: is = 65536; break;
    case SO_PROTOCOL: case SO_DOMAIN:
      __chronolog_ext_sock_name(fd, 0, none, 0, its);
      is = option == SO_DOMAIN ? its[1] == UNIX ? AF_UNIX : AF_INET : its[1] == UNIX ? 0 : type == SOCK_STREAM ? IPPROTO_TCP : IPPROTO_UDP;
      break;
    case SO_ERROR: is = __chronolog_ext_sock_shutdown(fd, 8); break;
    case SO_LINGER: {
      int s = fd < DESCRIPTORS ? lingers[fd] : 0;
      struct linger l = {.l_onoff = s != 0, .l_linger = s ? s - 1 : 0};
      if (*len > sizeof l) *len = sizeof l;
      memcpy(value, &l, *len);
      return 0;
    }
    case SO_RCVTIMEO: case SO_SNDTIMEO: {
      int64_t us = fd < DESCRIPTORS && timeouts[fd][option == SO_SNDTIMEO] ? timeouts[fd][option == SO_SNDTIMEO] - 1 : 0;
      struct timeval t = {.tv_sec = us / 1000000, .tv_usec = us % 1000000};
      if (*len > sizeof t) *len = sizeof t;
      memcpy(value, &t, *len);
      return 0;
    }
    default: return fail(ENOPROTOOPT);
    }
  } else if (level != IPPROTO_TCP && level != IPPROTO_IP) return fail(ENOPROTOOPT);
  memcpy(value, &is, *len < sizeof is ? *len : sizeof is);
  if (*len > sizeof is) *len = sizeof is;
  return 0;
}
