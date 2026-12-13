#include_next <fcntl.h>
#ifndef CHRONOLOG_WRAP_FCNTL_H
#define CHRONOLOG_WRAP_FCNTL_H
/* Reserve musl's value so gnulib's fallback does not reuse F_GETFD (1). */
#ifndef F_DUPFD
#define F_DUPFD 0
#endif
#endif
