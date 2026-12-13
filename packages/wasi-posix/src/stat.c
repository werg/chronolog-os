/* SPDX-License-Identifier: MIT */
/* fstat with pipes: Preview 1 has no FIFO file type, and the runtime reports its pipe ends as
 * "unknown". Programs test S_ISFIFO / S_ISREG before reading (gawk refuses a descriptor of no
 * type), so an unknown descriptor is reported as the FIFO it is. Otherwise as wasi-libc. */
#include <errno.h>
#include <string.h>
#include <sys/stat.h>
#include <wasi/api.h>

static struct timespec timespec_of(__wasi_timestamp_t ns) {
  return (struct timespec){.tv_sec = (time_t)(ns / 1000000000u), .tv_nsec = (long)(ns % 1000000000u)};
}

int fstat(int fd, struct stat *st) {
  __wasi_filestat_t fs;
  int rc = __wasi_fd_filestat_get(fd, &fs);
  if (rc) {
    errno = rc;
    return -1;
  }
  memset(st, 0, sizeof *st);
  st->st_dev = fs.dev;
  st->st_ino = fs.ino;
  st->st_nlink = fs.nlink;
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
  return 0;
}
