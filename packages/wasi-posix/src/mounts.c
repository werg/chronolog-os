/* SPDX-License-Identifier: MIT */
/* No mount table to read: setmntent fails with ENOENT, as for a system without /etc/mtab. */
#include <errno.h>
#include <mntent.h>
#include <string.h>

#define W __attribute__((weak))
W FILE *setmntent(const char *file, const char *mode) { (void)file; (void)mode; errno = ENOENT; return NULL; }
W struct mntent *getmntent(FILE *f) { (void)f; return NULL; }
W int endmntent(FILE *f) { (void)f; return 1; }
W char *hasmntopt(const struct mntent *m, const char *option) { return strstr(m->mnt_opts, option); }
