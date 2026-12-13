#include_next <stdlib.h>
#ifndef CHRONOLOG_WRAP_STDLIB_H
#define CHRONOLOG_WRAP_STDLIB_H
#ifdef __cplusplus
extern "C" {
#endif
int mkstemp(char *); char *mkdtemp(char *);
/* wasi-libc defines these, but its header hides them behind an unrelated "no wait" guard. */
void *reallocarray(void *, size_t, size_t);
void qsort_r(void *, size_t, size_t, int (*)(const void *, const void *, void *), void *);
#ifdef __cplusplus
}
#endif
#endif
