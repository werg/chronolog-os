/* SPDX-License-Identifier: MIT */
/* Linked into programs that have wasi-libc alone: Clang and LLD, converted Rust programs, and C programs without
 * libchronolog-posix. wasi-libc starts them at "/" and keeps their directory as text; the kernel has the real one, which a
 * program gets from the one that starts it. A run's first program goes where PWD says, as in wasi-posix/src/directory.c. */
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define EXT(name) __attribute__((import_module("wasi_ext"), import_name(#name)))
int32_t chronolog_ext_ids(int32_t ids[2]) EXT(proc_ids);
int32_t chronolog_ext_chdir(int32_t dir, const char *path, size_t len) EXT(proc_chdir);
int32_t chronolog_ext_getcwd(char *path, size_t room, uint32_t *len) EXT(proc_getcwd);

/* `used`: from an archive the linker takes this by its name (-u), and runs the constructors only of files with something it keeps */
__attribute__((constructor, used)) void chronolog_start_directory(void) {
  char at[4097];
  uint32_t n = 0;
  int32_t ids[2] = {0, 0};
  int32_t rc = chronolog_ext_getcwd(at, sizeof at - 1, &n);
  const char *pwd = getenv("PWD");
  if (!rc && n == 1 && pwd && *pwd == '/' && (chronolog_ext_ids(ids) || !ids[1]) && !chronolog_ext_chdir(-100, pwd, strlen(pwd)))
    rc = chronolog_ext_getcwd(at, sizeof at - 1, &n);
  if (!rc) {
    at[n] = 0;
    (void)!chdir(at);
  }
  errno = 0; /* as a program finds it */
}
