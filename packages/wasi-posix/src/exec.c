/* SPDX-License-Identifier: MIT */
/* exec as spawn + exit: the new program runs as a child with this process's descriptors and
 * environment, then this process exits with the child's status, discarding its own stdio
 * buffers and atexit handlers as exec would. The new image has the child's PID. */
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;
int __chronolog_cloexec_get(int fd);

static int run(const char *path, char *const argv[], char *const envp[]) {
  pid_t pid;
  int rc = posix_spawn(&pid, path, NULL, NULL, argv, envp);
  if (rc) { errno = rc; return -1; }
  /* What exec closes, this process closes before it waits: a parent may be reading a close-on-exec
   * pipe to its end to learn that the exec happened (Perl's piped open), and it writes to the new
   * program only after that. */
  for (int fd = 3; fd < 1024; fd++) if (__chronolog_cloexec_get(fd)) close(fd);
  int status = 0;
  if (waitpid(pid, &status, 0) < 0) return -1;
  _Exit(WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status));
}

int execve(const char *path, char *const argv[], char *const envp[]) { return run(path, argv, envp); }
int execv(const char *path, char *const argv[]) { return run(path, argv, environ); }
int execvpe(const char *file, char *const argv[], char *const envp[]) { return run(file, argv, envp); }
int execvp(const char *file, char *const argv[]) { return run(file, argv, environ); }

#define COLLECT(first, last_is_env)                                     \
  va_list ap;                                                           \
  int n = 1;                                                            \
  va_start(ap, first);                                                  \
  while (va_arg(ap, char *)) n++;                                       \
  va_end(ap);                                                           \
  char *argv[n + 1];                                                    \
  char **envp = environ;                                                \
  argv[0] = (char *)(first);                                            \
  va_start(ap, first);                                                  \
  for (int i = 1; i <= n; i++) argv[i] = i < n ? va_arg(ap, char *) : NULL; \
  if (last_is_env) { (void)va_arg(ap, char *); envp = va_arg(ap, char **); } \
  va_end(ap);

int execl(const char *path, const char *arg, ...) { COLLECT(arg, 0) return run(path, argv, envp); }
int execlp(const char *file, const char *arg, ...) { COLLECT(arg, 0) return run(file, argv, envp); }
int execle(const char *path, const char *arg, ...) { COLLECT(arg, 1) return run(path, argv, envp); }
