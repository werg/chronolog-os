/* SPDX-License-Identifier: MIT */
/* tmpnam: a name in P_tmpdir that no file has, from the PID and a counter (deterministic). */
#include <errno.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

char *tmpnam(char *buf) {
  static char own[L_tmpnam];
  static unsigned counter;
  char *out = buf ? buf : own;
  for (int tries = 0; tries < 1000; tries++) {
    snprintf(out, L_tmpnam, "%s/t%d.%u", P_tmpdir, (int)getpid(), counter++);
    struct stat st;
    if (stat(out, &st) != 0 && errno == ENOENT) return out;
  }
  return NULL;
}
