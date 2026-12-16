#include_next <fcntl.h>
#ifndef CHRONOLOG_WRAP_FCNTL_H
#define CHRONOLOG_WRAP_FCNTL_H
/* Reserve musl's value so gnulib's fallback does not reuse F_GETFD (1). */
#ifndef F_DUPFD
#define F_DUPFD 0
#endif
/* Single-process POSIX advisory record lock constants (wasi-libc defines struct flock). */
#ifndef F_GETLK
#define F_GETLK 5
#define F_SETLK 6
#define F_SETLKW 7
#define F_RDLCK 0
#define F_WRLCK 1
#define F_UNLCK 2
#endif
#endif
