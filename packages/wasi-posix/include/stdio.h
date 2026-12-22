/* SPDX-License-Identifier: MIT */
#include_next <stdio.h>
#ifndef CHRONOLOG_POSIX_STDIO_H
#define CHRONOLOG_POSIX_STDIO_H
#ifdef __cplusplus
extern "C" {
#endif
FILE *popen(const char *, const char *);
int pclose(FILE *);
#ifndef L_ctermid
#define L_ctermid 20
#endif
char *ctermid(char *);
FILE *tmpfile(void);
char *tmpnam(char *);
char *tempnam(const char *, const char *);
void flockfile(FILE *);
void funlockfile(FILE *);
int ftrylockfile(FILE *);
/* The directory tmpnam/tempnam use; the runtime's VFS always has /tmp. */
#ifndef P_tmpdir
#define P_tmpdir "/tmp"
#endif
#ifndef L_tmpnam
#define L_tmpnam 20
#endif
#ifndef TMP_MAX
#define TMP_MAX 10000
#endif
#ifdef __cplusplus
}
#endif
#endif
