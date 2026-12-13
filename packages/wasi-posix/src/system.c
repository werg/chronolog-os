/* SPDX-License-Identifier: MIT */
#include <errno.h>
#include <paths.h>
#include <spawn.h>
#include <stdlib.h>
#include <sys/wait.h>

extern char **environ;

/* The command language interpreter is the package /pkg/sh, required by this library's contract. */
int system(const char *command) {
  if (!command) return 1;
  char *argv[] = {"sh", "-c", (char *)command, NULL};
  pid_t pid;
  int rc = posix_spawn(&pid, _PATH_BSHELL, NULL, NULL, argv, environ);
  /* As if the shell could not run: exit status 127. */
  if (rc) return 127 << 8;
  int status;
  if (waitpid(pid, &status, 0) < 0) return -1;
  return status;
}
