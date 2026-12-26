/* SPDX-License-Identifier: MIT */
/* There is no network: only this machine has a name, and what has none is a number. A program with an
 * optional network feature builds, and reports the failure when that feature is used. */
#include <arpa/inet.h>
#include <errno.h>
#include <net/if.h>
#include <netdb.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/utsname.h>
#include <syslog.h>
#include <unistd.h>

#define W __attribute__((weak))
W int h_errno;

/* The services that programs ask for by name. */
static const struct { const char *name; int port; } services[] = {
  {"echo", 7}, {"discard", 9}, {"ftp", 21}, {"ssh", 22}, {"telnet", 23}, {"smtp", 25}, {"domain", 53}, {"http", 80}, {"pop3", 110},
  {"ntp", 123}, {"imap", 143}, {"https", 443}, {"git", 9418}, {"http-alt", 8080}};
enum { SERVICES = sizeof services / sizeof *services };

/* As the shell's `hostname` and `uname -n` say; wasi-libc has "(none)", which nobody can look up. */
static const char HOSTNAME[] = "chronolog-wasm";
int uname(struct utsname *is) {
  *is = (struct utsname){.sysname = "wasi", .release = "0.0.0", .version = "0.0.0", .machine = "wasm32"};
  memcpy(is->nodename, HOSTNAME, sizeof HOSTNAME);
  return 0;
}
int gethostname(char *name, size_t n) {
  if (n < sizeof HOSTNAME) { errno = ENAMETOOLONG; return -1; }
  memcpy(name, HOSTNAME, sizeof HOSTNAME);
  return 0;
}

static int port_of(const char *service, int numeric) {
  char *end;
  if (!service) return 0;
  long port = strtol(service, &end, 10);
  if (end != service && !*end) return port >= 0 && port <= 65535 ? port : -1;
  if (!numeric) for (size_t i = 0; i < SERVICES; i++) if (!strcmp(services[i].name, service)) return services[i].port;
  return -1;
}

/* This machine by its names, or any address by its number. */
static int host_of(const char *name, struct in_addr *at) {
  if (!strcmp(name, "localhost") || !strcmp(name, HOSTNAME) || !strcmp(name, "localhost.localdomain")) { at->s_addr = htonl(INADDR_LOOPBACK); return 1; }
  return inet_aton(name, at);
}

struct found { struct addrinfo info; struct sockaddr_in at; };

/* What has no number and is not this machine cannot be looked up: EAI_AGAIN, as on Linux without a network. */
W int getaddrinfo(const char *restrict host, const char *restrict service, const struct addrinfo *restrict hints, struct addrinfo **restrict out) {
  static const struct { int type, protocol; } kinds[] = {{SOCK_STREAM, IPPROTO_TCP}, {SOCK_DGRAM, IPPROTO_UDP}};
  int flags = hints ? hints->ai_flags : 0, family = hints ? hints->ai_family : AF_UNSPEC, port = port_of(service, flags & AI_NUMERICSERV);
  int type = hints ? hints->ai_socktype : 0, protocol = hints ? hints->ai_protocol : 0;
  struct in_addr at = {.s_addr = htonl(flags & AI_PASSIVE ? INADDR_ANY : INADDR_LOOPBACK)};
  if (!host && !service) return EAI_NONAME;
  if (family == AF_INET6) return EAI_NONAME;
  if (family != AF_UNSPEC && family != AF_INET) return EAI_FAMILY;
  if (port < 0) return flags & AI_NUMERICSERV ? EAI_NONAME : EAI_SERVICE;
  if (host && !host_of(host, &at)) {
    return flags & AI_NUMERICHOST || !*host ? EAI_NONAME : EAI_AGAIN;
  }
  struct addrinfo *first = NULL, **next = &first;
  for (int i = 0; i < 2; i++) {
    if ((type && type != kinds[i].type) || (protocol && protocol != kinds[i].protocol)) continue;
    struct found *f = calloc(1, sizeof *f + (first || !(flags & AI_CANONNAME) ? 0 : strlen(host ? host : "") + 1));
    if (!f) { freeaddrinfo(first); return EAI_MEMORY; }
    f->at = (struct sockaddr_in){.sin_family = AF_INET, .sin_port = htons(port), .sin_addr = at};
    f->info = (struct addrinfo){.ai_family = AF_INET, .ai_socktype = kinds[i].type, .ai_protocol = kinds[i].protocol,
      .ai_addrlen = sizeof f->at, .ai_addr = (struct sockaddr *)&f->at};
    if (!first && flags & AI_CANONNAME) f->info.ai_canonname = strcpy((char *)(f + 1), host ? host : "");
    *next = &f->info;
    next = &f->info.ai_next;
  }
  if (!first) return EAI_SOCKTYPE;
  *out = first;
  return 0;
}
W void freeaddrinfo(struct addrinfo *r) {
  for (struct addrinfo *next; r; r = next) { next = r->ai_next; free(r); }
}
W int getnameinfo(const struct sockaddr *restrict a, socklen_t n, char *restrict h, socklen_t hn, char *restrict s, socklen_t sn, int f) {
  const struct sockaddr_in *in = (const void *)a;
  char text[INET_ADDRSTRLEN];
  if (n < sizeof *in || a->sa_family != AF_INET) return EAI_FAMILY;
  if (h && hn) {
    const char *name = in->sin_addr.s_addr == htonl(INADDR_LOOPBACK) && !(f & NI_NUMERICHOST) ? "localhost" :
      f & NI_NAMEREQD ? NULL : inet_ntop(AF_INET, &in->sin_addr, text, sizeof text);
    if (!name) return EAI_NONAME;
    if (strlcpy(h, name, hn) >= hn) return EAI_OVERFLOW;
  }
  if (s && sn) {
    int port = ntohs(in->sin_port);
    const char *name = NULL;
    if (!(f & NI_NUMERICSERV)) for (size_t i = 0; i < SERVICES; i++) if (services[i].port == port) name = services[i].name;
    if ((size_t)(name ? snprintf(s, sn, "%s", name) : snprintf(s, sn, "%d", port)) >= sn) return EAI_OVERFLOW;
  }
  return 0;
}
W const char *gai_strerror(int e) {
  switch (e) {
  case 0: return "Success";
  case EAI_SYSTEM: return "System error";
  case EAI_NONAME: return "Name does not resolve";
  case EAI_SERVICE: return "Unrecognized service";
  case EAI_FAMILY: return "Unrecognized address family or invalid length";
  case EAI_SOCKTYPE: return "Unrecognized socket type";
  case EAI_AGAIN: return "There is no network to look the name up";
  case EAI_MEMORY: return "Out of memory";
  case EAI_OVERFLOW: return "Overflow";
  default: return "Unrecoverable error";
  }
}
static void *no_host(int error) { h_errno = error; return NULL; }
W struct hostent *gethostbyname(const char *n) {
  static struct in_addr at;
  static char *list[2] = {(char *)&at}, *none[1], name[NI_MAXHOST];
  static struct hostent found = {.h_name = name, .h_aliases = none, .h_addrtype = AF_INET, .h_length = sizeof at, .h_addr_list = list};
  if (!host_of(n, &at)) return no_host(NO_RECOVERY);
  strlcpy(name, n, sizeof name);
  return &found;
}
W struct hostent *gethostbyname2(const char *n, int f) { return f == AF_INET ? gethostbyname(n) : no_host(NO_DATA); }
W struct hostent *gethostbyaddr(const void *a, socklen_t n, int f) {
  return f == AF_INET && n == 4 && *(const uint32_t *)a == htonl(INADDR_LOOPBACK) ? gethostbyname("localhost") : no_host(NO_RECOVERY);
}
W struct hostent *gethostent(void) { return NULL; }
W void sethostent(int stay) { (void)stay; }
W void endhostent(void) {}
static struct servent *service(int i, const char *protocol) {
  static struct servent found;
  static char *none[1];
  found = (struct servent){.s_name = (char *)services[i].name, .s_aliases = none, .s_port = htons(services[i].port), .s_proto = protocol ? (char *)protocol : "tcp"};
  return &found;
}
W struct servent *getservbyname(const char *n, const char *p) {
  for (size_t i = 0; i < SERVICES; i++) if (!strcmp(services[i].name, n)) return service(i, p);
  return NULL;
}
W struct servent *getservbyport(int port, const char *p) {
  for (size_t i = 0; i < SERVICES; i++) if (services[i].port == ntohs(port)) return service(i, p);
  return NULL;
}
W struct servent *getservent(void) { return NULL; }
W void setservent(int stay) { (void)stay; }
W void endservent(void) {}
static struct protoent protocols[] = {{"ip", NULL, 0}, {"icmp", NULL, 1}, {"tcp", NULL, 6}, {"udp", NULL, 17}};
static struct protoent *protocol(struct protoent *p) { static char *none[1]; p->p_aliases = none; return p; }
W struct protoent *getprotobyname(const char *n) {
  for (int i = 0; i < 4; i++) if (!strcmp(protocols[i].p_name, n)) return protocol(&protocols[i]);
  return NULL;
}
W struct protoent *getprotobynumber(int n) {
  for (int i = 0; i < 4; i++) if (protocols[i].p_proto == n) return protocol(&protocols[i]);
  return NULL;
}
W const char *hstrerror(int e) { return e == HOST_NOT_FOUND ? "Host not found" : e == TRY_AGAIN ? "There is no network to look the name up" : e ? "No address for the name" : "Success"; }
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
