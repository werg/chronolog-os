#include_next <stdio.h>
#ifndef CHRONOLOG_WRAP_STDIO_H
#define CHRONOLOG_WRAP_STDIO_H
#include <errno.h>
#ifdef __cplusplus
extern "C" {
#endif
void flockfile(FILE *); void funlockfile(FILE *); FILE *tmpfile(void);
#ifdef __cplusplus
}
#endif
#endif
