/* SPDX-License-Identifier: MIT */
/* chronolog-posix: F_DUPFD and close-on-exec bits honored by posix_spawn. */
#include_next <fcntl.h>
#ifndef CHRONOLOG_POSIX_FCNTL_H
#define CHRONOLOG_POSIX_FCNTL_H
#ifndef F_DUPFD
#define F_DUPFD 0
#endif
#ifndef F_DUPFD_CLOEXEC
#define F_DUPFD_CLOEXEC 1030
#endif
#endif
