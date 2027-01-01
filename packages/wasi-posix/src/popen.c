/* SPDX-License-Identifier: MIT */
/* popen/pclose over pipes and /pkg/sh. In a one-shot run the command runs beside the caller, and each
 * waits for the other at the pipe. In a resident process a child runs to completion when it is
 * spawned: what a reading popen's command writes (up to 4 MiB) waits in the pipe, and a writing popen
 * collects the input there and runs the command in pclose. */
#include <errno.h>
#include <fcntl.h>
#include <paths.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>
#include "internal.h"

struct stream {
  FILE *file;
  int fd;          /* its own: fileno would wait for a thread that reads the stream */
  pid_t pid;       /* the finished child; 0 when the shell could not run (status 127) */
  int input;       /* writing: the pipe end the command will read */
  char *command;   /* writing: run in pclose */
  struct stream *next;
};

static struct stream *streams;

/* Whether processes wait at this pipe: elsewhere its ends never do. */
static int waits(int fd) {
  int flags = fcntl(fd, F_GETFL);
  return flags >= 0 && !(flags & O_NONBLOCK);
}

static int run_shell(const char *command, posix_spawn_file_actions_t *fa, pid_t *pid) {
  char *argv[] = {"sh", "-c", (char *)command, NULL};
  /* No other stream reaches the command: neither its own end nor, for a pending writing
   * stream, the read end its command will take in pclose. */
  __chronolog_lock();
  for (struct stream *s = streams; s; s = s->next) {
    posix_spawn_file_actions_addclose(fa, s->fd);
    if (s->command) posix_spawn_file_actions_addclose(fa, s->input);
  }
  __chronolog_unlock();
  extern char **environ;
  return posix_spawn(pid, _PATH_BSHELL, fa, NULL, argv, environ);
}

/* Runs a writing stream's command with `input` as its standard input. */
static int run_writer(const char *command, int input, int output, pid_t *pid) {
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  /* With stdin closed the read end may already be descriptor 0: it stays, as in glibc. */
  if (input != 0) {
    posix_spawn_file_actions_adddup2(&fa, input, 0);
    posix_spawn_file_actions_addclose(&fa, input);
  }
  if (output > 0) posix_spawn_file_actions_addclose(&fa, output);
  int rc = run_shell(command, &fa, pid);
  posix_spawn_file_actions_destroy(&fa);
  close(input);
  return rc;
}

FILE *popen(const char *command, const char *mode) {
  int reading = mode[0] == 'r', writing = mode[0] == 'w';
  if ((!reading && !writing) || (mode[1] && strcmp(mode + 1, "e"))) { errno = EINVAL; return NULL; }
  struct stream *s = calloc(1, sizeof *s);
  int fds[2];
  if (!s) return NULL;
  if (pipe(fds) < 0) { free(s); return NULL; }
  int rc = 0;
  /* With stdout closed the read end lands on 1, the slot the command writes to: move it away
   * first, as glibc does, so the child keeps its stdout. */
  if (reading && fds[0] == 1) {
    int moved = fcntl(fds[0], F_DUPFD, 3);
    if (moved < 0) { rc = errno; close(fds[0]); close(fds[1]); free(s); errno = rc; return NULL; }
    close(fds[0]);
    fds[0] = moved;
  }
  if (reading) {
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    /* With stdout closed the write end may already be descriptor 1: it stays, as in glibc. */
    if (fds[1] != 1) {
      posix_spawn_file_actions_adddup2(&fa, fds[1], 1);
      posix_spawn_file_actions_addclose(&fa, fds[1]);
    }
    posix_spawn_file_actions_addclose(&fa, fds[0]);
    rc = run_shell(command, &fa, &s->pid);
    posix_spawn_file_actions_destroy(&fa);
    close(fds[1]);
    /* Like a shell that cannot run: the stream reads nothing and pclose reports 127. */
    if (rc == ENOENT) rc = 0, s->pid = 0;
    if (rc) goto fail;
    if (!(s->file = fdopen(fds[0], "r"))) {
      rc = errno;
      /* The command already ran: reap it so it does not hold a place in the child table. */
      if (s->pid) waitpid(s->pid, NULL, 0);
      goto fail;
    }
  } else if (waits(fds[1])) {
    /* With stdin closed the write end may be descriptor 0, where the command's input goes. */
    if (fds[1] == 0) {
      int moved = fcntl(fds[1], F_DUPFD, 3);
      if (moved < 0) { rc = errno; goto fail; }
      close(fds[1]);
      fds[1] = moved;
    }
    rc = run_writer(command, fds[0], fds[1], &s->pid);
    fds[0] = -1;
    /* Like a shell that cannot run: nobody reads the stream and pclose reports 127. */
    if (rc == ENOENT) rc = 0, s->pid = 0;
    if (rc) goto fail;
    if (!(s->file = fdopen(fds[1], "w"))) {
      rc = errno;
      close(fds[1]);
      fds[1] = -1;
      if (s->pid) waitpid(s->pid, NULL, 0);
      goto fail;
    }
  } else {
    s->input = fds[0];
    if (!(s->command = strdup(command)) || !(s->file = fdopen(fds[1], "w"))) { rc = errno; goto fail; }
  }
  s->fd = fileno(s->file);
  __chronolog_lock();
  s->next = streams;
  streams = s;
  __chronolog_unlock();
  return s->file;
fail:
  if (reading) close(fds[0]);
  else { if (fds[0] >= 0) close(fds[0]); if (fds[1] >= 0) close(fds[1]); }
  free(s->command);
  free(s);
  errno = rc ? rc : errno;
  return NULL;
}

int pclose(FILE *file) {
  struct stream **at = &streams, *s;
  __chronolog_lock();
  while ((s = *at) && s->file != file) at = &s->next;
  if (s) *at = s->next;
  __chronolog_unlock();
  if (!s) { errno = EINVAL; return -1; }
  int rc = 0;
  if (s->command) {
    fclose(file);
    rc = run_writer(s->command, s->input, -1, &s->pid);
  } else {
    fclose(file);
  }
  int status = 127 << 8;
  if (!rc && s->pid && waitpid(s->pid, &status, 0) < 0) status = -1;
  free(s->command);
  free(s);
  return status;
}
