/* SPDX-License-Identifier: MIT */
#include_next <malloc.h>
#ifndef CHRONOLOG_POSIX_MALLOC_H
#define CHRONOLOG_POSIX_MALLOC_H
#ifdef __cplusplus
extern "C" {
#endif
void *memalign(size_t, size_t);
void *valloc(size_t);
#ifdef __cplusplus
}
#endif
#endif
