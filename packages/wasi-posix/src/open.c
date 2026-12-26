/* SPDX-License-Identifier: MIT */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

#define W __attribute__((weak))

int __chronolog_libc_mkdirat(int, const char *, mode_t) __asm__("mkdirat");
W void __chronolog_made_directory(int fd, const char *path, mode_t mode);

int __chronolog_libc_openat(int, const char *, int, ...) __asm__("openat");
W void __chronolog_created_mode(int fd, mode_t mode);

/* The mask is the process's, and a program that it starts or becomes begins with it: the environment
 * says so where it is not the usual one (spawn.c, and `umask` in the shell). */
static int mask = -1;
int __chronolog_umask(void) {
  if (mask < 0) {
    const char *given = getenv("CHRONOLOG_UMASK");
    mask = given ? (int)strtol(given, NULL, 8) & 0777 : 022;
  }
  return mask;
}
W mode_t umask(mode_t next) {
  int old = __chronolog_umask();
  mask = next & 0777;
  return (mode_t)old;
}

/* open takes the mode of a file it creates, which wasi-libc drops, and O_CLOEXEC. The runtime
 * creates files as 0644, so only another mode needs a call. That call is linked only into a program
 * that uses chmod or fchmod (modes.c), so that others keep running where the runtime has no
 * modes; a program that creates executables without either links it with `-Wl,-u,fchmod`. */
int __chronolog_openat(int fd, const char *path, int flags, ...) {
  mode_t mode = 0644;
  int created = 0, saved = errno;
  if (!*path) { errno = ENOENT; return -1; } /* wasi-libc opens the working directory */
  if (flags & O_CREAT) {
    va_list ap;
    va_start(ap, flags);
    mode = va_arg(ap, unsigned) & 0777 & ~(mode_t)__chronolog_umask();
    va_end(ap);
    struct stat st;
    created = __chronolog_created_mode && mode != 0644 && (flags & O_EXCL || fstatat(fd, path, &st, 0));
    errno = saved;
  }
  int file = __chronolog_libc_openat(fd, path, flags & ~O_CLOEXEC);
  if (file < 0) return -1;
  if (created) __chronolog_created_mode(file, mode);
  if (flags & O_CLOEXEC) fcntl(file, F_SETFD, FD_CLOEXEC);
  return file;
}
int __chronolog_open(const char *path, int flags, ...) {
  va_list ap;
  va_start(ap, flags);
  mode_t mode = flags & O_CREAT ? va_arg(ap, unsigned) : 0;
  va_end(ap);
  return __chronolog_openat(AT_FDCWD, path, flags, mode);
}
int __chronolog_creat(const char *path, mode_t mode) {
  return __chronolog_openat(AT_FDCWD, path, O_CREAT | O_WRONLY | O_TRUNC, mode);
}

/* mkdir takes its mode too, which wasi-libc drops. The runtime makes a directory 0755, so only
 * another mode needs the call that open's needs, linked the same way. */
int mkdirat(int fd, const char *path, mode_t mode) {
  if (!*path) { errno = ENOENT; return -1; }
  if (__chronolog_libc_mkdirat(fd, path, mode)) return -1;
  mode &= 0777 & ~(mode_t)__chronolog_umask();
  if (__chronolog_made_directory && mode != 0755) {
    int saved = errno;
    __chronolog_made_directory(fd, path, mode);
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

/* The working directory is told as the system does, without links and `..`; wasi-libc keeps the words it was given. */
int __chronolog_libc_chdir(const char *) __asm__("chdir");
int __chronolog_chdir(const char *path) {
  char *real = realpath(path, NULL);
  if (!real) return -1;
  int rc = __chronolog_libc_chdir(real), saved = errno;
  free(real);
  errno = saved;
  return rc;
}
