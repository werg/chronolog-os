/* SPDX-License-Identifier: MIT */
/* sendmsg and recvmsg, with the descriptors that go over a Unix socket (SCM_RIGHTS). They have a file of
 * their own, so that a program without them imports neither wasi_ext.sock_send_fds nor sock_recv_fds. */
#include <errno.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#include <wasi/api.h>
#include "internal.h"

enum { PEEK = 1, DONT_WAIT = 2, MAX_RIGHTS = 253, NAME = CHRONOLOG_SOCKET_NAME };
/* Beside how many descriptors came: others found no room */
#define LOST (1u << 31)

static ssize_t fail(int error) { errno = error; return -1; }

/* The message's bytes in one piece: its only buffer, or `*made`, which the caller frees. NULL: there is no memory. */
static char *whole(const struct msghdr *m, size_t *len, char **made) {
  *len = 0;
  *made = NULL;
  for (int i = 0; i < m->msg_iovlen; i++) *len += m->msg_iov[i].iov_len;
  return m->msg_iovlen == 1 ? m->msg_iov->iov_base : (*made = malloc(*len + 1));
}

ssize_t sendmsg(int fd, const struct msghdr *m, int flags) {
  int32_t fds[MAX_RIGHTS];
  size_t nfds = 0, len, at = 0;
  if (m->msg_control && m->msg_controllen) {
    for (struct cmsghdr *c = CMSG_FIRSTHDR(m); c; c = CMSG_NXTHDR((struct msghdr *)m, c)) {
      if (c->cmsg_level != SOL_SOCKET || c->cmsg_type != SCM_RIGHTS) return fail(EOPNOTSUPP);
      size_t bytes = c->cmsg_len < CMSG_LEN(0) ? 1 : (size_t)c->cmsg_len - CMSG_LEN(0), count = bytes / sizeof(int);
      if (bytes % sizeof(int) || nfds + count > MAX_RIGHTS) return fail(EINVAL);
      memcpy(fds + nfds, CMSG_DATA(c), bytes);
      nfds += count;
    }
  }
  char *made, *data = whole(m, &len, &made);
  if (!data && len) return fail(ENOBUFS);
  if (made) for (int i = 0; i < m->msg_iovlen; at += m->msg_iov[i++].iov_len) memcpy(made + at, m->msg_iov[i].iov_base, m->msg_iov[i].iov_len);
  ssize_t sent = -1;
  if (!nfds) sent = sendto(fd, data, len, flags, m->msg_name, m->msg_name ? m->msg_namelen : 0);
  else if (flags & MSG_OOB) errno = EOPNOTSUPP;
  else {
    char name[NAME];
    int n = __chronolog_sock_named(fd, m->msg_name, m->msg_name ? m->msg_namelen : 0, name);
    struct chronolog_sock_wait wait = __chronolog_sock_wait(fd, 1, flags);
    uint32_t went = 0;
    int32_t rc = 0;
    if (n >= 0) {
      do {
        CHRONOLOG_CANCELLATION_POINT();
        rc = __chronolog_ext_sock_send_fds(fd, data, len, wait.no_wait || wait.timed ? DONT_WAIT : 0, name, n, fds, nfds, &went);
      } while (rc && __chronolog_sock_again(&wait, rc));
      if (rc == EPIPE && !(flags & MSG_NOSIGNAL)) { raise(SIGPIPE); errno = EPIPE; }
      if (!rc) sent = went;
      /* The descriptors went with the first part */
      if (!rc && wait.timed && went < len) {
        ssize_t more = sendto(fd, data + went, len - went, flags, NULL, 0);
        if (more > 0) sent += more;
      }
    }
  }
  int error = errno;
  free(made);
  errno = error;
  return sent;
}

ssize_t recvmsg(int fd, struct msghdr *m, int flags) {
  int32_t fds[MAX_RIGHTS];
  char name[NAME], *made, *data;
  uint32_t got[4] = {0};
  size_t len, done = 0, at = 0, nfds = 0;
  __wasi_fdstat_t st;
  int rc = __wasi_fd_fdstat_get(fd, &st);
  if (rc) return fail(rc);
  if (flags & MSG_OOB) return fail(EINVAL);
  if (!(data = whole(m, &len, &made)) && len) return fail(ENOBUFS);
  struct chronolog_sock_wait wait = __chronolog_sock_wait(fd, 0, flags);
  for (;;) {
    do {
      CHRONOLOG_CANCELLATION_POINT();
      rc = __chronolog_ext_sock_recv_fds(fd, data + done, len - done, (flags & MSG_PEEK ? PEEK : 0) | (wait.no_wait || wait.timed ? DONT_WAIT : 0) | (flags & MSG_CMSG_CLOEXEC ? CHRONOLOG_CLOEXEC : 0), name, sizeof name, fds, MAX_RIGHTS, got);
    } while (rc && __chronolog_sock_again(&wait, rc));
    if (rc) break;
    done += got[0];
    nfds = got[3] & ~LOST;
    /* As on Linux, even MSG_WAITALL ends with the message whose descriptors came */
    if (st.fs_filetype != __WASI_FILETYPE_SOCKET_STREAM || !(flags & MSG_WAITALL) || flags & MSG_PEEK || nfds || done == len || !got[0]) break;
  }
  int error = errno;
  if (made) for (int i = 0; i < m->msg_iovlen && at < done; i++) {
    size_t part = done - at < m->msg_iov[i].iov_len ? done - at : m->msg_iov[i].iov_len;
    memcpy(m->msg_iov[i].iov_base, made + at, part);
    at += part;
  }
  free(made);
  if (rc && !done) return fail(error);

  m->msg_flags = 0;
  if (st.fs_filetype == __WASI_FILETYPE_SOCKET_STREAM) m->msg_namelen = 0;
  else {
    if (got[2] > got[0]) m->msg_flags |= MSG_TRUNC;
    if (m->msg_name) __chronolog_sock_from(fd, name, got[1], m->msg_name, &m->msg_namelen);
  }
  /* All in `fds` have a number here. Those that the program has no room for are closed */
  size_t room = m->msg_control && m->msg_controllen >= CMSG_LEN(0) ? (m->msg_controllen - CMSG_LEN(0)) / sizeof(int) : 0, keep = nfds < room ? nfds : room;
  if (keep < nfds || got[3] & LOST) m->msg_flags |= MSG_CTRUNC;
  for (size_t i = keep; i < nfds; i++) close(fds[i]);
  for (size_t i = 0; i < keep; i++) __chronolog_sock_came(fds[i]);
  if (keep) {
    struct cmsghdr *c = CMSG_FIRSTHDR(m);
    *c = (struct cmsghdr){.cmsg_len = CMSG_LEN(keep * sizeof(int)), .cmsg_level = SOL_SOCKET, .cmsg_type = SCM_RIGHTS};
    memcpy(CMSG_DATA(c), fds, keep * sizeof(int));
    if (CMSG_SPACE(keep * sizeof(int)) < m->msg_controllen) m->msg_controllen = CMSG_SPACE(keep * sizeof(int));
  } else m->msg_controllen = 0;
  return done;
}
