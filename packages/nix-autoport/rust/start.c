/* SPDX-License-Identifier: MIT */
/* Linked into every converted Rust program. The runtime passes the working directory in PWD, and
 * the wasi-libc that Rust links starts at "/" otherwise (packages/wasi-posix does this for C). */
#include <stdlib.h>
#include <unistd.h>

__attribute__((constructor)) static void chronolog_initial_cwd(void) {
  const char *pwd = getenv("PWD");
  if (pwd && pwd[0] == '/') (void)!chdir(pwd);
}
