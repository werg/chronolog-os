// What Node's sources expect of the system beyond our C library's headers (libchronolog-posix)
#ifndef CHRONOLOG_NODE_COMPAT_H
#define CHRONOLOG_NODE_COMPAT_H
#include <errno.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>
#ifdef __cplusplus
extern "C" {
#endif
uint32_t unofficial_napi_guest_malloc(uint32_t size);
#ifdef __cplusplus
}
#endif
#endif
