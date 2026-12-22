/* SPDX-License-Identifier: MIT */
#include <err.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define W __attribute__((weak))
extern char *__progname;

W void vwarnx(const char *fmt, va_list ap) {
  fprintf(stderr, "%s: ", __progname ? __progname : "?");
  if (fmt) vfprintf(stderr, fmt, ap);
  putc('\n', stderr);
}
W void vwarn(const char *fmt, va_list ap) {
  int error = errno;
  fprintf(stderr, "%s: ", __progname ? __progname : "?");
  if (fmt) { vfprintf(stderr, fmt, ap); fputs(": ", stderr); }
  fprintf(stderr, "%s\n", strerror(error));
}
W _Noreturn void verr(int status, const char *fmt, va_list ap) { vwarn(fmt, ap); exit(status); }
W _Noreturn void verrx(int status, const char *fmt, va_list ap) { vwarnx(fmt, ap); exit(status); }
W void warn(const char *fmt, ...) { va_list ap; va_start(ap, fmt); vwarn(fmt, ap); va_end(ap); }
W void warnx(const char *fmt, ...) { va_list ap; va_start(ap, fmt); vwarnx(fmt, ap); va_end(ap); }
W _Noreturn void err(int status, const char *fmt, ...) { va_list ap; va_start(ap, fmt); verr(status, fmt, ap); }
W _Noreturn void errx(int status, const char *fmt, ...) { va_list ap; va_start(ap, fmt); verrx(status, fmt, ap); }
