/* SPDX-License-Identifier: MIT */
/* exec: the runtime puts the new program in this process's place, with its PID, parent, children and
 * descriptors. stdio buffers and atexit handlers are lost with the old program, as POSIX has it. */
#include <errno.h>
#include <stdarg.h>
#include <unistd.h>
#include "internal.h"

extern char **environ;

static int run(const char *path, char *const argv[], char *const envp[]) {
  errno = __chronolog_exec(path, argv, envp);
  return -1;
}

/* The same for a program that PATH finds. */
static int run_found(const char *file, char *const argv[], char *const envp[]) {
  errno = __chronolog_spawn_found(NULL, file, NULL, NULL, argv, envp);
  return -1;
}

int execve(const char *path, char *const argv[], char *const envp[]) { return run(path, argv, envp); }
int execv(const char *path, char *const argv[]) { return run(path, argv, environ); }
int execvpe(const char *file, char *const argv[], char *const envp[]) { return run_found(file, argv, envp); }
int execvp(const char *file, char *const argv[]) { return run_found(file, argv, environ); }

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
int execlp(const char *file, const char *arg, ...) { COLLECT(arg, 0) return run_found(file, argv, envp); }
int execle(const char *path, const char *arg, ...) { COLLECT(arg, 1) return run(path, argv, envp); }
