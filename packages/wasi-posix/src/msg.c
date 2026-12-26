/* SPDX-License-Identifier: MIT */
/* sendmsg and recvmsg with SCM_RIGHTS file descriptor passing over AF_UNIX sockets.
 * Kept in its own translation unit so programs that do not call sendmsg/recvmsg never import
 * wasi_ext.sock_send_fds or wasi_ext.sock_recv_fds. */
#include <errno.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include "internal.h"

enum { PEEK = 1, DONT_WAIT = 2, MAX_RIGHTS = 253 };

int __chronolog_sock_again(int fd, int32_t rc, int no_wait);
ssize_t __chronolog_sock_receive(int fd, void *data, size_t len, int flags, struct sockaddr *at, socklen_t *at_len, uint32_t *whole);

static ssize_t fail(int error) { errno = error; return -1; }

static size_t total_iov(const struct msghdr *m) {
  size_t n = 0;
  for (int i = 0; i < m->msg_iovlen; i++) n += m->msg_iov[i].iov_len;
  return n;
}

ssize_t sendmsg(int fd, const struct msghdr *m, int flags) {
  int32_t fds[MAX_RIGHTS];
  size_t nfds = 0;
  if (m->msg_control && m->msg_controllen) {
    for (struct cmsghdr *c = CMSG_FIRSTHDR(m); c; c = CMSG_NXTHDR((struct msghdr *)m, c)) {
      if (c->cmsg_level != SOL_SOCKET || c->cmsg_type != SCM_RIGHTS) return fail(EOPNOTSUPP);
      if (c->cmsg_len < CMSG_LEN(0)) return fail(EINVAL);
      size_t dlen = (size_t)c->cmsg_len - CMSG_LEN(0);
      if (dlen % sizeof(int) != 0) return fail(EINVAL);
      size_t count = dlen / sizeof(int);
      if (nfds + count > MAX_RIGHTS) return fail(EINVAL);
      memcpy(fds + nfds, CMSG_DATA(c), dlen);
      nfds += count;
    }
  }
  size_t len = total_iov(m);
  if (nfds == 0) {
    if (m->msg_iovlen == 1) return sendto(fd, m->msg_iov->iov_base, m->msg_iov->iov_len, flags, m->msg_name, m->msg_name ? m->msg_namelen : 0);
    char *all = malloc(len + 1);
    if (!all) return fail(ENOBUFS);
    size_t at = 0;
    for (int i = 0; i < m->msg_iovlen; at += m->msg_iov[i++].iov_len) memcpy(all + at, m->msg_iov[i].iov_base, m->msg_iov[i].iov_len);
    ssize_t rc = sendto(fd, all, len, flags, m->msg_name, m->msg_name ? m->msg_namelen : 0);
    int error = errno;
    free(all);
    errno = error;
    return rc;
  }
  if (flags & MSG_OOB) return fail(EOPNOTSUPP);
  const void *buf = m->msg_iovlen == 1 ? m->msg_iov->iov_base : NULL;
  char *heap = NULL;
  if (!buf) {
    heap = malloc(len + 1);
    if (!heap) return fail(ENOBUFS);
    size_t at = 0;
    for (int i = 0; i < m->msg_iovlen; at += m->msg_iov[i++].iov_len) memcpy(heap + at, m->msg_iov[i].iov_base, m->msg_iov[i].iov_len);
    buf = heap;
  }
  int no_wait = flags & MSG_DONTWAIT;
  uint32_t sent = 0;
  int32_t rc;
  do {
    CHRONOLOG_CANCELLATION_POINT();
    rc = __chronolog_ext_sock_send_fds(fd, buf, len, no_wait ? DONT_WAIT : 0, fds, nfds, &sent);
  } while (rc && __chronolog_sock_again(fd, rc, no_wait));
  free(heap);
  if (rc == EPIPE && !(flags & MSG_NOSIGNAL)) { raise(SIGPIPE); errno = EPIPE; }
  return rc ? -1 : (ssize_t)sent;
}

ssize_t recvmsg(int fd, struct msghdr *m, int flags) {
  size_t len = total_iov(m);
  int wants_cmsg = m->msg_control && m->msg_controllen >= CMSG_SPACE(sizeof(int));
  if (wants_cmsg) {
    uint32_t info[2] = {0, 0};
    char none[1];
    if (__chronolog_ext_sock_name(fd, 0, none, 0, info) == 0 && info[1] == 1 /* AF_UNIX */) {
      if (flags & MSG_OOB) return fail(EINVAL);
      size_t cap = ((size_t)m->msg_controllen - CMSG_LEN(0)) / sizeof(int);
      if (cap > MAX_RIGHTS) cap = MAX_RIGHTS;
      int32_t fds[MAX_RIGHTS];
      char *all = m->msg_iovlen == 1 ? m->msg_iov->iov_base : malloc(len + 1);
      if (!all && m->msg_iovlen != 1) return fail(ENOBUFS);
      int no_wait = flags & MSG_DONTWAIT;
      uint32_t got[2] = {0, 0};
      int32_t rc;
      do {
        CHRONOLOG_CANCELLATION_POINT();
        rc = __chronolog_ext_sock_recv_fds(fd, all, len, (flags & MSG_PEEK ? PEEK : 0) | (no_wait ? DONT_WAIT : 0), fds, cap, got);
      } while (rc && __chronolog_sock_again(fd, rc, no_wait));
      int error = errno;
      if (rc) {
        if (m->msg_iovlen != 1) free(all);
        errno = error;
        return -1;
      }
      if (m->msg_iovlen != 1) {
        size_t at = 0;
        for (int i = 0; i < m->msg_iovlen && at < got[0]; i++) {
          size_t part = got[0] - at < m->msg_iov[i].iov_len ? got[0] - at : m->msg_iov[i].iov_len;
          memcpy(m->msg_iov[i].iov_base, all + at, part);
          at += part;
        }
        free(all);
      }
      if (m->msg_name) m->msg_namelen = 0;
      if (got[1] > 0) {
        struct cmsghdr *c = CMSG_FIRSTHDR(m);
        c->cmsg_level = SOL_SOCKET;
        c->cmsg_type = SCM_RIGHTS;
        c->cmsg_len = (socklen_t)CMSG_LEN(got[1] * sizeof(int));
        memcpy(CMSG_DATA(c), fds, got[1] * sizeof(int));
        m->msg_controllen = (socklen_t)CMSG_SPACE(got[1] * sizeof(int));
      } else {
        m->msg_controllen = 0;
      }
      m->msg_flags = 0;
      return (ssize_t)got[0];
    }
  }
  char *all = m->msg_iovlen == 1 ? m->msg_iov->iov_base : malloc(len + 1);
  uint32_t whole = 0;
  if (!all && m->msg_iovlen != 1) return fail(ENOBUFS);
  ssize_t got = __chronolog_sock_receive(fd, all, len, flags, m->msg_name, m->msg_name ? &m->msg_namelen : NULL, &whole);
  int error = errno;
  if (m->msg_iovlen != 1) {
    size_t at = 0;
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
