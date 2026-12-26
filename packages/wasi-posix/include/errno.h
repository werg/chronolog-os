/* SPDX-License-Identifier: MIT */
#include_next <errno.h>
#if defined(__PIC__) && defined(_REENTRANT) && !defined(__ASSEMBLER__)
/* A library that is loaded finds a thread's errno by a call: the linker has no address for a thread's
 * variable in another module. */
#ifndef CHRONOLOG_POSIX_ERRNO_H
#define CHRONOLOG_POSIX_ERRNO_H
#ifdef __cplusplus
extern "C" {
#endif
int *__errno_location(void) __attribute__((__const__));
#ifdef __cplusplus
}
#endif
#endif
#undef errno
#define errno (*__errno_location())
#endif
