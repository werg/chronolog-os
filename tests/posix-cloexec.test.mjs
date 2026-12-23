// SPDX-License-Identifier: MIT
// libchronolog-posix's close-on-exec bits and posix_spawn's file actions (packages/wasi-posix):
// pipe2(O_CLOEXEC) marks both ends, posix_spawn closes the marked descriptors in the child, and a
// close action for a descriptor the child does not have (never open, closed by an earlier action,
// or already left out as close-on-exec) is dropped, as glibc and musl do, instead of reaching the
// host as a second close. process.c and spawn.c are plain C over a few WASI and wasi_ext calls, so
// this test builds them natively with the host's C compiler against stand-ins for those calls and
// reads the actions a spawn hands the host. The Wasm build runs the same cases in the OS
// (tests/wasi-posix.test.mjs, `cloexec`).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { tempDir } from './temp-dir.mjs'

const POSIX = new URL('../packages/wasi-posix/', import.meta.url).pathname
const dir = tempDir(test, 'posix-cloexec-')

// The WASI calls process.c and spawn.c make, answered from a table of open descriptors.
mkdirSync(join(dir, 'wasi'))
writeFileSync(join(dir, 'wasi', 'api.h'), `#pragma once
#include <stdint.h>
typedef struct { uint8_t fs_filetype; uint16_t fs_flags; uint64_t fs_rights_base, fs_rights_inheriting; } __wasi_fdstat_t;
typedef struct { uint8_t tag; } __wasi_prestat_t;
#define __WASI_ERRNO_BADF 8
#define __WASI_RIGHTS_FD_READ 2
#define __WASI_RIGHTS_FD_WRITE 64
#define __WASI_RIGHTS_FD_READDIR 16384
#define __WASI_RIGHTS_POLL_FD_READWRITE 134217728
#define __WASI_FDFLAGS_NONBLOCK 4
#define __WASI_FILETYPE_UNKNOWN 0
#define __WASI_FILETYPE_SOCKET_DGRAM 5
#define __WASI_FILETYPE_SOCKET_STREAM 6
#ifndef O_SEARCH
#define O_SEARCH 0
#endif
int __wasi_fd_fdstat_get(int fd, __wasi_fdstat_t *st);
int __wasi_fd_prestat_get(int fd, __wasi_prestat_t *pre);
int __wasi_fd_fdstat_set_flags(int fd, uint16_t flags);
`)
writeFileSync(join(dir, 'host.c'), `#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <wasi/api.h>
#include "internal.h"

/* Descriptors this process has: 0-2, the preopen at 3, and what the stand-in pipe hands out. */
static unsigned char open_fds[1024] = {1, 1, 1, 1};
static int next_fd = 5;
int __wasi_fd_fdstat_get(int fd, __wasi_fdstat_t *st) {
  memset(st, 0, sizeof *st);
  return fd >= 0 && fd < 1024 && open_fds[fd] ? 0 : __WASI_ERRNO_BADF;
}
int __wasi_fd_prestat_get(int fd, __wasi_prestat_t *pre) { (void)pre; return fd == 3 ? 0 : __WASI_ERRNO_BADF; }
int __wasi_fd_fdstat_set_flags(int fd, uint16_t flags) { (void)fd; (void)flags; return 0; }
int32_t __chronolog_ext_pipe(int32_t fds[2]) {
  fds[0] = next_fd++;
  fds[1] = next_fd++;
  open_fds[fds[0]] = open_fds[fds[1]] = 1;
  return 0;
}
int32_t __chronolog_ext_dup2(int32_t from, int32_t to) { open_fds[to] = open_fds[from]; return open_fds[from] ? 0 : EBADF; }
int32_t __chronolog_ext_proc_ids(int32_t ids[2]) { ids[0] = 2; ids[1] = 1; return 0; }
/* The child's descriptor actions as the host would run them; any close of a descriptor the child
 * no longer has is the host's EBADF. */
int32_t __chronolog_ext_spawn(const char *path, size_t path_len, const char *argv, size_t argv_len,
                              const struct chronolog_action *actions, size_t count, int32_t *pid) {
  unsigned char child[1024];
  memcpy(child, open_fds, sizeof child);
  printf("spawn:");
  for (size_t i = 0; i < count; i++) {
    const struct chronolog_action *a = &actions[i];
    if (a->op == CHRONOLOG_ACTION_CLOSE) {
      printf(" close %d", a->a);
      if (!child[a->a]) { printf(" EBADF\\n"); return EBADF; }
      child[a->a] = 0;
    } else if (a->op == CHRONOLOG_ACTION_DUP2) {
      printf(" dup2 %d %d", a->a, a->b);
      if (!child[a->a]) { printf(" EBADF\\n"); return EBADF; }
      child[a->b] = 1;
    }
  }
  printf("\\n");
  *pid = 9;
  return 0;
}

/* spawn.c opens a program to read its #! line; "child" is no file here. */
int __chronolog_open(const char *path, int flags, ...) { (void)path; (void)flags; errno = ENOENT; return -1; }

static int spawn_with(posix_spawn_file_actions_t *fa) {
  char *argv[] = {"child", NULL}, *envp[] = {NULL};
  pid_t pid;
  return posix_spawn(&pid, "child", fa, NULL, argv, envp);
}

int main(void) {
  int ce[2], plain[2];
  if (pipe2(ce, O_CLOEXEC) || pipe2(plain, 0)) return 1;
  printf("FD_CLOEXEC: %d %d, %d %d\\n", fcntl(ce[0], F_GETFD), fcntl(ce[1], F_GETFD),
         fcntl(plain[0], F_GETFD), fcntl(plain[1], F_GETFD));
  int bad[2];
  int refused = pipe2(bad, O_APPEND);
  printf("pipe2(O_APPEND): %d %s\\n", refused, errno == EINVAL ? "EINVAL" : "?");
  fflush(stdout);
  /* No actions: the marked ends stay out of the child. */
  printf("rc=%d\\n", spawn_with(NULL));
  /* A marked end also closed by an action, a descriptor closed twice, one never open: each closed
   * once, and the spawn succeeds. */
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_addclose(&fa, ce[0]);
  posix_spawn_file_actions_addclose(&fa, plain[0]);
  posix_spawn_file_actions_addclose(&fa, plain[0]);
  posix_spawn_file_actions_addclose(&fa, 200);
  printf("rc=%d\\n", spawn_with(&fa));
  posix_spawn_file_actions_destroy(&fa);
  /* Nearest case that keeps both closes: a dup2 opens the slot again between them. */
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_addclose(&fa, plain[0]);
  posix_spawn_file_actions_adddup2(&fa, plain[1], plain[0]);
  posix_spawn_file_actions_addclose(&fa, plain[0]);
  printf("rc=%d\\n", spawn_with(&fa));
  posix_spawn_file_actions_destroy(&fa);
  /* dup3 marks its target as asked; F_SETFD clears the mark, so the end reaches the child. */
  int copy = dup3(plain[1], 20, O_CLOEXEC);
  printf("dup3: %d %d\\n", copy, fcntl(copy, F_GETFD));
  fcntl(ce[1], F_SETFD, 0);
  printf("rc=%d\\n", spawn_with(NULL));
  return 0;
}
`)
// Only spawn.h and fcntl.h come from the package's headers: the rest of them are wasi-libc's.
const include = join(dir, 'include')
mkdirSync(include)
for (const name of ['spawn.h', 'fcntl.h']) symlinkSync(`${POSIX}include/${name}`, join(include, name))
const HOST = join(dir, 'host')
execFileSync('cc', ['-O0', '-w', '-std=c11', '-D_GNU_SOURCE', '-I', include, '-I', dir, '-I', POSIX + 'src',
  '-o', HOST, join(dir, 'host.c'), POSIX + 'src/process.c', POSIX + 'src/spawn.c'])
const lines = execFileSync(HOST, { encoding: 'utf8' }).trim().split('\n')

test('pipe2(O_CLOEXEC) marks both ends and posix_spawn keeps them out of the child; pipe2(0) and F_SETFD 0 let them in', () => {
  // The ends: 5 and 6 marked, 7 and 8 not. 3 is a preopen and always reaches the child.
  assert.equal(lines[0], 'FD_CLOEXEC: 1 1, 0 0', 'pipe2(O_CLOEXEC) marks both ends close-on-exec, pipe2(0) neither')
  assert.deepEqual(lines.slice(2, 4), ['spawn: close 5 close 6', 'rc=0'], 'the marked ends are closed in the child')
  assert.equal(lines[8], 'dup3: 20 1', 'dup3(O_CLOEXEC) marks its target')
  assert.deepEqual(lines.slice(9), ['spawn: close 5 close 20', 'rc=0'], 'cleared by F_SETFD, 6 reaches the child')
})

test('a close action for a descriptor the child lacks is dropped: closed by an earlier action, marked close-on-exec, or never open', () => {
  assert.deepEqual(lines.slice(4, 6), ['spawn: close 5 close 7 close 6', 'rc=0'],
    'each descriptor is closed once: a close for one the child lacks never reaches the host')
})

test('nearest refusals: pipe2 refuses a flag it does not know, and a dup2 between two closes keeps both', () => {
  assert.equal(lines[1], 'pipe2(O_APPEND): -1 EINVAL', 'pipe2 refuses a flag it does not know')
  assert.deepEqual(lines.slice(6, 8), ['spawn: close 7 dup2 8 7 close 7 close 5 close 6', 'rc=0'], 'a slot a dup2 fills again is closed again')
})
