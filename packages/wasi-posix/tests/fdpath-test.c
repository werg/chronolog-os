/* SPDX-License-Identifier: MIT */
/* /proc/self/fd/<n>: the path of what a descriptor has open, or ENOENT. Works in /tmp/fdpath, which it makes. */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

int __chronolog_fd_path(int fd, char *buf, size_t size);

static int failed, passed;

/* What readlink says of a descriptor, against a path, or against NULL for ENOENT */
static void check(const char *name, const char *form, int fd, const char *want) {
  char link[64], got[PATH_MAX];
  snprintf(link, sizeof link, form, fd);
  errno = 0;
  ssize_t n = readlink(link, got, sizeof got - 1);
  if (n >= 0) got[n] = 0;
  else snprintf(got, sizeof got, "errno %s", errno == ENOENT ? "ENOENT" : strerror(errno));
  const char *expected = want ? want : "errno ENOENT";
  if (!strcmp(got, expected)) { passed++; printf("ok %s\n", name); }
  else { failed++; printf("not ok %s: %s, not %s\n", name, got, expected); }
}
#define PROC "/proc/self/fd/%d"

static int make(const char *path) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) perror(path);
  return fd;
}

int main(int argc, char **argv) {
  mkdir("/tmp/fdpath", 0755);
  mkdir("/tmp/fdpath/dir", 0755);

  int file = make("/tmp/fdpath/dir/file");
  check("a file made to write, absolute", PROC, file, "/tmp/fdpath/dir/file");
  int dir = open("/tmp/fdpath/dir", O_RDONLY | O_DIRECTORY);
  check("a directory, absolute", PROC, dir, "/tmp/fdpath/dir");
  check("/dev/fd", "/dev/fd/%d", dir, "/tmp/fdpath/dir");

  chdir("/tmp/fdpath");
  int relative = open("dir/../dir/file", O_RDONLY);
  check("a file, relative, with ..", PROC, relative, "/tmp/fdpath/dir/file");
  int here = open(".", O_RDONLY | O_DIRECTORY);
  check("the working directory", PROC, here, "/tmp/fdpath");
  chdir("/");
  check("after a chdir", PROC, relative, "/tmp/fdpath/dir/file");
  int below = openat(dir, "file", O_RDONLY);
  check("opened from a directory descriptor", PROC, below, "/tmp/fdpath/dir/file");
  symlink("/tmp/fdpath/dir/file", "/tmp/fdpath/link");
  int linked = open("/tmp/fdpath/link", O_RDONLY);
  check("through a symbolic link", PROC, linked, "/tmp/fdpath/dir/file");

  int again = dup(relative);
  close(relative);
  check("a duplicate, the first closed", PROC, again, "/tmp/fdpath/dir/file");

  fflush(stdout); // or the child prints the lines above again
  pid_t child = fork();
  if (!child) {
    int before = failed;
    check("inherited by fork", PROC, again, "/tmp/fdpath/dir/file");
    fflush(stdout);
    _exit(failed > before);
  }
  int status = 0;
  waitpid(child, &status, 0);
  if (WIFEXITED(status) && !WEXITSTATUS(status)) passed++;
  else failed++;

  check("a closed descriptor", PROC, relative, NULL);
  check("no descriptor at all", PROC, 1000, NULL);
  int ends[2];
  pipe(ends);
  check("a pipe", PROC, ends[0], NULL);

  char small[PATH_MAX];
  errno = 0;
  if (__chronolog_fd_path(dir, small, 4) == -1 && errno == ENAMETOOLONG) { passed++; puts("ok a buffer too small"); }
  else { failed++; puts("not ok a buffer too small"); }

  int gone = make("/tmp/fdpath/gone");
  unlink("/tmp/fdpath/gone");
  check("a removed file", PROC, gone, NULL);
  int old = make("/tmp/fdpath/replaced");
  unlink("/tmp/fdpath/replaced");
  make("/tmp/fdpath/replaced.new");
  rename("/tmp/fdpath/replaced.new", "/tmp/fdpath/replaced");
  check("a removed file, another at its name", PROC, old, NULL);
  int renamed = make("/tmp/fdpath/before");
  rename("/tmp/fdpath/before", "/tmp/fdpath/after");
  check("a renamed file", PROC, renamed, NULL);

  printf("%d passed, %d failed\n", passed, failed);
  return failed != 0;
}
