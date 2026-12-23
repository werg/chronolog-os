/* SPDX-License-Identifier: MIT */
#include_next <sys/random.h>
#ifndef CHRONOLOG_POSIX_SYS_RANDOM_H
#define CHRONOLOG_POSIX_SYS_RANDOM_H
#include <sys/types.h>
#ifdef __cplusplus
extern "C" {
#endif
#define GRND_NONBLOCK 1
#define GRND_RANDOM 2
#define GRND_INSECURE 4
ssize_t getrandom(void *, size_t, unsigned);
#ifdef __cplusplus
}
#endif
#endif
