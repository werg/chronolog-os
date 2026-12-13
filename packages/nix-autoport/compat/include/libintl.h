#ifndef CHRONOLOG_COMPAT_LIBINTL_H
#define CHRONOLOG_COMPAT_LIBINTL_H
#define gettext(s) ((char *)(s))
#define dgettext(d, s) ((char *)(s))
#define dcgettext(d, s, c) ((char *)(s))
#define ngettext(s, p, n) ((char *)((n) == 1 ? (s) : (p)))
#define textdomain(d) ((char *)(d))
#define bindtextdomain(d, p) ((char *)(p))
#define bind_textdomain_codeset(d, c) ((char *)(c))
#endif
