/* SPDX-License-Identifier: MIT */
/* Chronolog POSIX stat records carry a mode alongside the Preview 1 filestat.
 * A descriptor opened for reading still describes the same inode as its path. */
#include "internal.h"
#include <fcntl.h>
#include <limits.h>
#include <unistd.h>
#include <wasi/libc-find-relpath.h>
#include <errno.h>
#include <string.h>
#include <sys/stat.h>
#include <wasi/api.h>

static struct timespec timespec_of(__wasi_timestamp_t ns) {
  return (struct timespec){.tv_sec = (time_t)(ns / 1000000000u), .tv_nsec = (long)(ns % 1000000000u)};
}

struct file_info {
  __wasi_filestat_t stat;
  uint32_t mode;
};
_Static_assert(offsetof(struct file_info, mode) == 64, "Chronolog POSIX stat layout");

int32_t __chronolog_fd_stat(int fd, struct file_info *) CHRONOLOG_EXT(fd_stat);
int32_t __chronolog_path_stat(int fd, int follow, const char *, size_t, struct file_info *) CHRONOLOG_EXT(path_stat);

/* It is here and not in sockets.c, which a program that only asks for a file's kind is to have nothing of. */
int __chronolog_socket_file(int fd, struct chronolog_socket_file *file) {
  return pread(fd, file, sizeof *file, 0) == sizeof *file && !memcmp(file->mark, CHRONOLOG_SOCKET_MARK, sizeof file->mark) && file->length <= sizeof file->name;
}

/* The file of a Unix socket is a socket to stat. Only one of its size is looked into. */
static int is_socket(int dir, const char *path, int follow) {
  int fd, saved = errno;
  if (__wasi_path_open(dir, follow ? __WASI_LOOKUPFLAGS_SYMLINK_FOLLOW : 0, path, 0, __WASI_RIGHTS_FD_READ | __WASI_RIGHTS_FD_SEEK, 0, 0, &fd)) return 0;
  struct chronolog_socket_file file;
  int is = __chronolog_socket_file(fd, &file);
  (void)__wasi_fd_close(fd);
  errno = saved;
  return is;
}

static int unpack(int rc, const struct file_info *info, struct stat *st) {
  if (rc) {
    errno = rc;
    return -1;
  }
  const __wasi_filestat_t fs = info->stat;
  memset(st, 0, sizeof *st);
  st->st_dev = fs.dev;
  st->st_ino = fs.ino;
  st->st_nlink = fs.nlink;
  st->st_uid = __chronolog_uid();
  st->st_gid = CHRONOLOG_GID;
  st->st_size = (off_t)fs.size;
  st->st_atim = timespec_of(fs.atim);
  st->st_mtim = timespec_of(fs.mtim);
  st->st_ctim = timespec_of(fs.ctim);
  switch (fs.filetype) {
  case __WASI_FILETYPE_BLOCK_DEVICE: st->st_mode = S_IFBLK; break;
  case __WASI_FILETYPE_CHARACTER_DEVICE: st->st_mode = S_IFCHR; break;
  case __WASI_FILETYPE_DIRECTORY: st->st_mode = S_IFDIR; break;
  case __WASI_FILETYPE_REGULAR_FILE: st->st_mode = S_IFREG; break;
  case __WASI_FILETYPE_SOCKET_DGRAM:
  case __WASI_FILETYPE_SOCKET_STREAM: st->st_mode = S_IFSOCK; break;
  case __WASI_FILETYPE_SYMBOLIC_LINK: st->st_mode = S_IFLNK; break;
  default: st->st_mode = S_IFIFO; break;
  }
  st->st_mode |= info->mode & 0777;
  /* Two devices with the same number are the same device to cmp, which then takes any output for /dev/null. */
  if (S_ISCHR(st->st_mode)) st->st_rdev = fs.ino;
  return 0;
}

int fstat(int fd, struct stat *st) {
  struct file_info info;
  return unpack(__chronolog_fd_stat(fd, &info), &info, st);
}

int fstatat(int fd, const char *path, struct stat *st, int flags) {
  if (flags & ~AT_SYMLINK_NOFOLLOW) { errno = EINVAL; return -1; }
  if (!*path) { errno = ENOENT; return -1; }
  char buf[PATH_MAX], *relative = buf;
  const char *prefix;
  if (fd == AT_FDCWD || *path == '/') {
    fd = __wasilibc_find_relpath(path, &prefix, &relative, sizeof buf);
    if (fd < 0) return -1;
    path = relative;
  }
  struct file_info info;
  int rc = __chronolog_path_stat(fd, !(flags & AT_SYMLINK_NOFOLLOW), path, strlen(path), &info);
  if (unpack(rc, &info, st)) return -1;
  if (S_ISREG(st->st_mode) && st->st_size == sizeof(struct chronolog_socket_file) && is_socket(fd, path, !(flags & AT_SYMLINK_NOFOLLOW))) {
    st->st_mode ^= S_IFREG ^ S_IFSOCK;
    st->st_size = 0;
  }
  return 0;
}

int stat(const char *path, struct stat *st) { return fstatat(AT_FDCWD, path, st, 0); }
int lstat(const char *path, struct stat *st) { return fstatat(AT_FDCWD, path, st, AT_SYMLINK_NOFOLLOW); }

int faccessat(int fd, const char *path, int mode, int flags) {
  if (mode & ~(R_OK | W_OK | X_OK)) { errno = EINVAL; return -1; }
  struct stat st;
  if (fstatat(fd, path, &st, flags & ~AT_EACCESS)) return -1;
  /* Single guest identity. The mount and the host still authorize actual I/O. */
  if (((mode & W_OK) && !(st.st_mode & 0222)) ||
      ((mode & R_OK) && !(st.st_mode & 0444)) ||
      ((mode & X_OK) && !(st.st_mode & 0111))) {
    errno = EACCES;
    return -1;
  }
  return 0;
}

int access(const char *path, int mode) { return faccessat(AT_FDCWD, path, mode, 0); }
