/* SPDX-License-Identifier: MIT */
/* chronolog-posix: what the BSDs have here beside the C library's. */
#include_next <sys/param.h>
#ifndef MAXLOGNAME
#define MAXLOGNAME 256
#endif
