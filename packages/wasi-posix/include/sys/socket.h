/* SPDX-License-Identifier: MIT */
/* Sockets: the calls wasi-libc leaves out (sockets.c). */
#include_next <sys/socket.h>
#ifndef CHRONOLOG_POSIX_SYS_SOCKET_H
#define CHRONOLOG_POSIX_SYS_SOCKET_H
#include <sys/types.h>
#include <sys/uio.h>
/* wasi-libc has its file types here. Programs have come to rely on Linux's numbers: Python asks for `type & SOCK_STREAM`. */
#undef SOCK_STREAM
#undef SOCK_DGRAM
#define SOCK_STREAM 1
#define SOCK_DGRAM 2
#define SOCK_RAW 3
#define SOCK_RDM 4
#define SOCK_SEQPACKET 5
#ifndef PF_UNIX
#define PF_UNIX AF_UNIX
#endif
#ifndef PF_LOCAL
#define PF_LOCAL PF_UNIX
#define AF_LOCAL AF_UNIX
#endif
#ifndef SOL_IP
#define SOL_IP 0
#define SOL_IPV6 41
#endif
#ifndef SOMAXCONN
#define SOMAXCONN 4096
#endif
#ifndef MSG_CTRUNC
#define MSG_CTRUNC 0x0008
#endif
#ifndef MSG_CMSG_CLOEXEC
#define MSG_CMSG_CLOEXEC 0x04000000
#endif
#ifndef MSG_OOB
#define MSG_OOB 0x10000000
#endif
#ifndef MSG_DONTWAIT
#define MSG_DONTWAIT 0x20000000
#endif
#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0x40000000
#endif
#ifndef SO_REUSEADDR
#define SO_DEBUG 1
#define SO_REUSEADDR 2
#define SO_ERROR 4
#define SO_DONTROUTE 5
#define SO_BROADCAST 6
#define SO_SNDBUF 7
#define SO_RCVBUF 8
#define SO_KEEPALIVE 9
#define SO_OOBINLINE 10
#define SO_LINGER 13
#define SO_REUSEPORT 15
#define SO_ACCEPTCONN 30
#define SO_PROTOCOL 38
#define SO_DOMAIN 39
#define SO_RCVTIMEO 66
#define SO_SNDTIMEO 67
#endif
#ifndef SO_REUSEPORT
#define SO_REUSEPORT 15
#endif
/* Data beside a message, as wasi-libc's own source has it and leaves out. None is carried (CONTRACT.md):
 * sending some says EOPNOTSUPP, and none arrives. */
#ifndef CMSG_FIRSTHDR
struct cmsghdr { socklen_t cmsg_len; int cmsg_level, cmsg_type; };
#define CMSG_ALIGN(len) (((len) + sizeof(size_t) - 1) & (size_t)~(sizeof(size_t) - 1))
#define CMSG_SPACE(len) (CMSG_ALIGN(len) + CMSG_ALIGN(sizeof(struct cmsghdr)))
#define CMSG_LEN(len) (CMSG_ALIGN(sizeof(struct cmsghdr)) + (len))
#define CMSG_DATA(cmsg) ((unsigned char *)((struct cmsghdr *)(cmsg) + 1))
#define CMSG_FIRSTHDR(m) ((size_t)(m)->msg_controllen >= sizeof(struct cmsghdr) ? (struct cmsghdr *)(m)->msg_control : (struct cmsghdr *)0)
#define CMSG_NXTHDR(m, cmsg) ((cmsg)->cmsg_len < sizeof(struct cmsghdr) || \
  (long)(CMSG_ALIGN((cmsg)->cmsg_len) + sizeof(struct cmsghdr)) > (unsigned char *)(m)->msg_control + (m)->msg_controllen - (unsigned char *)(cmsg) \
  ? (struct cmsghdr *)0 : (struct cmsghdr *)((unsigned char *)(cmsg) + CMSG_ALIGN((cmsg)->cmsg_len)))
#define SCM_RIGHTS 1
#define SCM_CREDENTIALS 2
#endif
#ifdef __cplusplus
extern "C" {
#endif
int socket(int, int, int);
int socketpair(int, int, int, int [2]);
int connect(int, const struct sockaddr *, socklen_t);
int bind(int, const struct sockaddr *, socklen_t);
int listen(int, int);
int getsockname(int, struct sockaddr *__restrict, socklen_t *__restrict);
int getpeername(int, struct sockaddr *__restrict, socklen_t *__restrict);
int setsockopt(int, int, int, const void *, socklen_t);
ssize_t sendto(int, const void *, size_t, int, const struct sockaddr *, socklen_t);
ssize_t recvfrom(int, void *__restrict, size_t, int, struct sockaddr *__restrict, socklen_t *__restrict);
ssize_t sendmsg(int, const struct msghdr *, int);
ssize_t recvmsg(int, struct msghdr *, int);
int accept4(int, struct sockaddr *__restrict, socklen_t *__restrict, int);
#ifdef __cplusplus
}
#endif
#endif
