// SPDX-License-Identifier: MIT
// Linked into the OS's Clang and LLD: the runtime passes the working directory in PWD, and
// wasi-libc otherwise starts every program at "/", so relative paths would miss the caller's files.
// (libchronolog-posix does the same for the programs the OS's cc builds.)
#include <stdlib.h>
#include <unistd.h>

__attribute__((constructor)) static void chronolog_initial_cwd(void) {
  const char *pwd = getenv("PWD");
  if (pwd && pwd[0] == '/') chdir(pwd);
}
