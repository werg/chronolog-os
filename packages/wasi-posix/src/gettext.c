/* SPDX-License-Identifier: MIT */
/* The C locale has no message catalogues: every message is its own translation. */
#include <libintl.h>

#define W __attribute__((weak))
W char *gettext(const char *s) { return (char *)s; }
W char *dgettext(const char *domain, const char *s) { (void)domain; return (char *)s; }
W char *dcgettext(const char *domain, const char *s, int category) { (void)domain; (void)category; return (char *)s; }
W char *ngettext(const char *one, const char *many, unsigned long n) { return (char *)(n == 1 ? one : many); }
W char *dngettext(const char *domain, const char *one, const char *many, unsigned long n) { (void)domain; return ngettext(one, many, n); }
W char *dcngettext(const char *domain, const char *one, const char *many, unsigned long n, int category) {
  (void)domain; (void)category;
  return ngettext(one, many, n);
}
W char *textdomain(const char *domain) { return (char *)(domain ? domain : "messages"); }
W char *bindtextdomain(const char *domain, const char *dir) { (void)domain; return (char *)(dir ? dir : "/usr/share/locale"); }
W char *bind_textdomain_codeset(const char *domain, const char *codeset) { (void)domain; return (char *)codeset; }
