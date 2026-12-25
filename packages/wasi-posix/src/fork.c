/* SPDX-License-Identifier: MIT */
/* fork over wasi_ext.fork. The child is a copy of this process that runs to its end before the
 * call returns here, as a spawned child does (CONTRACT.md, "Processes"). The copy needs the frames
 * between `_start` and this call in the program's memory: the build of a program that forks
 * (Chronolog's compileWasmFork, after the link) saves them in `frames` during the call. Without that
 * build, or in a run without `posix-processes-v1`, fork fails with ENOSYS. */
#include <errno.h>
#include <stdint.h>
#include <unistd.h>
#include "internal.h"

#ifdef BASIC
pid_t fork(void) { errno = ENOSYS; return -1; }
#else
/* A frame saves its live locals, a few words each: this holds thousands. A deeper stack traps. */
#define FRAME_BYTES (256 * 1024)
static _Alignas(16) unsigned char frames[FRAME_BYTES];
/* What Asyncify reads and advances: the next free byte and the end. */
static struct { unsigned char *next, *end; } control;
static int32_t child;

__attribute__((noinline)) pid_t fork(void) {
  if (!__chronolog_child_room()) { errno = EAGAIN; return -1; }
  control.next = frames;
  control.end = frames + FRAME_BYTES;
  int rc = __chronolog_ext_fork(&control, &child);
  if (rc) { errno = rc; return -1; }
  if (child) __chronolog_child_add(child);
  else {
    __chronolog_child_none();
    if (__chronolog_locks_none) __chronolog_locks_none();
  }
  return child;
}
#endif

/* The child gets its own memory: what it changes before exec stays its own. */
pid_t vfork(void) { return fork(); }
