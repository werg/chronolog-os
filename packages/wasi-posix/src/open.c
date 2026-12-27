/* SPDX-License-Identifier: MIT */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <sys/stat.h>
#include <unistd.h>
#include "internal.h"

#define W __attribute__((weak))

int __chronolog_libc_mkdirat(int, const char *, mode_t) __asm__("mkdirat");
W void __chronolog_made_directory(int fd, const char *path, mode_t mode);

int __chronolog_libc_openat(int, const char *, int, ...) __asm__("openat");
W void __chronolog_created_mode(int fd, mode_t mode);

W mode_t umask(mode_t next) { return (mode_t)__chronolog_umask(next & 0777); }

/* open takes the mode of a file it creates, which wasi-libc drops. The runtime makes files with what the umask
 * leaves of 0666, so only another mode needs a call. That call is linked only into a program
 * that uses chmod or fchmod (modes.c), so that others keep running where the runtime has no
 * modes; a program that creates executables without either links it with `-Wl,-u,fchmod`. */
int __cposix_openat(int fd, const char *path, int flags, ...) {
  mode_t mode = 0666;
  int created = 0, saved = errno;
  if (!*path) { errno = ENOENT; return -1; } /* wasi-libc opens the working directory */
  if (flags & O_CREAT) {
    va_list ap;
    va_start(ap, flags);
    mode = va_arg(ap, unsigned) & 0777;
    va_end(ap);
    struct stat st;
    created = __chronolog_created_mode && mode != 0666 && (flags & O_EXCL || fstatat(fd, path, &st, 0));
    errno = saved;
  }
  int file = __chronolog_libc_openat(fd, path, flags);
  if (file >= 0 && created) __chronolog_created_mode(file, mode & ~(mode_t)__chronolog_umask(-1));
  return file;
}
int __cposix_open(const char *path, int flags, ...) {
  va_list ap;
  va_start(ap, flags);
  mode_t mode = flags & O_CREAT ? va_arg(ap, unsigned) : 0;
  va_end(ap);
  return __cposix_openat(AT_FDCWD, path, flags, mode);
}
int __cposix_creat(const char *path, mode_t mode) {
  return __cposix_openat(AT_FDCWD, path, O_CREAT | O_WRONLY | O_TRUNC, mode);
}

/* mkdir takes its mode too, which wasi-libc drops. The runtime makes a directory with what the umask leaves of 0777,
 * so only another mode needs the call that open's needs, linked the same way. */
int mkdirat(int fd, const char *path, mode_t mode) {
  if (!*path) { errno = ENOENT; return -1; }
  if (__chronolog_libc_mkdirat(fd, path, mode)) return -1;
  mode &= 0777;
  if (__chronolog_made_directory && mode != 0777) {
    int saved = errno;
    __chronolog_made_directory(fd, path, mode & ~(mode_t)__chronolog_umask(-1));
    errno = saved;
  }
  return 0;
}
int mkdir(const char *path, mode_t mode) { return mkdirat(AT_FDCWD, path, mode); }

DIR *__chronolog_libc_opendir(const char *) __asm__("opendir");
DIR *opendir(const char *path) {
  if (!*path) { errno = ENOENT; return NULL; }
  return __chronolog_libc_opendir(path);
}
