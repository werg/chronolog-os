/* SPDX-License-Identifier: MIT */
/* The one account a program runs as (users.c). */
#ifndef CHRONOLOG_POSIX_PWD_H
#define CHRONOLOG_POSIX_PWD_H
#include <stdio.h>
#include <sys/types.h>
#ifdef __cplusplus
extern "C" {
#endif
struct passwd { char *pw_name, *pw_passwd; uid_t pw_uid; gid_t pw_gid; char *pw_gecos, *pw_dir, *pw_shell; };
struct passwd *getpwuid(uid_t);
struct passwd *getpwnam(const char *);
int getpwuid_r(uid_t, struct passwd *, char *, size_t, struct passwd **);
int getpwnam_r(const char *, struct passwd *, char *, size_t, struct passwd **);
struct passwd *getpwent(void);
void setpwent(void);
void endpwent(void);
int putpwent(const struct passwd *, FILE *);
#ifdef __cplusplus
}
#endif
#endif
