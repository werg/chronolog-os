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
#include <strings.h>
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

static int hexval(int c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

static int parse_ipv4(const char *s, unsigned char out[4]) {
  for (int i = 0; i < 4; i++) {
    if (*s < '0' || *s > '9') return 0;
    if (*s == '0' && s[1] >= '0' && s[1] <= '9') return 0;
    int v = 0, digits = 0;
    while (*s >= '0' && *s <= '9') {
      if (++digits > 3) return 0;
      v = v * 10 + (*s++ - '0');
    }
    if (v > 255) return 0;
    out[i] = (unsigned char)v;
    if (i < 3) {
      if (*s++ != '.') return 0;
    }
  }
  return *s == '\0';
}

/* Strong overrides of wasi-libc's inet_pton/inet_ntop, which were compiled with wasi-libc's AF_INET=1 / AF_INET6=2. */
int inet_pton(int af, const char *restrict s, void *restrict a0) {
  unsigned char *a = a0;
  if (af == AF_INET) return parse_ipv4(s, a);
  if (af != AF_INET6) { errno = EAFNOSUPPORT; return -1; }
  uint16_t ip[8] = {0};
  int i = 0, brk = -1;
  if (s[0] == ':' && s[1] != ':') return 0;
  for (;;) {
    if (s[0] == ':' && s[1] == ':') {
      if (brk >= 0) return 0;
      brk = i;
      s += 2;
      if (*s == '\0') break;
      if (*s == ':') return 0;
    }
    if (i == 8) return 0;
    /* Trailing dotted-quad IPv4 (takes 2 groups) */
    const char *p = s;
    while (*p && *p != ':' && *p != '.') p++;
    if (*p == '.') {
      if (i > 6 || (i == 0 && brk < 0)) return 0;
      unsigned char v4[4];
      if (!parse_ipv4(s, v4)) return 0;
      ip[i++] = (uint16_t)((v4[0] << 8) | v4[1]);
      ip[i++] = (uint16_t)((v4[2] << 8) | v4[3]);
      break;
    }
    int v = 0, digits = 0, d;
    while ((d = hexval((unsigned char)*s)) >= 0) {
      if (++digits > 4) return 0;
      v = (v << 4) | d;
      s++;
    }
    if (!digits) return 0;
    ip[i++] = (uint16_t)v;
    if (*s == '\0') break;
    if (*s != ':') return 0;
    if (s[1] == ':') continue;
    s++;
    if (*s == '\0') return 0;
  }
  if (brk < 0) {
    if (i != 8) return 0;
  } else {
    if (i >= 8) return 0;
    int tail = i - brk;
    int gap = 8 - i;
    memmove(&ip[brk + gap], &ip[brk], (size_t)tail * sizeof ip[0]);
    memset(&ip[brk], 0, (size_t)gap * sizeof ip[0]);
  }
  for (int k = 0; k < 8; k++) {
    a[2 * k] = (unsigned char)(ip[k] >> 8);
    a[2 * k + 1] = (unsigned char)(ip[k] & 0xff);
  }
  return 1;
}

const char *inet_ntop(int af, const void *restrict a0, char *restrict s, socklen_t l) {
  const unsigned char *a = a0;
  char buf[INET6_ADDRSTRLEN];
  int n;
  if (af == AF_INET) {
    n = snprintf(buf, sizeof buf, "%u.%u.%u.%u", a[0], a[1], a[2], a[3]);
  } else if (af == AF_INET6) {
    uint16_t g[8];
    for (int i = 0; i < 8; i++) g[i] = (uint16_t)((a[2 * i] << 8) | a[2 * i + 1]);
    if (!g[0] && !g[1] && !g[2] && !g[3] && !g[4] && g[5] == 0xffff) {
      n = snprintf(buf, sizeof buf, "::ffff:%u.%u.%u.%u", a[12], a[13], a[14], a[15]);
    } else if (!g[0] && !g[1] && !g[2] && !g[3] && !g[4] && !g[5] && g[6]) {
      n = snprintf(buf, sizeof buf, "::%u.%u.%u.%u", a[12], a[13], a[14], a[15]);
    } else {
      int best_pos = -1, best_len = 1, cur_pos = -1, cur_len = 0;
      for (int i = 0; i < 8; i++) {
        if (g[i] == 0) {
          if (cur_pos < 0) cur_pos = i, cur_len = 1;
          else cur_len++;
          if (cur_len > best_len) best_pos = cur_pos, best_len = cur_len;
        } else {
          cur_pos = -1;
          cur_len = 0;
        }
      }
      n = 0;
      for (int i = 0; i < 8; ) {
        if (i == best_pos) {
          n += snprintf(buf + n, sizeof buf - (size_t)n, "::");
          i += best_len;
          continue;
        }
        if (i > 0 && (best_pos < 0 || i != best_pos + best_len)) buf[n++] = ':';
        n += snprintf(buf + n, sizeof buf - (size_t)n, "%x", g[i]);
        i++;
      }
    }
  } else {
    errno = EAFNOSUPPORT;
    return NULL;
  }
  if ((socklen_t)n >= l) { errno = ENOSPC; return NULL; }
  memcpy(s, buf, (size_t)n + 1);
  return s;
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
  if (!strcasecmp(name, "localhost") || !strcasecmp(name, HOSTNAME) || !strcasecmp(name, "localhost.localdomain")) { at->s_addr = htonl(INADDR_LOOPBACK); return 1; }
  return inet_aton(name, at);
}

struct found { struct addrinfo info; union { struct sockaddr_in v4; struct sockaddr_in6 v6; } at; };

/* What has no number and is not this machine cannot be looked up: EAI_AGAIN, as on Linux without a network. */
W int getaddrinfo(const char *restrict host, const char *restrict service, const struct addrinfo *restrict hints, struct addrinfo **restrict out) {
  static const struct { int type, protocol; } kinds[] = {{SOCK_STREAM, IPPROTO_TCP}, {SOCK_DGRAM, IPPROTO_UDP}};
  int flags = hints ? hints->ai_flags : 0, family = hints ? hints->ai_family : AF_UNSPEC, port = port_of(service, flags & AI_NUMERICSERV);
  int type = hints ? hints->ai_socktype : 0, protocol = hints ? hints->ai_protocol : 0;
  struct in_addr at = {.s_addr = htonl(flags & AI_PASSIVE ? INADDR_ANY : INADDR_LOOPBACK)};
  if (!host && !service) return EAI_NONAME;
  if (family != AF_UNSPEC && family != AF_INET && family != AF_INET6) return EAI_FAMILY;
  if (port < 0) return flags & AI_NUMERICSERV ? EAI_NONAME : EAI_SERVICE;
  /* An IPv6 address by its number says what it is, though no socket here has one */
  struct in6_addr wide;
  int six = host && family != AF_INET && inet_pton(AF_INET6, host, &wide) == 1;
  if (family == AF_INET6 && !six) return EAI_NONAME;
  if (host && !six && !(flags & AI_NUMERICHOST ? inet_aton(host, &at) : host_of(host, &at))) {
    return flags & AI_NUMERICHOST || !*host ? EAI_NONAME : EAI_AGAIN;
  }
  struct addrinfo *first = NULL, **next = &first;
  for (int i = 0; i < 2; i++) {
    if ((type && type != kinds[i].type) || (protocol && protocol != kinds[i].protocol)) continue;
    struct found *f = calloc(1, sizeof *f + (first || !(flags & AI_CANONNAME) ? 0 : strlen(host ? host : "") + 1));
    if (!f) { freeaddrinfo(first); return EAI_MEMORY; }
    if (six) f->at.v6 = (struct sockaddr_in6){.sin6_family = AF_INET6, .sin6_port = htons(port), .sin6_addr = wide};
    else f->at.v4 = (struct sockaddr_in){.sin_family = AF_INET, .sin_port = htons(port), .sin_addr = at};
    f->info = (struct addrinfo){.ai_family = six ? AF_INET6 : AF_INET, .ai_socktype = kinds[i].type, .ai_protocol = kinds[i].protocol,
      .ai_addrlen = six ? sizeof f->at.v6 : sizeof f->at.v4, .ai_addr = (struct sockaddr *)&f->at};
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
