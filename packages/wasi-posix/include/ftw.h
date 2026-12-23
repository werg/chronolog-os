/* SPDX-License-Identifier: MIT */
#include_next <ftw.h>
#ifndef CHRONOLOG_POSIX_FTW_H
#define CHRONOLOG_POSIX_FTW_H
#ifdef __cplusplus
extern "C" {
#endif
int ftw(const char *, int (*)(const char *, const struct stat *, int), int);
#ifdef __cplusplus
}
#endif
#endif
