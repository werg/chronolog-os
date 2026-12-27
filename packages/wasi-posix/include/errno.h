/* SPDX-License-Identifier: MIT */
#include_next <errno.h>
/* Errors of Linux that Preview 1 has no number for and that nothing here gives: programs name them in what they
 * print or compare. Linux's numbers, all above Preview 1's. */
#ifndef EHOSTDOWN
#define EUSERS 87
#define ESOCKTNOSUPPORT 94
#define EPFNOSUPPORT 96
#define ESHUTDOWN 108
#define ETOOMANYREFS 109
#define EHOSTDOWN 112
#define EREMOTEIO 121
#define ENOMEDIUM 123
#define EMEDIUMTYPE 124
#define EHWPOISON 133
#endif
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
