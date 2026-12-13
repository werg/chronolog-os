/* SPDX-License-Identifier: MIT */
/* popen/pclose over pipes and /pkg/sh. A child runs to completion when it is spawned, so a
 * reading popen runs the command at once and its output (up to the 4 MiB pipe capacity) waits
 * in the pipe; a writing popen collects the input in the pipe and runs the command in pclose. */
#include <errno.h>
#include <paths.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

struct stream {
  FILE *file;
  pid_t pid;       /* the finished child; 0 when the shell could not run (status 127) */
  int input;       /* writing: the pipe end the command will read */
  char *command;   /* writing: run in pclose */
  struct stream *next;
};

static struct stream *streams;

static int run_shell(const char *command, posix_spawn_file_actions_t *fa, pid_t *pid) {
  char *argv[] = {"sh", "-c", (char *)command, NULL};
  for (struct stream *s = streams; s; s = s->next) posix_spawn_file_actions_addclose(fa, fileno(s->file));
  extern char **environ;
  return posix_spawn(pid, _PATH_BSHELL, fa, NULL, argv, environ);
}

FILE *popen(const char *command, const char *mode) {
  int reading = mode[0] == 'r', writing = mode[0] == 'w';
  if ((!reading && !writing) || (mode[1] && strcmp(mode + 1, "e"))) { errno = EINVAL; return NULL; }
  struct stream *s = calloc(1, sizeof *s);
  int fds[2];
  if (!s) return NULL;
  if (pipe(fds) < 0) { free(s); return NULL; }
  int rc = 0;
  if (reading) {
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, fds[1], 1);
    posix_spawn_file_actions_addclose(&fa, fds[0]);
    posix_spawn_file_actions_addclose(&fa, fds[1]);
    rc = run_shell(command, &fa, &s->pid);
    posix_spawn_file_actions_destroy(&fa);
    close(fds[1]);
    /* Like a shell that cannot run: the stream reads nothing and pclose reports 127. */
    if (rc == ENOENT) rc = 0, s->pid = 0;
    if (rc || !(s->file = fdopen(fds[0], "r"))) goto fail;
  } else {
    s->input = fds[0];
    if (!(s->command = strdup(command)) || !(s->file = fdopen(fds[1], "w"))) { rc = errno; goto fail; }
  }
  s->next = streams;
  streams = s;
  return s->file;
fail:
  if (reading) close(fds[0]);
  else { close(fds[0]); close(fds[1]); }
  free(s->command);
  free(s);
  errno = rc ? rc : errno;
  return NULL;
}

int pclose(FILE *file) {
  struct stream **at = &streams, *s;
  while ((s = *at) && s->file != file) at = &s->next;
  if (!s) { errno = EINVAL; return -1; }
  *at = s->next;
  int rc = 0;
  if (s->command) {
    fclose(file);
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, s->input, 0);
    posix_spawn_file_actions_addclose(&fa, s->input);
    rc = run_shell(s->command, &fa, &s->pid);
    posix_spawn_file_actions_destroy(&fa);
    close(s->input);
  } else {
    fclose(file);
  }
  int status = 127 << 8;
  if (!rc && s->pid && waitpid(s->pid, &status, 0) < 0) status = -1;
  free(s->command);
  free(s);
  return status;
}
