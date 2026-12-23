/* SPDX-License-Identifier: MIT */
/* There is no mount table: setmntent fails with ENOENT (mounts.c). */
#ifndef CHRONOLOG_POSIX_MNTENT_H
#define CHRONOLOG_POSIX_MNTENT_H
#include <stdio.h>
#define MOUNTED "/etc/mtab"
#define MNTTYPE_IGNORE "ignore"
struct mntent { char *mnt_fsname, *mnt_dir, *mnt_type, *mnt_opts; int mnt_freq, mnt_passno; };
#ifdef __cplusplus
extern "C" {
#endif
FILE *setmntent(const char *, const char *);
struct mntent *getmntent(FILE *);
int endmntent(FILE *);
char *hasmntopt(const struct mntent *, const char *);
#ifdef __cplusplus
}
#endif
#endif
