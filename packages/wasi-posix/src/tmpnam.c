/* SPDX-License-Identifier: MIT */
/* tmpnam: a name in P_tmpdir that no file has, from the PID and a counter (deterministic).
 * wasi-libc's L_tmpnam is 20, so both are written in base 36 (6 digits each hold any 31-bit
 * value): "/tmp/t" + pid + "." + counter is at most 19 bytes, never cut short. */
#include <errno.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

_Static_assert(sizeof P_tmpdir - 1 + 2 + 6 + 1 + 6 + 1 <= L_tmpnam, "tmpnam names fit L_tmpnam");

static char *base36(char *at, unsigned long value) {
  char digits[8];
  int n = 0;
  do { digits[n++] = "0123456789abcdefghijklmnopqrstuvwxyz"[value % 36]; value /= 36; } while (value);
  while (n) *at++ = digits[--n];
  return at;
}

#define TMPNAM_COUNTER_LIMIT 2176782336ul /* 36^6 */

char *tmpnam(char *buf) {
  static char own[L_tmpnam];
  static unsigned long counter;
  char *out = buf ? buf : own;
  unsigned long pid = (unsigned long)getpid() % TMPNAM_COUNTER_LIMIT;
  for (int tries = 0; tries < 1000; tries++) {
    char *at = out;
    for (const char *p = P_tmpdir "/t"; *p; p++) *at++ = *p;
    at = base36(at, pid);
    *at++ = '.';
    at = base36(at, __atomic_fetch_add(&counter, 1, __ATOMIC_RELAXED) % TMPNAM_COUNTER_LIMIT);
    *at = '\0';
    struct stat st;
    if (stat(out, &st) != 0 && errno == ENOENT) return out;
  }
  return NULL;
}
