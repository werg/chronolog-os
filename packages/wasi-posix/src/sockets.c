/* SPDX-License-Identifier: MIT */
/* Sockets between the processes of one job (CONTRACT.md#sockets): Unix ones, and TCP and UDP on 127.0.0.1.
 * A Unix socket that is bound to a path has a file there, as on Linux, with the name that the runtime knows it by:
 * who can read the file can connect, and one that is gone from its path can no longer be reached. */
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#include <wasi/api.h>
#include "internal.h"

enum { UNIX = 1, INET = 2, STREAM = 1, DGRAM = 2, PEEK = 1, DONT_WAIT = 2, NAME = CHRONOLOG_SOCKET_NAME };
void __chronolog_cloexec_set(int fd, int on);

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
  if (fd < DESCRIPTORS) options[fd] = 0;
  if (type & SOCK_NONBLOCK) fcntl(fd, F_SETFL, O_RDWR | O_NONBLOCK);
  if (type & SOCK_CLOEXEC) __chronolog_cloexec_set(fd, 1);
  return fd;
}
static int type_of(int type) {
  type &= ~(SOCK_NONBLOCK | SOCK_CLOEXEC);
  return type == SOCK_STREAM ? STREAM : type == SOCK_DGRAM ? DGRAM : 0;
}

int socket(int domain, int type, int protocol) {
  int32_t fd;
  int t = type_of(type);
  if (domain != AF_UNIX && domain != AF_INET) return fail(EAFNOSUPPORT);
  if (!t) return fail(domain == AF_INET && (type & 0xff) == SOCK_RAW ? EPERM : EPROTONOSUPPORT);
  if (protocol && (domain == AF_UNIX || protocol != (t == STREAM ? IPPROTO_TCP : IPPROTO_UDP))) return fail(EPROTONOSUPPORT);
  int32_t rc = __chronolog_ext_sock_open(domain == AF_UNIX ? UNIX : INET, t, &fd);
  return rc ? fail(rc) : with_flags(fd, type);
}

int socketpair(int domain, int type, int protocol, int fds[2]) {
  int t = type_of(type);
  if (domain != AF_UNIX) return fail(domain == AF_INET ? EOPNOTSUPP : EAFNOSUPPORT);
  if (!t || protocol) return fail(EPROTONOSUPPORT);
  int32_t rc = __chronolog_ext_sock_pair(t, fds);
  if (rc) return fail(rc);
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
  int n = path_of(un, len, path);
  /* Without a name it gets one that nobody has, as on Linux */
  if (!n) {
    if (!own) return fail(EINVAL);
    name[0] = 0;
    return 1 + snprintf(name + 1, NAME - 1, "%x.%x", (int)getpid(), ++count);
  }
  if (n < 0) {
    /* An abstract one has no file */
    n = len - offsetof(struct sockaddr_un, sun_path);
    memcpy(name, un->sun_path, n);
    return n;
  }
  if (own) {
    n = snprintf(name, NAME, "%s", path);
    return n + 1 + snprintf(name + n + 1, NAME - n - 1, "%d.%u", (int)getpid(), ++count);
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

int connect(int fd, const struct sockaddr *at, socklen_t len) {
  char name[NAME];
  if (kind(fd) < 0 || same_family(fd, at)) return -1;
  int n = named(at, len, name, 0);
  if (n < 0) return -1;
  for (;;) {
    int32_t rc = __chronolog_ext_sock_connect(fd, name, n);
    /* As many wait there as may */
    if (rc != EAGAIN || !waits(fd)) return result(rc == EAGAIN && at->sa_family == AF_INET ? ECONNREFUSED : rc);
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

/* Whether a call that waits is to be made again: a signal ended it, and its handler restarts calls. Else errno is set. */
static int again(int fd, int32_t rc, int no_wait) {
  if (rc != EAGAIN || no_wait || !waits(fd)) { errno = rc; return 0; }
  if (__chronolog_signals_dispatch()) { errno = EINTR; return 0; }
  return 1;
}

int accept4(int fd, struct sockaddr *restrict at, socklen_t *restrict len, int flags) {
  int32_t accepted, rc;
  if (kind(fd) < 0) return -1;
  do {
    CHRONOLOG_CANCELLATION_POINT();
    rc = __chronolog_ext_sock_accept(fd, &accepted);
  } while (rc && again(fd, rc, 0));
  if (rc) return -1;
  if (at) getpeername(accepted, at, len);
  with_flags(accepted, flags);
  if (fd < DESCRIPTORS && accepted < DESCRIPTORS) options[accepted] = options[fd];
  return accepted;
}
int accept(int fd, struct sockaddr *restrict at, socklen_t *restrict len) { return accept4(fd, at, len, 0); }

int shutdown(int fd, int how) { return kind(fd) < 0 ? -1 : result(__chronolog_ext_sock_shutdown(fd, how)); }

ssize_t sendto(int fd, const void *data, size_t len, int flags, const struct sockaddr *at, socklen_t at_len) {
  char name[NAME];
  int type = kind(fd), n = 0, no_wait = flags & MSG_DONTWAIT;
  if (type < 0) return -1;
  if (flags & MSG_OOB) return fail(EOPNOTSUPP);
  /* A stream goes to who it is connected with */
  if (at && at_len && type == SOCK_DGRAM && (same_family(fd, at) || (n = named(at, at_len, name, 0)) < 0)) return -1;
  uint32_t sent;
  int32_t rc;
  do {
    CHRONOLOG_CANCELLATION_POINT();
    rc = __chronolog_ext_sock_send(fd, data, len, no_wait ? DONT_WAIT : 0, name, n, &sent);
  } while (rc && again(fd, rc, no_wait));
  /* A network loses what is for nobody, and only who is connected hears of it */
  if (rc == ECONNREFUSED && n && at->sa_family == AF_INET) return len;
  if (rc == EPIPE && !(flags & MSG_NOSIGNAL)) { raise(SIGPIPE); errno = EPIPE; }
  return rc ? -1 : (ssize_t)sent;
}
ssize_t send(int fd, const void *data, size_t len, int flags) { return sendto(fd, data, len, flags, NULL, 0); }

static ssize_t receive(int fd, void *data, size_t len, int flags, struct sockaddr *at, socklen_t *at_len, uint32_t *whole) {
  char name[NAME];
  uint32_t got[3];
  int type = kind(fd), no_wait = flags & MSG_DONTWAIT;
  size_t done = 0;
  if (type < 0) return -1;
  if (flags & MSG_OOB) return fail(EINVAL);
  for (;;) {
    int32_t rc;
    do {
      CHRONOLOG_CANCELLATION_POINT();
      rc = __chronolog_ext_sock_recv(fd, (char *)data + done, len - done, (flags & MSG_PEEK ? PEEK : 0) | (no_wait ? DONT_WAIT : 0), name, sizeof name, got);
    } while (rc && again(fd, rc, no_wait));
    if (rc) return done ? (ssize_t)done : -1;
    done += got[0];
    if (type == SOCK_DGRAM || !(flags & MSG_WAITALL) || flags & MSG_PEEK || done == len || !got[0]) break;
  }
  if (whole) *whole = type == SOCK_DGRAM ? got[2] : done;
  if (at_len) {
    if (type == SOCK_STREAM) *at_len = 0;
    else if (at) {
      uint32_t is[2];
      char none[1];
      __chronolog_ext_sock_name(fd, 0, none, 0, is);
      address(name, got[1], is[1], at, at_len);
    }
  }
  return done;
}
ssize_t recvfrom(int fd, void *restrict data, size_t len, int flags, struct sockaddr *restrict at, socklen_t *restrict at_len) {
  return receive(fd, data, len, flags, at, at_len, NULL);
}
ssize_t recv(int fd, void *data, size_t len, int flags) { return receive(fd, data, len, flags, NULL, NULL, NULL); }

static size_t total(const struct msghdr *m) {
  size_t n = 0;
  for (int i = 0; i < m->msg_iovlen; i++) n += m->msg_iov[i].iov_len;
  return n;
}
/* Descriptors and credentials are not passed on. */
ssize_t sendmsg(int fd, const struct msghdr *m, int flags) {
  if (m->msg_control && m->msg_controllen) return fail(EOPNOTSUPP);
  if (m->msg_iovlen == 1) return sendto(fd, m->msg_iov->iov_base, m->msg_iov->iov_len, flags, m->msg_name, m->msg_name ? m->msg_namelen : 0);
  size_t len = total(m), at = 0;
  char *all = malloc(len + 1);
  if (!all) return fail(ENOBUFS);
  for (int i = 0; i < m->msg_iovlen; at += m->msg_iov[i++].iov_len) memcpy(all + at, m->msg_iov[i].iov_base, m->msg_iov[i].iov_len);
  ssize_t rc = sendto(fd, all, len, flags, m->msg_name, m->msg_name ? m->msg_namelen : 0);
  int error = errno;
  free(all);
  errno = error;
  return rc;
}
ssize_t recvmsg(int fd, struct msghdr *m, int flags) {
  size_t len = total(m), at = 0;
  char *all = m->msg_iovlen == 1 ? m->msg_iov->iov_base : malloc(len + 1);
  uint32_t whole = 0;
  if (!all && m->msg_iovlen != 1) return fail(ENOBUFS);
  ssize_t got = receive(fd, all, len, flags, m->msg_name, m->msg_name ? &m->msg_namelen : NULL, &whole);
  int error = errno;
  if (m->msg_iovlen != 1) {
    for (int i = 0; i < m->msg_iovlen && (ssize_t)at < got; i++) {
      size_t part = (size_t)got - at < m->msg_iov[i].iov_len ? (size_t)got - at : m->msg_iov[i].iov_len;
      memcpy(m->msg_iov[i].iov_base, all + at, part);
      at += part;
    }
    free(all);
  }
  m->msg_controllen = 0;
  m->msg_flags = got >= 0 && whole > (size_t)got ? MSG_TRUNC : 0;
  errno = error;
  return got;
}

int setsockopt(int fd, int level, int option, const void *value, socklen_t len) {
  int bit = option_bit(level, option), on;
  if (kind(fd) < 0) return -1;
  if (bit) {
    if (len < sizeof on) return fail(EINVAL);
    memcpy(&on, value, sizeof on);
    if (fd < DESCRIPTORS) options[fd] = on ? options[fd] | bit : options[fd] & ~bit;
    return 0;
  }
  if (level != SOL_SOCKET) return level == IPPROTO_TCP || level == IPPROTO_IP ? 0 : fail(ENOPROTOOPT);
  switch (option) {
  case SO_SNDBUF: case SO_RCVBUF: case SO_LINGER: return 0;
  case SO_RCVTIMEO: case SO_SNDTIMEO: {
    const struct timeval *t = value;
    return len >= sizeof *t && !t->tv_sec && !t->tv_usec ? 0 : fail(ENOPROTOOPT);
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
    case SO_ERROR: break;
    case SO_LINGER: case SO_RCVTIMEO: case SO_SNDTIMEO:
      memset(value, 0, *len);
      return 0;
    default: return fail(ENOPROTOOPT);
    }
  } else if (level != IPPROTO_TCP && level != IPPROTO_IP) return fail(ENOPROTOOPT);
  memcpy(value, &is, *len < sizeof is ? *len : sizeof is);
  if (*len > sizeof is) *len = sizeof is;
  return 0;
}
