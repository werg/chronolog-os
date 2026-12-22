/* SPDX-License-Identifier: MIT */
/* There is no network: opening a socket fails with ENOSYS and every name lookup fails. A program
 * with an optional network feature builds, and reports the failure when that feature is used. */
#include <errno.h>
#include <net/if.h>
#include <netdb.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <syslog.h>

#define W __attribute__((weak))
W int h_errno;

static int none(void) { errno = ENOSYS; return -1; }
W int socket(int d, int t, int p) { (void)d; (void)t; (void)p; return none(); }
W int socketpair(int d, int t, int p, int fd[2]) { (void)d; (void)t; (void)p; (void)fd; return none(); }
/* No descriptor is a socket. */
static int not_socket(void) { errno = ENOTSOCK; return -1; }
W int connect(int fd, const struct sockaddr *a, socklen_t n) { (void)fd; (void)a; (void)n; return not_socket(); }
W int bind(int fd, const struct sockaddr *a, socklen_t n) { (void)fd; (void)a; (void)n; return not_socket(); }
W int listen(int fd, int n) { (void)fd; (void)n; return not_socket(); }
W int getsockname(int fd, struct sockaddr *restrict a, socklen_t *restrict n) { (void)fd; (void)a; (void)n; return not_socket(); }
W int getpeername(int fd, struct sockaddr *restrict a, socklen_t *restrict n) { (void)fd; (void)a; (void)n; return not_socket(); }
W int setsockopt(int fd, int l, int o, const void *v, socklen_t n) { (void)fd; (void)l; (void)o; (void)v; (void)n; return not_socket(); }
W ssize_t sendto(int fd, const void *b, size_t n, int f, const struct sockaddr *a, socklen_t l) {
  (void)fd; (void)b; (void)n; (void)f; (void)a; (void)l; return not_socket();
}
W ssize_t recvfrom(int fd, void *restrict b, size_t n, int f, struct sockaddr *restrict a, socklen_t *restrict l) {
  (void)fd; (void)b; (void)n; (void)f; (void)a; (void)l; return not_socket();
}
W ssize_t sendmsg(int fd, const struct msghdr *m, int f) { (void)fd; (void)m; (void)f; return not_socket(); }
W ssize_t recvmsg(int fd, struct msghdr *m, int f) { (void)fd; (void)m; (void)f; return not_socket(); }

W int getaddrinfo(const char *restrict h, const char *restrict s, const struct addrinfo *restrict i, struct addrinfo **restrict r) {
  (void)h; (void)s; (void)i; (void)r;
  errno = ENOSYS;
  return EAI_SYSTEM;
}
W void freeaddrinfo(struct addrinfo *r) { (void)r; }
W int getnameinfo(const struct sockaddr *restrict a, socklen_t n, char *restrict h, socklen_t hn, char *restrict s, socklen_t sn, int f) {
  (void)a; (void)n; (void)h; (void)hn; (void)s; (void)sn; (void)f;
  errno = ENOSYS;
  return EAI_SYSTEM;
}
W const char *gai_strerror(int e) {
  switch (e) {
  case 0: return "Success";
  case EAI_SYSTEM: return "There is no network";
  case EAI_NONAME: return "Name does not resolve";
  case EAI_AGAIN: return "Try again";
  case EAI_MEMORY: return "Out of memory";
  default: return "Unrecoverable error";
  }
}
static void *no_host(void) { h_errno = NO_RECOVERY; return NULL; }
W struct hostent *gethostbyname(const char *n) { (void)n; return no_host(); }
W struct hostent *gethostbyname2(const char *n, int f) { (void)n; (void)f; return no_host(); }
W struct hostent *gethostbyaddr(const void *a, socklen_t n, int f) { (void)a; (void)n; (void)f; return no_host(); }
W struct hostent *gethostent(void) { return NULL; }
W void sethostent(int stay) { (void)stay; }
W void endhostent(void) {}
W struct servent *getservbyname(const char *n, const char *p) { (void)n; (void)p; return NULL; }
W struct servent *getservbyport(int n, const char *p) { (void)n; (void)p; return NULL; }
W struct servent *getservent(void) { return NULL; }
W void setservent(int stay) { (void)stay; }
W void endservent(void) {}
W struct protoent *getprotobyname(const char *n) { (void)n; return NULL; }
W struct protoent *getprotobynumber(int n) { (void)n; return NULL; }
W const char *hstrerror(int e) { return e == HOST_NOT_FOUND ? "Host not found" : e == TRY_AGAIN ? "Try again" : e ? "There is no network" : "Success"; }
W void herror(const char *s) { fprintf(stderr, "%s%s%s\n", s ? s : "", s && *s ? ": " : "", hstrerror(h_errno)); }
W unsigned if_nametoindex(const char *n) { (void)n; errno = ENODEV; return 0; }
W char *if_indextoname(unsigned i, char *n) { (void)i; (void)n; errno = ENXIO; return NULL; }

/* No system logger: as on a Unix without one, messages go nowhere but stderr with LOG_PERROR. */
static const char *log_ident;
static int log_options, log_mask = 0xff;
W void openlog(const char *ident, int options, int facility) { (void)facility; log_ident = ident; log_options = options; }
W void closelog(void) { log_ident = NULL; log_options = 0; }
W int setlogmask(int mask) { int old = log_mask; if (mask) log_mask = mask; return old; }
W void vsyslog(int priority, const char *fmt, va_list ap) {
  if (!(log_options & LOG_PERROR) || !(log_mask & LOG_MASK(LOG_PRI(priority)))) return;
  if (log_ident) fprintf(stderr, "%s: ", log_ident);
  vfprintf(stderr, fmt, ap);
  putc('\n', stderr);
}
W void syslog(int priority, const char *fmt, ...) { va_list ap; va_start(ap, fmt); vsyslog(priority, fmt, ap); va_end(ap); }
