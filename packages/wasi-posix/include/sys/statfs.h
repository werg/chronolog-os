/* SPDX-License-Identifier: MIT */
/* Linux's older name for <sys/statvfs.h>. A drive has no size to report, so both fail with ENOSYS. */
#ifndef CHRONOLOG_POSIX_SYS_STATFS_H
#define CHRONOLOG_POSIX_SYS_STATFS_H
#include <sys/statvfs.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef struct { int __val[2]; } fsid_t;
struct statfs {
  unsigned long f_type, f_bsize;
  fsblkcnt_t f_blocks, f_bfree, f_bavail;
  fsfilcnt_t f_files, f_ffree;
  fsid_t f_fsid;
  unsigned long f_namelen, f_frsize, f_flags;
};
int statfs(const char *, struct statfs *);
int fstatfs(int, struct statfs *);
#ifdef __cplusplus
}
#endif
#endif
