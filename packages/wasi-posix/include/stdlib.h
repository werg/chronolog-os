/* SPDX-License-Identifier: MIT */
#include_next <stdlib.h>
#ifndef CHRONOLOG_POSIX_STDLIB_H
#define CHRONOLOG_POSIX_STDLIB_H
#ifdef __cplusplus
extern "C" {
#endif
int system(const char *);
int mkstemp(char *);
int mkostemp(char *, int);
int mkstemps(char *, int);
int mkostemps(char *, int, int);
char *mkdtemp(char *);
char *mktemp(char *);
int posix_openpt(int);
int grantpt(int);
int unlockpt(int);
char *ptsname(int);
int ptsname_r(int, char *, size_t);
int getpt(void);
void *valloc(size_t);
void *memalign(size_t, size_t);
int getloadavg(double *, int);
char *secure_getenv(const char *);
/* wasi-libc defines these and hides their declarations. */
void *reallocarray(void *, size_t, size_t);
void qsort_r(void *, size_t, size_t, int (*)(const void *, const void *, void *), void *);
#ifdef __cplusplus
}
#endif
#endif
